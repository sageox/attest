import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { diagnosticSchema } from "../../src/contracts/index.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createRestApiExecutor, restApiExecutor } from "../../src/executors/rest.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";

// Synthetic values. The learned token contains the env value's text: the case
// where masking the two sets one after the other cuts the token and publishes
// its remainder in the ladder.
const ENV_VALUE = "Zq7x";
const TAIL = "opaque-4f19c2b8";
const TOKEN = `join-${ENV_VALUE}-${TAIL}`;
// A later response's join URL, cut by short strings a sensitive read's body held:
// "OK" lands in its JWT and "947" in its port.
const JWT_HEADER = "eyJhbGciOiJIUzI1NiJ9";
const JWT_PAYLOAD = "eyJzdWIiOiJzeW50aGV0aWMifQ";
const JWT_TAIL = "nAtUrEtailpiece";
const JOIN_URL = `http://192-0-2-1.sslip.io:9473/join?t=${JWT_HEADER}.${JWT_PAYLOAD}.sYnThEtIcSiGOK${JWT_TAIL}`;

// Opaque, so only the call's own credential list can mask it where it is echoed.
const CALL_TOKEN = "call-opaque-7d2f1a";
// Headers a sensitive read can carry a secret in. Their names are the point: a list
// of secret names misses joined spellings, underscores and names of a product's own.
const SECRET_HEADERS = {
  "set-cookie": "sid=hdr-cookie-8b2d40",
  location: "/next?code=hdr-code-3fa7",
  "x-api-key": "hdr-api-key-71c0",
  "x-apikey": "hdr-joined-key-9e44",
  x_api_key: "hdr-underscore-key-2b6d",
  "x-authtoken": "hdr-joined-token-c83f",
  "x-amzn-oidc-accesstoken": "hdr-oidc-token-a51e",
  "x-csrf": "hdr-csrf-77d2",
  "x-sid": "hdr-sid-40bb",
  "x-otp": "482913",
  "set-auth-jwt": "hdr-auth-jwt-6e0f",
  "x-acme-handle": "hdr-unknown-name-1fd3",
  "content-security-policy": "default-src 'self'; report-uri /r?sentry_key=hdr-csp-71aa",
};
const ORDINARY_HEADERS = {
  "content-type": "application/json",
  // Long enough to clear the length floor, so only the ordinary list can spare it.
  "x-ratelimit-reset": "1700000575",
  // Mixed case on the wire: the list is lowercase, as `Headers` yields names.
  "X-Request-ID": "req-3c9e41",
  "x-cache": "MISS",
};
const SHORT_VALUE_HEADERS = { location: "/login", "x-flag": "HIT" };
const USERINFO_REDIRECT = "https://user:opaque-pass-9f1c@h.example/";

const COOKIE_SID = "synthetic-session-1f2e";
const REDIRECT_CODE = "synthetic-code-7a3b";
const LINK_CURSOR = "synthetic-cursor-55c1";
const COMPOUND_HEADERS = {
  "set-cookie": `sid=${COOKIE_SID}; Path=/; HttpOnly`,
  location: `/next?code=${REDIRECT_CODE}&page=2`,
  link: `<https://h.example/items?cursor=${LINK_CURSOR}>; rel="next"`,
};
// Short parts whose names say they are credentials, and a fragment holding a literal `+`.
const SHORT_PART_HEADERS = {
  "set-cookie": "sid=Zx81qP; Path=/",
  location: "/cb?code=aB3dE9&page=2&author=John&state=open&access%5Ftoken=Qw7rT2#abcdefgh+ij%2Fkl",
};
// Numbers written as text, so precision past 2^53 is the server's, not JSON.stringify's.
const PIN = "48291736";
const ACCOUNT = "12345678901234567890";
const RAW_BODIES: Record<string, string> = {
  "/issue-compound": "{}",
  "/echo-compound": JSON.stringify({
    sid: COOKIE_SID,
    code: REDIRECT_CODE,
    cursor: LINK_CURSOR,
    flags: "Path=/ HttpOnly page=2 rel=next",
  }),
  "/issue-numeric": `{"pin":${PIN},"account":${ACCOUNT},"expires_in":3600,"code":4.82917e5,"balance":0.000000}`,
  "/echo-numeric": `{"seen":${PIN},"acct":${ACCOUNT},"ttl":3600,"near":482917360,"code":482917,"zero":0,"n":"10 of 20"}`,
  "/issue-short-parts": "{}",
  "/echo-short-parts": JSON.stringify({
    code: "aB3dE9",
    sid: "Zx81qP",
    plus: "abcdefgh+ij/kl",
    page: "page=2",
    // Short values under names that merely contain a credential word stay readable.
    words: "John open",
    encodedName: "Qw7rT2",
  }),
};

// Synthetic secrets in the shapes of a sensitive read that are not one whole
// header value or a parseable JSON leaf: a redirect path beside a query, a JSON
// body cut by the body cap, a form-encoded token answer, a `Refresh` URL.
const RESET_TOKEN = "rst-tok-8c1f4e2a";
const CAPPED_TOKEN = "cap-tok-5e1a9c7d";
const CAPPED_PIN = "73920481";
const FORM_TOKEN = "gho_synthetic0a1b2c3d";
const REFRESH_CODE = "rfr-code-6d0e";
// An app sends the same policy on every response, the token read included.
const CSP_REPORT_KEY = "csp-synthetic-key-91aa";
const CSP_RELATIVE_KEY = "rpt-synthetic-71aa9c2d";
const CSP_SECOND_POLICY_KEY = "rpt-synthetic-b204e6f1";
const CSP_SOCKET_TOKEN = "wss-synthetic-41c07be2";
const CSP_CDN_TOKEN = "cdn-synthetic-9a3e55d0";
const CSP_HEADERS = {
  "content-security-policy": `default-src 'self'; script-src 'self' https://cdn.example.com; connect-src wss://ws.example.test/socket/${CSP_SOCKET_TOKEN}; img-src 'self' data: cdn.example.test/${CSP_CDN_TOKEN}/; frame-ancestors 'none'`,
  // The second target is relative with no leading `/`, as the directive allows.
  "content-security-policy-report-only": `default-src 'self'; report-uri /csp-report?sentry_key=${CSP_REPORT_KEY} reports?client=${CSP_RELATIVE_KEY}, default-src 'none'; report-uri second?client=${CSP_SECOND_POLICY_KEY}`,
};
const CAP_BYTES = 100;
type Route = { status: number; headers: Record<string, string>; body: string };
const SHAPE_ROUTES: Record<string, Route> = {
  "/issue-path-redirect": {
    status: 302,
    headers: { location: `/reset/${RESET_TOKEN}?lang=en` },
    body: "",
  },
  "/echo-path-redirect": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seen: RESET_TOKEN, lang: "en", path: "/reset" }),
  },
  "/issue-capped": {
    status: 200,
    headers: { "content-type": "application/json" },
    // The values come first, then padding that pushes the body past the cap.
    body: `{"access_token":"${CAPPED_TOKEN}","pin":${CAPPED_PIN},"list":["arr-tok-91c2e7f0"],"expires_in":3600,"pad":"${"x".repeat(200)}"}`,
  },
  "/echo-capped": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: `{"seen":"${CAPPED_TOKEN}","num":${CAPPED_PIN},"item":"arr-tok-91c2e7f0","ttl":3600,"k":"access_token"}`,
  },
  "/issue-form": {
    status: 200,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `access_token=${FORM_TOKEN}&scope=repo&token_type=bearer&&`,
  },
  "/echo-form": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seen: FORM_TOKEN, scope: "repo", type: "bearer" }),
  },
  "/echo-form-short": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seen: FORM_TOKEN }),
  },
  "/issue-plain-long": {
    status: 200,
    headers: { "content-type": "text/plain" },
    body: `plain-tok-4c7e9a1b ${"z".repeat(200)}`,
  },
  "/issue-late-token": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ padding: "p".repeat(150), access_token: "late-tok-5e2b9a7c" }),
  },
  "/echo-late-token": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seen: "late-tok-5e2b9a7c" }),
  },
  "/issue-lower": {
    status: 200,
    headers: {
      "content-type": "application/json",
      location: "/cb?code=abcdef&lang=en",
      refresh:
        '0; url=cb?code=rfr-code-6d0e, 5; url=/reset/RfrPathTok8c1e?lang=en, 9; url="cb?state=x&code=QuotedRfr77a1;Tail88"',
      "set-cookie": "token%5Ftype=bearer",
      "x-report-uri": "/r?url=/landing&code=opaque-secret-7c9e14&lang=en",
      "content-location": "/reset/nqvthzjrcmpswxfkdybagule?lang=en",
    },
    body: "{}",
  },
  "/echo-lower": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      seen: "abcdef",
      refresh: "rfr-code-6d0e",
      path: "RfrPathTok8c1e",
      lower: "nqvthzjrcmpswxfkdybagule",
      quoted: "QuotedRfr77a1;Tail88",
      report: "opaque-secret-7c9e14",
      type: "bearer",
      lang: "en",
    }),
  },
  "/issue-csp": {
    status: 200,
    headers: { "content-type": "application/json", ...CSP_HEADERS },
    body: "{}",
  },
  "/later-csp": {
    status: 200,
    headers: { "content-type": "application/json", ...CSP_HEADERS },
    body: JSON.stringify({
      seen: CSP_REPORT_KEY,
      relative: CSP_RELATIVE_KEY,
      second: CSP_SECOND_POLICY_KEY,
      socket: CSP_SOCKET_TOKEN,
      cdn: CSP_CDN_TOKEN,
    }),
  },
  "/issue-refresh": {
    status: 200,
    headers: {
      "content-type": "application/json",
      refresh: `0; url=/cb?code=${REFRESH_CODE}&lang=en`,
    },
    body: "{}",
  },
  "/echo-refresh": {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seen: REFRESH_CODE, lang: "en" }),
  },
};

let server: Server;
let baseUrl: string;
let redirectTarget = "";
beforeEach(async () => {
  server = createServer((req, res) => {
    const route = SHAPE_ROUTES[req.url ?? ""];
    if (route !== undefined) {
      res.writeHead(route.status, route.headers);
      res.end(route.body);
      return;
    }
    const raw = RAW_BODIES[req.url ?? ""];
    if (raw !== undefined) {
      res.writeHead(200, {
        "content-type": "application/json",
        ...(req.url === "/issue-compound" ? COMPOUND_HEADERS : {}),
        ...(req.url === "/issue-short-parts" ? SHORT_PART_HEADERS : {}),
      });
      res.end(raw);
      return;
    }
    res.writeHead(200, {
      ...ORDINARY_HEADERS,
      ...(req.url === "/issue-headers" ? SECRET_HEADERS : {}),
      ...(req.url === "/issue-short-values" ? SHORT_VALUE_HEADERS : {}),
      ...(req.url === "/issue-origin-redirect" ? { location: `${baseUrl}/` } : {}),
      ...(req.url === "/issue-token-redirect" ? { location: `${baseUrl}${redirectTarget}` } : {}),
      ...(req.url === "/issue-userinfo-redirect" ? { location: USERINFO_REDIRECT } : {}),
    });
    const body =
      req.url === "/issue"
        ? { token: TOKEN }
        : req.url === "/issue-short"
          ? { token: TOKEN, state: "OK", size: "947" }
          : req.url === "/issue-headers" ||
              req.url === "/issue-short-values" ||
              req.url === "/issue-origin-redirect" ||
              req.url === "/issue-token-redirect"
            ? {}
            : req.url === "/echo-redirect-path"
              ? { link: redirectTarget }
              : req.url === "/echo-headers"
                ? { values: [...Object.values(SECRET_HEADERS), "1700000575", "req-3c9e41"] }
                : req.url?.startsWith("/login")
                  ? { cache: "HIT" }
                  : req.url === "/join"
                    ? { joinUrl: JOIN_URL }
                    : req.url?.startsWith("/whoami")
                      ? { seen: CALL_TOKEN }
                      : { echo: TOKEN };
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const digest = z.strictObject({ sizeBytes: z.number(), sha256: z.string() });
const ladderEntry = z.strictObject({
  method: z.string(),
  url: z.string(),
  status: z.number(),
  statusText: z.string(),
  durationMs: z.number(),
  requestHeaders: z.record(z.string(), z.string()),
  responseHeaders: z.record(z.string(), z.string()),
  body: z.string(),
  truncated: z.boolean(),
  requestBytes: digest.optional(),
  responseBytes: digest.optional(),
});

it("a sensitive read's status text and ordinary headers stay readable in later evidence", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/issue", sensitiveResponse: true }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.statusText).toBe("OK");
  expect(detail.entries[0]?.responseHeaders["content-type"]).toBe("application/json");
  expect(detail.entries[0]?.responseHeaders["x-ratelimit-reset"]).toBe("1700000575");
  expect(detail.entries[0]?.responseHeaders["x-request-id"]).toBe("req-3c9e41");
  expect(detail.entries[0]?.responseHeaders["x-cache"]).toBe("MISS");
});

it("a redirect's userinfo is learned, for the value-only masking of verb results", async () => {
  const resources = createFixedSessionResources({}, {});
  const exec = await createRestApiExecutor({ baseUrl } as never, resources);
  await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-userinfo-redirect",
      sensitiveResponse: true,
    }),
    { signal: new AbortController().signal },
  );
  // Verb results take value masking alone, so no shape rule would catch this later.
  expect(sessionSecrets(resources).redact(`url ${USERINFO_REDIRECT}`)).toBe(
    "url <redacted-secret>",
  );
});

it("a redirect to its own origin cannot mask that origin in every later URL", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-origin-redirect",
      sensitiveResponse: true,
    }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.url).toBe(`${baseUrl}/echo`);
});

it.each([
  ["a long token", "/J/code-8f21a7"],
  ["a short numeric code", "/123456"],
  ["a short mixed-case code", "/aB3dE"],
  ["a query on a short path", "/a?b=1"],
])("%s in a redirect's path is learned, without the origin ahead of it", async (_label, target) => {
  redirectTarget = target;
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-token-redirect",
      sensitiveResponse: true,
    }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo-redirect-path" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.url).toBe(`${baseUrl}/echo-redirect-path`);
  expect(
    z.strictObject({ link: z.string() }).parse(JSON.parse(detail.entries[0]?.body ?? "")).link,
  ).toBe("<redacted-secret>");
});

it("a sensitive read's short header values cannot shred later URLs and text", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-short-values",
      sensitiveResponse: true,
    }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/login/next" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.url).toBe(`${baseUrl}/login/next`);
  expect(
    z.strictObject({ cache: z.string() }).parse(JSON.parse(detail.entries[0]?.body ?? "")).cache,
  ).toBe("HIT");
});

it("a sensitive read's other headers stay learned, whatever they are named", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-headers",
      sensitiveResponse: true,
    }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo-headers" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  const { values } = z
    .strictObject({ values: z.array(z.string()) })
    .parse(JSON.parse(detail.entries[0]?.body ?? ""));
  expect(values).toEqual([
    // A policy is not learned whole: only the token in the URL it names goes.
    ...Object.keys(SECRET_HEADERS).map((name) =>
      name === "content-security-policy"
        ? "default-src 'self'; report-uri /r?<redacted-secret>"
        : "<redacted-secret>",
    ),
    "1700000575",
    "req-3c9e41",
  ]);
});

it("a learned literal cannot cut a join token out of a later call's ladder", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  const issued = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/issue-short", sensitiveResponse: true }),
    ctx,
  );
  expect(issued.status).toBe("completed");
  const read = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/join" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(read.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.body).toBe(
    JSON.stringify({
      joinUrl: "http://192-0-2-1.sslip.io/<redacted-secret>3/join?<redacted-secret>",
    }),
  );
  const ladder = JSON.stringify(read.diagnostics ?? []);
  for (const piece of [JWT_HEADER, JWT_PAYLOAD, JWT_TAIL]) {
    expect(ladder.split(piece).length - 1).toBe(0);
  }
});

it("masks the call's own credential where its response echoes it, with no session secret", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  const echoed = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: `/whoami?token=${CALL_TOKEN}` }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(echoed.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.body).toBe(JSON.stringify({ seen: "<redacted-secret>" }));
});

it("a learned literal cannot cut a token out of a call that fails before it has any credentials", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/issue-short", sensitiveResponse: true }),
    ctx,
  );
  // An out-of-range port fails the URL join, so the error quotes the raw path.
  const jwt = `${JWT_HEADER}.${JWT_PAYLOAD}.sYnThEtIcSiGOK${JWT_TAIL}`;
  const failed = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: `http://h.example:99999/${jwt}` }),
    ctx,
  );
  expect(failed.status).toBe("failed");
  const diagnostics = failed.diagnostics ?? [];
  expect(diagnostics.map((d) => d.code)).toContain("attest.rest.network-error");
  for (const piece of [JWT_HEADER, JWT_PAYLOAD, JWT_TAIL]) {
    expect(JSON.stringify(diagnostics).split(piece).length - 1).toBe(0);
  }
});

it("masks a learned value that contains an env value whole in a later call's ladder", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, { ENV_VALUE }),
  );
  const ctx = { signal: new AbortController().signal };
  const issued = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/issue", sensitiveResponse: true }),
    ctx,
  );
  expect(issued.status).toBe("completed");
  const echoed = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(echoed.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  expect(detail.entries[0]?.body).toBe(JSON.stringify({ echo: "<redacted-secret>" }));
  const ladder = JSON.stringify(echoed.diagnostics ?? []);
  expect(ladder.split(TOKEN).length - 1 + (ladder.split(TAIL).length - 1)).toBe(0);
});

async function laterBody(issue: string, echo: string, bodyCapBytes?: number): Promise<string> {
  const exec = await createRestApiExecutor(
    { baseUrl, ...(bodyCapBytes === undefined ? {} : { bodyCapBytes }) } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: issue, sensitiveResponse: true }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: echo }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  return detail.entries[0]?.body ?? "";
}

it("a secret inside a sensitive read's compound header is masked when echoed bare", async () => {
  const body = z
    .strictObject({ sid: z.string(), code: z.string(), cursor: z.string(), flags: z.string() })
    .parse(JSON.parse(await laterBody("/issue-compound", "/echo-compound")));
  expect(body).toEqual({
    sid: "<redacted-secret>",
    code: "<redacted-secret>",
    cursor: "<redacted-secret>",
    // Short parts stay readable: they are learned only inside the whole value.
    flags: "Path=/ HttpOnly page=2 rel=next",
  });
});

it("a long number in a sensitive read is masked when echoed, a short one is not", async () => {
  const text = await laterBody("/issue-numeric", "/echo-numeric");
  // Numbers past 2^53 only survive as text, so the ladder body is read as text.
  // `4.82917e5` is learned as 482917; `0.000000` teaches nothing, so `0` and
  // every later zero stay readable.
  expect(text).toBe(
    '{"seen":<redacted-secret>,"acct":<redacted-secret>,"ttl":3600,"near":<redacted-secret>0,"code":<redacted-secret>,"zero":0,"n":"10 of 20"}',
  );
});

it("a short credential-named header part and a literal plus are learned", async () => {
  const body = z
    .strictObject({
      code: z.string(),
      sid: z.string(),
      plus: z.string(),
      page: z.string(),
      words: z.string(),
      encodedName: z.string(),
    })
    .parse(JSON.parse(await laterBody("/issue-short-parts", "/echo-short-parts")));
  expect(body).toEqual({
    code: "<redacted-secret>",
    sid: "<redacted-secret>",
    plus: "<redacted-secret>",
    page: "page=2",
    words: "John open",
    encodedName: "<redacted-secret>",
  });
});

it("a token in a redirect's path is masked when echoed bare, though the redirect has a query", async () => {
  const body = z
    .strictObject({ seen: z.string(), lang: z.string(), path: z.string() })
    .parse(JSON.parse(await laterBody("/issue-path-redirect", "/echo-path-redirect")));
  expect(body).toEqual({ seen: "<redacted-secret>", lang: "en", path: "/reset" });
});

it("a sensitive JSON body over the body cap still teaches its string and long number values", async () => {
  const text = await laterBody("/issue-capped", "/echo-capped", CAP_BYTES);
  expect(
    z
      .strictObject({
        seen: z.string(),
        num: z.string(),
        item: z.string(),
        ttl: z.number(),
        k: z.string(),
      })
      .parse(JSON.parse(text.replace(/:<redacted-secret>,/, ':"<redacted-secret>",'))),
  ).toEqual({
    seen: "<redacted-secret>",
    num: "<redacted-secret>",
    item: "<redacted-secret>",
    ttl: 3600,
    k: "access_token",
  });
});

it("a form-encoded sensitive answer teaches each credential value, not the ordinary ones", async () => {
  const body = z
    .strictObject({ seen: z.string(), scope: z.string(), type: z.string() })
    .parse(JSON.parse(await laterBody("/issue-form", "/echo-form")));
  // `token_type=bearer`: a short plain word under a credential name stays readable.
  expect(body).toEqual({ seen: "<redacted-secret>", scope: "repo", type: "bearer" });
});

it("a code in a URL embedded in another header is masked when echoed bare", async () => {
  const body = z
    .strictObject({ seen: z.string(), lang: z.string() })
    .parse(JSON.parse(await laterBody("/issue-refresh", "/echo-refresh")));
  expect(body).toEqual({ seen: "<redacted-secret>", lang: "en" });
});

it("a short lowercase code and a relative url= target are learned; token_type is not", async () => {
  const body = z
    .strictObject({
      seen: z.string(),
      refresh: z.string(),
      path: z.string(),
      lower: z.string(),
      quoted: z.string(),
      report: z.string(),
      type: z.string(),
      lang: z.string(),
    })
    .parse(JSON.parse(await laterBody("/issue-lower", "/echo-lower")));
  expect(body).toEqual({
    seen: "<redacted-secret>",
    refresh: "<redacted-secret>",
    path: "<redacted-secret>",
    lower: "<redacted-secret>",
    quoted: "<redacted-secret>",
    report: "<redacted-secret>",
    type: "bearer",
    lang: "en",
  });
});

it("a form body cut by the cap keeps the values of its complete pairs", async () => {
  // 50 bytes ends inside `token_type`: the access token's pair is complete.
  const body = z
    .strictObject({ seen: z.string() })
    .parse(JSON.parse(await laterBody("/issue-form", "/echo-form-short", 50)));
  expect(body).toEqual({ seen: "<redacted-secret>" });
});

it("a sensitive answer is learned past the evidence cap", async () => {
  // The token sits after the first 100 bytes: the evidence cap would cut it off.
  const body = z
    .strictObject({ seen: z.string() })
    .parse(JSON.parse(await laterBody("/issue-late-token", "/echo-late-token", 100)));
  expect(body).toEqual({ seen: "<redacted-secret>" });
});

it("a sensitive answer cut by the cap is masked in the result the call returns", async () => {
  const resources = createFixedSessionResources({}, {});
  const exec = await createRestApiExecutor({ baseUrl, bodyCapBytes: 64 } as never, resources);
  const outcome = await exec.execute(
    restApiExecutor.actions.call({
      method: "GET",
      path: "/issue-plain-long",
      sensitiveResponse: true,
    }),
    { signal: new AbortController().signal },
  );
  const raw = outcome.raw as { body?: unknown; truncated?: unknown };
  const returned = z.string().parse(raw.body);
  expect(returned).toBe(`plain-tok-4c7e9a1b ${"z".repeat(45)}…[truncated to 64 bytes]`);
  // The verb result travels value-only masking: the capped text must be learned as is.
  expect(sessionSecrets(resources).redact(`data ${returned}`)).toBe("data <redacted-secret>");
});

function syntheticSecret(length: number, seed: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let state = seed;
  let out = "";
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[state % alphabet.length];
  }
  return out;
}

const ladderEntrySchema = z.strictObject({
  method: z.string(),
  url: z.string(),
  status: z.number(),
  statusText: z.string(),
  durationMs: z.number(),
  requestHeaders: z.record(z.string(), z.string()),
  responseHeaders: z.record(z.string(), z.string()),
  body: z.string(),
  truncated: z.boolean(),
});
const ladderBodiesSchema = z.strictObject({ entries: z.array(ladderEntrySchema) });

async function echoFormWithLearned(learned: readonly string[]) {
  const resources = createFixedSessionResources({}, {});
  const exec = await createRestApiExecutor({ baseUrl } as never, resources);
  sessionSecrets(resources).add([FORM_TOKEN, ...learned]);
  const outcome = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/echo-form-short" }),
    { signal: new AbortController().signal },
  );
  // The envelope's own schema: a rewritten code is refused here, as downstream.
  const diagnostics = z
    .array(diagnosticSchema)
    .parse(JSON.parse(JSON.stringify(outcome.diagnostics)));
  const ladder = diagnostics.find((d) => d.code === "attest.rest.request-ladder");
  const [entry] = ladderBodiesSchema.parse(ladder?.detail).entries;
  return {
    outcome,
    ladder,
    echoed: z.strictObject({ seen: z.string() }).parse(JSON.parse(entry?.body ?? "")),
  };
}

it("diagnosticCodesSurviveALargeLearnedSetWhileTheLadderStaysMasked", async () => {
  const { outcome, echoed } = await echoFormWithLearned(
    Array.from({ length: 9 }, (_, i) => syntheticSecret(500, i + 1)),
  );
  expect(outcome.status).toBe("completed");
  expect(echoed.seen).toBe("<redacted-secret>");
});

it("aLearnedValueThatSpellsPartOfACodeMasksTheMessageButNotTheCode", async () => {
  // A sensitive read can return any text, including a word a code is made of.
  const { ladder, echoed } = await echoFormWithLearned(["request-ladder"]);
  expect(ladder?.severity).toBe("info");
  expect(echoed.seen).toBe("<redacted-secret>");
});

it("a sensitive read's content security policy stays readable in later evidence, less the token in its report URL", async () => {
  const exec = await createRestApiExecutor(
    { baseUrl } as never,
    createFixedSessionResources({}, {}),
  );
  const ctx = { signal: new AbortController().signal };
  await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/issue-csp", sensitiveResponse: true }),
    ctx,
  );
  const later = await exec.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/later-csp" }),
    ctx,
  );
  const detail = z
    .strictObject({ entries: z.array(ladderEntry) })
    .parse(later.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail);
  const headers = detail.entries[0]?.responseHeaders ?? {};
  // The shape pass writes a bare origin with its `/`. Beyond that only the
  // token paths of the socket and scheme-less sources go; their hosts stay.
  expect(headers["content-security-policy"]).toBe(
    "default-src 'self'; script-src 'self' https://cdn.example.com;/ connect-src wss://ws.example.test/<redacted-secret>; img-src 'self' data: cdn.example.test<redacted-secret>; frame-ancestors 'none'",
  );
  expect(headers["content-security-policy-report-only"]).toBe(
    "default-src 'self'; report-uri /csp-report?<redacted-secret> reports?client=<redacted-secret>, default-src 'none'; report-uri second?client=<redacted-secret>",
  );
  const echoed = z
    .strictObject({
      seen: z.string(),
      relative: z.string(),
      second: z.string(),
      socket: z.string(),
      cdn: z.string(),
    })
    .parse(JSON.parse(detail.entries[0]?.body ?? ""));
  expect(echoed).toEqual({
    seen: "<redacted-secret>",
    relative: "<redacted-secret>",
    second: "<redacted-secret>",
    socket: "<redacted-secret>",
    cdn: "<redacted-secret>",
  });
});
