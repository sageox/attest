import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import {
  createRestApiExecutor,
  restApiConfigSchema,
  restApiExecutor,
} from "../../src/executors/rest.js";
import { createBrowserCookies } from "../../src/runtime/browser-cookies.js";
import { createBrowserResource } from "../../src/runtime/resources.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";
import { headlessLauncher, launchChromium } from "../backends/shuru/chromium-gate.js";
import { fakeCdpSession } from "../backends/shuru/fake-cdp.js";
import {
  browserRestLadderSchema,
  browserRestReceiptSchema,
  browserRestReceivers,
} from "../helpers/browser-rest-receivers.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const ctx = () => ({ signal: new AbortController().signal });
const verifiedSchema = z.strictObject({ verified: z.boolean() });

it.each([
  "",
  "*",
  "last_*",
  "last workspace",
  "last_workspace=value",
  "last_workspace; sid",
  "last_workspace\r\n",
  42,
])("rejects malformed cookie declarations in primary and named scopes: %j", (name) => {
  for (const scope of ["primary", "named"]) {
    expect(() =>
      restApiConfigSchema.parse({
        baseUrl: "https://app.test",
        ...(scope === "primary"
          ? { nonSensitiveCookieNames: [name] }
          : {
              targets: { app: { baseUrl: "https://app.test", nonSensitiveCookieNames: [name] } },
            }),
      }),
    ).toThrow();
  }
});

it("requires explicit serializable browser credentials and refuses unavailable resources", async () => {
  expect(() =>
    restApiExecutor.actions.call({ method: "GET", path: "/", credentials: "other" as "browser" }),
  ).toThrow();
  const browser = await createBrowserResource();
  const executor = await createRestApiExecutor(
    restApiConfigSchema.parse({ baseUrl: "https://app.test" }),
    createFixedSessionResources({ browser: browser.resource }),
  );
  const action = restApiExecutor.actions.call({
    method: "GET",
    path: "/",
    credentials: "browser",
    sensitiveResponse: true,
  });
  const payload = z
    .strictObject({
      target: z.string().optional(),
      credentials: z.literal("browser"),
      sensitiveResponse: z.literal(true),
      method: z.literal("GET"),
      path: z.literal("/"),
      headers: z.strictObject({}),
      query: z.strictObject({}),
      bodyKind: z.literal("none"),
      body: z.null(),
      timeoutMs: z.null(),
      followRedirects: z.literal(true),
      expectRedirects: z.null(),
    })
    .parse(JSON.parse(JSON.stringify(action.payload)));
  expect(payload.credentials).toBe("browser");
  const result = await executor.execute(action, ctx());
  expect(result.status).toBe("failed");
  const ladder = browserRestLadderSchema.parse(
    result.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail,
  );
  expect(ladder.entries[0]?.failure).toBe("refused");
});

it("cancels a stalled cookie read without issuing HTTP after the late reply", async () => {
  let resolve!: (value: unknown) => void;
  const fake = fakeCdpSession({
    respond: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  const cookies = createBrowserCookies(fake.session, () => "https://app.test/");
  const controller = new AbortController();
  const pending = cookies.header("https://app.test/", controller.signal, () => undefined);
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
  resolve({ cookies: [] });
  expect(fake.sent).toEqual(["Network.getCookies"]);
});

it("validates response cookie domains, prefixes and expiry before writing to Chromium", async () => {
  const fake = fakeCdpSession();
  const cookies = createBrowserCookies(fake.session, () => "https://app.test/");
  const protectedValues: string[] = [];
  await cookies.store(
    "https://app.test/private/token",
    [
      "sid=bad; Domain=evil.test",
      "sid=bad; Domain=com",
      "__Host-bad=bad; Secure; Domain=app.test; Path=/",
      "none=bad; SameSite=None",
      "sid=good; HttpOnly; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT",
    ],
    ctx().signal,
    (cookies) => protectedValues.push(...cookies.map((c) => c.value)),
  );
  expect(fake.sent).toEqual(["Network.setCookie"]);
  const params = z
    .strictObject({
      name: z.literal("sid"),
      value: z.literal("good"),
      domain: z.literal("app.test"),
      sourceScheme: z.literal("Secure"),
      path: z.literal("/private"),
      secure: z.literal(false),
      httpOnly: z.literal(true),
      expires: z.literal(1),
    })
    .parse(fake.lastParams.get("Network.setCookie"));
  expect(params.httpOnly).toBe(true);
  expect(protectedValues).toEqual(["good"]);
});

it("uses real HttpOnly login cookies, updates redirects, isolates targets and aborts native HTTP", async (test) => {
  const launched = await launchChromium(headlessLauncher([]));
  if ("skip" in launched) {
    console.warn(launched.skip);
    test.skip();
    return;
  }
  cleanup.push(() => launched.browser.close());
  const receivers = await browserRestReceivers("127.0.0.1");
  cleanup.push(() => receivers.close());
  const context = await launched.browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const cookies = createBrowserCookies(
    cdp as unknown as Parameters<typeof createBrowserCookies>[0],
    () => page.url(),
  );
  const resource = await createBrowserResource(async () => ({
    page,
    cookies,
    close: () => context.close(),
  }));
  const resources = createFixedSessionResources({ browser: resource.resource });
  const executor = await createRestApiExecutor(
    restApiConfigSchema.parse({
      baseUrl: receivers.urls[0],
      targets: {
        mail: {
          baseUrl: receivers.urls[1],
          defaultHeaders: { authorization: `Bearer ${receivers.mail}`, "x-mail": "mail" },
        },
      },
    }),
    resources,
  );
  const call = (
    path: string,
    options: Partial<Parameters<typeof restApiExecutor.actions.call>[0]> = {},
  ) =>
    executor.execute(
      restApiExecutor.actions.call({ method: "GET", path, credentials: "browser", ...options }),
      ctx(),
    );
  await page.goto(`${receivers.urls[0]}/public`);
  expect((await call("/protected")).raw.status).toBe(401);
  await page.goto(`${receivers.urls[0]}/login`);
  expect(await page.evaluate("document.cookie")).toBe("");
  const protectedResult = await call("/protected");
  expect(verifiedSchema.parse(protectedResult.raw.json).verified).toBe(true);
  const token = await call("/token", { sensitiveResponse: true });
  const issued = z.strictObject({ issued: z.string() }).parse(token.raw.json).issued;
  expect(issued).toBe(receivers.secrets[2]);
  const tokenEntry = browserRestLadderSchema.parse(
    token.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail,
  ).entries[0];
  expect(tokenEntry?.body).toBe("<private-response>");
  expect(sessionSecrets(resources).redact(issued)).toBe("<redacted-secret>");
  expect(
    (
      await call("/bearer", {
        credentials: undefined,
        headers: { authorization: `Bearer ${issued}` },
      })
    ).raw.status,
  ).toBe(200);
  expect((await call("/mail", { credentials: undefined, target: "mail" })).raw.status).toBe(200);
  const beforeForeign = receivers.receipts.length;
  expect((await call(`${receivers.urls[1]}/foreign`)).status).toBe("failed");
  expect(receivers.receipts).toHaveLength(beforeForeign);
  const cross = await call("/cross");
  expect(cross.status).toBe("failed");
  expect(receivers.receipts.filter((r) => r.path === "/foreign")).toEqual([]);
  const crossEntries = browserRestLadderSchema.parse(
    cross.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail,
  ).entries;
  expect(crossEntries.map((e) => [e.status, e.failure ?? null])).toEqual([
    [307, null],
    [0, "refused"],
  ]);
  expect(crossEntries[1]?.credentialScope?.source).toBe("browser");
  expect(cross.diagnostics?.find((d) => d.code === "attest.rest.invalid-call")?.message).toContain(
    "browser credentials refuse cross-origin redirects",
  );
  expect((await call("/rotate")).raw.status).toBe(200);
  expect((await context.cookies()).find((c) => c.name === "sid")?.value).toBe(receivers.secrets[1]);
  await call("/delete");
  expect((await context.cookies()).filter((c) => c.name === "sid")).toEqual([]);
  expect((await call("/protected")).raw.status).toBe(401);
  const controller = new AbortController();
  const pending = executor.execute(
    restApiExecutor.actions.call({ method: "GET", path: "/slow", credentials: "browser" }),
    { signal: controller.signal },
  );
  await receivers.slow;
  controller.abort();
  const cancelled = await pending;
  expect(cancelled.status).toBe("timeout");
  await receivers.disconnected;
  await resource.close();
  expect((await call("/protected")).status).toBe("failed");
  const fresh = await launched.browser.newContext();
  expect(await fresh.cookies()).toEqual([]);
  await fresh.close();
  const keep = process.env.ATTEST_BROWSER_REST_KEEP_HOST;
  if (keep) {
    const proof = z
      .strictObject({
        receipts: z.array(browserRestReceiptSchema),
        crossOrigin: browserRestLadderSchema,
        cancellation: browserRestLadderSchema,
        disconnected: z.literal(true),
        closedBrowserRefused: z.literal(true),
        freshSessionEmpty: z.literal(true),
      })
      .parse({
        receipts: receivers.receipts,
        crossOrigin: { entries: crossEntries },
        cancellation: cancelled.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")
          ?.detail,
        disconnected: true,
        closedBrowserRefused: true,
        freshSessionEmpty: true,
      });
    await writeFile(keep, JSON.stringify(proof, null, 2));
  }
}, 60_000); // Includes actual Chromium startup and deterministic receiver handshakes.

it("preserves host-only, domain, path, Secure, expiry and SameSite origin restrictions", async (test) => {
  const launched = await launchChromium(
    headlessLauncher(["--host-resolver-rules=MAP *.attest.test 127.0.0.1"]),
  );
  if ("skip" in launched) {
    console.warn(launched.skip);
    test.skip();
    return;
  }
  cleanup.push(() => launched.browser.close());
  const receivers = await browserRestReceivers("app.attest.test");
  cleanup.push(() => receivers.close());
  const context = await launched.browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const cookies = createBrowserCookies(
    cdp as unknown as Parameters<typeof createBrowserCookies>[0],
    () => page.url(),
  );
  await page.goto(`${receivers.urls[0]}/public`);
  await context.addCookies([
    {
      name: "host",
      value: "host-proof",
      domain: "app.attest.test",
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
    },
    { name: "domain", value: "domain-proof", domain: ".attest.test", path: "/", sameSite: "Lax" },
    { name: "private", value: "path-proof", domain: "app.attest.test", path: "/private" },
    { name: "secure", value: "secure-proof", domain: "app.attest.test", path: "/", secure: true },
    { name: "expired", value: "expired-proof", domain: "app.attest.test", path: "/", expires: 1 },
  ]);
  await cookies.store(
    `${receivers.urls[0]}/public`,
    ["secure=overwrite; Path=/"],
    ctx().signal,
    () => undefined,
  );
  expect((await context.cookies()).find((c) => c.name === "secure")?.value).toBe("secure-proof");
  const header = (url: string) => cookies.header(url, ctx().signal, () => undefined);
  expect((await header(`${receivers.urls[0]}/public`)).split("; ").sort()).toEqual([
    "domain=domain-proof",
    "host=host-proof",
  ]);
  expect((await header(`${receivers.urls[0]}/private/child`)).split("; ")[0]).toBe(
    "private=path-proof",
  );
  expect((await header(`${receivers.urls[0]}/privately`)).split("; ").sort()).toEqual([
    "domain=domain-proof",
    "host=host-proof",
  ]);
  await expect(
    cookies.store(
      `${receivers.urls[0]}/public`,
      ["domain=unsafe; Domain=attest.test; Path=/"],
      ctx().signal,
      () => undefined,
    ),
  ).rejects.toThrow("require HTTPS");
  const child = receivers.urls[0].replace("app.attest.test", "child.app.attest.test");
  await expect(header(`${child}/public`)).rejects.toThrow("current browser page");
  await page.goto(`${child}/public`);
  expect(await header(`${child}/public`)).toBe("domain=domain-proof");
  await expect(header(`${receivers.urls[0]}/private`)).rejects.toThrow("current browser page");
  await page.route("https://app.attest.test/**", (route) =>
    route.fulfill({ body: "<h1>Secure origin</h1>" }),
  );
  await page.goto("https://app.attest.test/");
  await cookies.store(
    "https://app.attest.test/private/token",
    [
      "plain=plain-proof; HttpOnly",
      "shared=shared-proof; Domain=attest.test; Path=/; Secure; SameSite=None",
    ],
    ctx().signal,
    () => undefined,
  );
  const updated = await context.cookies();
  const plain = updated.find((c) => c.name === "plain");
  expect(plain).toMatchObject({
    domain: "app.attest.test",
    path: "/private",
    secure: false,
    httpOnly: true,
  });
  expect(updated.find((c) => c.name === "shared")).toMatchObject({
    domain: ".attest.test",
    path: "/",
    secure: true,
    sameSite: "None",
  });
}, 60_000); // Browser launch and real navigation; no timing sleeps.

it("refuses partitioned cookies without exporting or installing their values", async () => {
  const fake = fakeCdpSession({
    respond: async () => ({
      cookies: [
        {
          name: "sid",
          value: "partition-proof",
          partitionKey: { topLevelSite: "https://app.test" },
        },
      ],
    }),
  });
  const cookies = createBrowserCookies(fake.session, () => "https://app.test/");
  const values: string[] = [];
  await expect(
    cookies.header("https://app.test/", ctx().signal, (items) =>
      values.push(...items.map((c) => c.value)),
    ),
  ).rejects.toThrow("partitioned");
  await expect(
    cookies.store(
      "https://app.test/",
      ["sid=partition-proof; Secure; Partitioned"],
      ctx().signal,
      (items) => values.push(...items.map((c) => c.value)),
    ),
  ).rejects.toThrow("partitioned");
  expect(values).toEqual([]);
  expect(fake.sent).toEqual(["Network.getCookies"]);
});

it("keeps later evidence readable when the browser session holds short flag cookies", async () => {
  const SESSION = "fixture-session-7f3a9c21d4";
  type Jarred = { name: string; value: string; httpOnly: boolean };
  // `lang` is already in the browser jar; the rest arrive in a REST response.
  const jar: Jarred[] = [{ name: "lang", value: "en", httpOnly: true }];
  const fake = fakeCdpSession({
    respond: async (method, params) => {
      if (method === "Network.setCookie") jar.push(params as Jarred);
      return {
        success: true,
        cookies: jar.map((c) => ({
          ...c,
          domain: "127.0.0.1",
          path: "/",
          secure: false,
          expires: -1,
        })),
      };
    },
  });
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/login") {
      res.setHeader("set-cookie", [
        `sid=${SESSION}; HttpOnly; Path=/`,
        "cc=1; HttpOnly; Path=/",
        "pin=4821; HttpOnly; Path=/",
        // Either side of each floor: 3 and 4 under a credential name, 7 and 8 under an ordinary one.
        "otp=482; HttpOnly; Path=/",
        "ref=q7w2e9r; HttpOnly; Path=/",
        "campaign=k4m8n2p6; HttpOnly; Path=/",
      ]);
      res.end("{}");
    } else if (req.url === "/me") {
      res.end(JSON.stringify({ session: SESSION, sent: req.headers.cookie ?? "" }));
    } else {
      res.end(JSON.stringify({ enabled: true, count: 10, locale: "en" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resource = await createBrowserResource(async () => ({
    page: {},
    cookies: createBrowserCookies(fake.session, () => `${baseUrl}/`),
    close: async () => undefined,
  }));
  const executor = await createRestApiExecutor(
    restApiConfigSchema.parse({ baseUrl }),
    createFixedSessionResources({ browser: resource.resource }),
  );
  const recorded = async (path: string) => {
    const result = await executor.execute(
      restApiExecutor.actions.call({ method: "GET", path, credentials: "browser" }),
      ctx(),
    );
    const entry = browserRestLadderSchema.parse(
      result.diagnostics?.find((d) => d.code === "attest.rest.request-ladder")?.detail,
    ).entries[0];
    if (!entry) throw new Error("no request ladder entry was recorded");
    return entry;
  };
  await recorded("/login");

  const me = await recorded("/me");
  const echoed = z
    .strictObject({ session: z.string(), sent: z.string() })
    .parse(JSON.parse(me.body));
  // The long session value is masked on its own and inside the echoed header.
  expect(echoed.session).toBe("<redacted-secret>");
  // A short value under a credential name (`pin`) is still learned.
  expect(echoed.sent).toBe(
    "lang=en; sid=<redacted-secret>; cc=1; pin=<redacted-secret>; otp=482; ref=q7w2e9r; campaign=<redacted-secret>",
  );
  // The request's own Cookie header is masked whole, whatever it holds.
  expect(me.requestHeaders.cookie).toBe("<redacted>");

  const settings = z
    .strictObject({ enabled: z.boolean(), count: z.number(), locale: z.string() })
    .parse(JSON.parse((await recorded("/settings")).body));
  expect(settings).toEqual({ enabled: true, count: 10, locale: "en" });
});
