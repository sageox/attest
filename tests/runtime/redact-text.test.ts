import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createSecretRedactor,
  redactJsonlText,
  redactRecordedBody,
  redactText,
} from "../../src/runtime/index.js";
import { createSecretValueRedactor } from "../../src/runtime/redaction.js";

/**
 * The daemon's higher-level tests deliberately use opaque secrets that match no
 * shape, so this file is the only guard on each shape rule.
 */

describe("redactText scrubs each generic credential shape (redaction layer 2)", () => {
  it("emptyStringIsUnchanged", () => {
    expect(redactText("")).toBe("");
  });

  it("bearerTokenWithOrWithoutAuthorizationPrefix collapses to a single mask", () => {
    const withPrefix = redactText("Authorization: Bearer abc123.def-456_x/y+z=");
    expect(withPrefix).not.toContain("abc123");
    expect(withPrefix).toContain("<redacted-auth>");

    const bare = redactText("sent bearer xyz789ABCdef as the token");
    expect(bare).not.toContain("xyz789ABCdef");
    expect(bare).toContain("<redacted-auth>");
  });

  it("nonBearerAuthorizationHeader is masked", () => {
    const out = redactText("Authorization: Basic Zm9vOmJhcg==");
    expect(out).not.toContain("Zm9vOmJhcg");
    expect(out).toBe("Authorization: <redacted-auth>");
  });

  it("setCookieAndCookieHeaders are masked to end of line", () => {
    const set = redactText("Set-Cookie: session=abcXYZ; Path=/; HttpOnly");
    expect(set).not.toContain("session=abcXYZ");
    expect(set).toContain("<redacted>");

    const cookie = redactText("Cookie: sid=deadbeef");
    expect(cookie).not.toContain("deadbeef");
    expect(cookie).toContain("<redacted>");
  });

  it("jsonCredentialFields are masked by key", () => {
    const out = redactText('{"user":"ada","token":"secretVALUE123","n":1}');
    expect(out).not.toContain("secretVALUE123");
    expect(out).toContain('"token":"<redacted>"');
    expect(out).toContain('"user":"ada"');
  });

  it.each(["set-cookie", "Set-Cookie", "SeT-CoOkIe"])(
    "quoted JSON %s values are masked without changing sibling headers",
    (key) => {
      const headers = {
        [key]: "sid=opaqueSutSession7db349; HttpOnly; Secure",
        "content-type": "application/json",
      };
      const schema = z.object({ [key]: z.string(), "content-type": z.string() }).strict();
      const out = redactText(JSON.stringify(headers));
      expect(schema.parse(JSON.parse(out))).toEqual({ ...headers, [key]: "<redacted>" });
      expect(redactText(out)).toBe(out);
    },
  );

  it.each(["set-cookie", "Set-Cookie", "SeT-CoOkIe"])(
    "bare %s key/value pairs are masked",
    (key) => {
      expect(redactText(`${key}=sid=opaqueSutSession7db349`)).toBe(`${key}=<redacted>`);
    },
  );

  it("bareCredentialKeyValuePairs are masked", () => {
    const apiKey = redactText("api_key=ABCDEF1234567890");
    expect(apiKey).not.toContain("ABCDEF1234567890");
    expect(apiKey).toContain("api_key=<redacted>");

    const pw = redactText("password=hunter2superSecret");
    expect(pw).not.toContain("hunter2superSecret");
    expect(pw).toContain("password=<redacted>");
  });

  it("threeSegmentJwtIsMasked", () => {
    const out = redactText("token eyJaaaaaaa.bbbbbbbbbb.cccccccccc here");
    expect(out).not.toContain("eyJaaaaaaa.bbbbbbbbbb.cccccccccc");
    expect(out).toContain("<redacted-jwt>");
  });

  it("emailAddressesAreMasked", () => {
    const out = redactText("contact ada@example.com for access");
    expect(out).not.toContain("ada@example.com");
    expect(out).toContain("<email>");
  });

  it("absoluteUrlQueryAndFragmentAreStrippedButSchemeHostPathSurvive", () => {
    const out = redactText("redirect https://app.test/callback?code=xyz&next=/home#access_token=t");
    expect(out).not.toContain("code=xyz");
    expect(out).not.toContain("access_token=t");
    expect(out).toContain("https://app.test/callback");
    expect(out).toContain("?<redacted>");
    expect(out).toContain("#<redacted>");
  });

  it.each([
    ["//account:opaqueCredential@192.0.2.10/private", "//192.0.2.10/private"],
    ["//'account:opaqueCredential@192.0.2.10/private", "//192.0.2.10/private"],
    ["//192.0.2.10:443/private", "//192.0.2.10:443/private"],
    ["//account:opaqueCredential@192.0.2.10:80/private", "//192.0.2.10:80/private"],
    ["https://account:opaqueCredential@192.0.2.10:80/private", "https://192.0.2.10:80/private"],
    [
      "//account:opaqueCredential@192.0.2.10/private?state=queryValue#fragmentValue",
      "//192.0.2.10/private?<redacted>#<redacted>",
    ],
    ["//account:opaqueCredential@192.0.2.999/private?state=x#y", "//<redacted>"],
    ["//account:opaqueCredential@/private", "//<redacted>"],
    ["https://account:opaqueCredential@192.0.2.10/private", "https://192.0.2.10/private"],
  ])("redactsUrlUserinfoWithoutRegisteredSecrets: %s", (raw, expected) => {
    expect(redactText(raw)).toBe(expected);
    expect(redactText(`Location: ${raw}`)).toBe(`Location: ${expected}`);
    expect(redactText(expected)).toBe(expected);
  });

  it("relativeUrlWithQueryIsStripped but a bare path with no query survives", () => {
    const withQuery = redactText("GET /callback?code=secretcode HTTP/1.1");
    expect(withQuery).not.toContain("code=secretcode");
    expect(withQuery).toContain("/callback?<redacted>");

    const barePath = redactText("see file at /usr/local/share/data.txt");
    expect(barePath).toContain("/usr/local/share/data.txt");
  });

  it("urlEmbeddedCredentialCollapsesInTheUrlPass not the bareKeyValue rule (ordering)", () => {
    // The URL pass runs first so `?token=…` becomes `?<redacted>` as one unit
    // rather than being bitten again by the bare key=value rule.
    const out = redactText("hit https://h.test/x?token=abc123DEF");
    expect(out).not.toContain("abc123DEF");
    expect(out).toContain("https://h.test/x?<redacted>");
  });

  it("nonCredentialProseIsLeftIntact", () => {
    const prose = "the build completed in 12345 ms with 0 warnings";
    expect(redactText(prose)).toBe(prose);
  });

  it("redactingAnAlreadyRedactedUrlKeepsTheMarkerReadable (idempotence)", () => {
    // Some captures are redacted twice by design: by the recorder's own
    // `redactCapturedUrl` and again by the evidence writer. The second pass
    // sees `https://h.test/x?` (an empty query) and must not drop the `?`.
    const once = redactText("hit https://h.test/x?token=abc123DEF");
    expect(redactText(once)).toBe(once);
    expect(redactText("https://h.test/x?<redacted>#<redacted>")).toBe(
      "https://h.test/x?<redacted>#<redacted>",
    );
  });

  it("aFragmentOnlyMarkerKeepsItsHashOnASecondPass (idempotence)", () => {
    // The same for a fragment, which an OAuth implicit callback produces: the
    // second pass sees `https://h.test/callback#` and must keep the `#`.
    const once = redactText("landed on https://h.test/callback#access_token=abc123DEF");
    expect(once).toContain("https://h.test/callback#<redacted>");
    expect(redactText(once)).toBe(once);
    expect(redactText("https://h.test/callback#<redacted>")).toBe(
      "https://h.test/callback#<redacted>",
    );
    const relative = redactText("GET /callback?code=xyz#access_token=abc123DEF HTTP/1.1");
    expect(relative).toContain("/callback?<redacted>#<redacted>");
    expect(redactText(relative)).toBe(relative);
  });
});

describe("redactJsonlText applies the same rules without corrupting the records", () => {
  const redact = createSecretRedactor(["opaque-secret-value-0001"]);

  it("aCredentialShapedPathNoLongerSwallowsTheClosingQuote", () => {
    // The general key=value rule's trailing `["']?` eats the JSON string's own
    // closing quote when applied to the serialized line, so `JSON.parse` fails
    // on a record that is otherwise perfectly well-formed.
    const line = `${JSON.stringify({ url: "https://app.example/reset/session_id=abc123", outcome: "complete" })}\n`;
    expect(() => JSON.parse(redact(line.trim()))).toThrow();
    const out = redactJsonlText(line, redact);
    const record = JSON.parse(out.trim()) as Record<string, unknown>;
    expect(record.url).toBe("https://app.example/reset/session_id=<redacted>");
    expect(record.outcome).toBe("complete");
  });

  it("aCookieShapedValueNoLongerEatsTheRestOfTheLine", () => {
    // `cookie:` matches `[^\r\n]+` — applied to the line it consumes every
    // field after it, closing quote and brace included.
    const line = `${JSON.stringify({ statusText: "Unauthorized Cookie: sid=zz", status: 401 })}\n`;
    const record = JSON.parse(redactJsonlText(line, redact).trim()) as Record<string, unknown>;
    expect(record.statusText).toBe("Unauthorized Cookie: <redacted>");
    expect(record.status).toBe(401);
  });

  it("everyRecordSurvivesWithItsTrailingNewlineAndItsNestedStrings", () => {
    const jsonl = `${JSON.stringify({ url: "https://a.test/1" })}\n${JSON.stringify({
      url: "https://a.test/2",
      redirects: [{ url: "https://a.test/0?code=xyz", location: "https://a.test/1" }],
      secret: "opaque-secret-value-0001",
    })}\n`;
    const out = redactJsonlText(jsonl, redact);
    expect(out.endsWith("\n")).toBe(true);
    const records = out
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    const hop = (records[1]?.redirects as Record<string, unknown>[])[0];
    expect(hop?.url).toBe("https://a.test/0?<redacted>");
    expect(records[1]?.secret).toBe("<redacted-secret>");
    expect(Object.keys(records[1] ?? {})).toEqual(["url", "redirects", "secret"]);
  });

  it("aRecordWhoseKeyIsProtoKeepsThatKeyAndItsValue", () => {
    // `JSON.parse` makes `__proto__` an ordinary own property. Rebuilding onto
    // a plain `{}` would assign it through Object.prototype's `__proto__`
    // setter: the field vanishes from the emitted line and the accumulator's
    // prototype is reassigned. Written as a raw line because an object literal
    // with `__proto__:` would set a prototype instead of an own property.
    const line = `{"__proto__":{"polluted":"https://a.test/x?code=xyz"},"url":"https://a.test/1"}\n`;
    // The parsed input really carries the key as its own property.
    expect(Object.keys(JSON.parse(line.trim()) as object)).toEqual(["__proto__", "url"]);

    const record = JSON.parse(redactJsonlText(line, redact).trim()) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["__proto__", "url"]);
    const kept = Object.getOwnPropertyDescriptor(record, "__proto__")?.value as Record<
      string,
      unknown
    >;
    expect(kept?.polluted).toBe("https://a.test/x?<redacted>");
    expect(record.url).toBe("https://a.test/1");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("aLineThatWasNeverJsonTakesTheFreeTextPath", () => {
    // Not JSON, so the whole-line rules apply: a truncated write or a stray
    // log line still gets scrubbed.
    expect(redactJsonlText("Cookie: sid=zz\n", redact)).toBe("Cookie: <redacted>\n");
  });

  it("emptyInputIsUnchanged", () => {
    expect(redactJsonlText("", redact)).toBe("");
  });
});

describe("redactRecordedBody masks the request half of an operation record", () => {
  // The failure class: leaf-wise redactText cannot see `"password": "hunter2"`
  // — the key and value arrive separately — so a recorded body needs the
  // key-aware walk, while string leaves still take the shape rules.
  it("masksCredentialKeyedValuesWholeAndLeavesContractKeysAlone", () => {
    const out = redactRecordedBody({
      password: "hunter2",
      apiKey: "sk-live-000",
      plan: "starter",
    }) as Record<string, unknown>;
    expect(out.password).toBe("<redacted>");
    expect(out.apiKey).toBe("<redacted>");
    expect(out.plan).toBe("starter");
    expect(Object.keys(out).sort()).toEqual(["apiKey", "password", "plan"]);
  });

  it("scrubsShapeLeavesTheKeyRuleCannotFlag", () => {
    const out = redactRecordedBody({
      email: "violet@example.com",
      note: "see https://h.test/reset?code=abc",
    }) as Record<string, unknown>;
    expect(out.email).toBe("<email>");
    expect(out.note).toBe("see https://h.test/reset?<redacted>");
  });

  it("masksAnyValueShapeUnderACredentialKeyWhole", () => {
    // A numeric PIN is as much a secret as a string, and a COMPOSITE under a
    // credential key is still the credential: walking into
    // `password: { value: "hunter2" }` would keep the leaf, because the shape
    // rules on "hunter2" alone see no `password` anywhere.
    const out = redactRecordedBody({
      token: 123456,
      password: { value: "hunter2" },
      // The nested credential inside the array is what makes this half
      // falsifiable: an implementation that stopped traversing arrays would
      // leave it intact, where plain strings would still pass.
      scopes: [{ token: "nested-secret" }, "read"],
    }) as Record<string, unknown>;
    expect(out.token).toBe("<redacted>");
    expect(out.password).toBe("<redacted>");
    expect(out.scopes).toEqual([{ token: "<redacted>" }, "read"]);
  });

  it("masksHeaderConventionSpellingsOfCredentialKeys", () => {
    const out = redactRecordedBody({
      "X-Api-Key": "sk-live-000",
      "api-key": "sk-live-001",
      "access-token": "tok-002",
      x_client_secret: "cs-003",
      auth: "opaque-non-bearer-secret",
      "auth-token": "at-004",
      authorizationHeader: "Basic Zm9vOmJhcg==",
      tokenCount: 3,
      author: "violet",
      plan: "starter",
    }) as Record<string, unknown>;
    expect(out["X-Api-Key"]).toBe("<redacted>");
    expect(out["api-key"]).toBe("<redacted>");
    expect(out["access-token"]).toBe("<redacted>");
    expect(out.x_client_secret).toBe("<redacted>");
    // `auth` alone is a common alias for a credential carrier — an opaque
    // value under it matches no shape rule, so the key rule must catch it.
    expect(out.auth).toBe("<redacted>");
    expect(out["auth-token"]).toBe("<redacted>");
    // Matching is segment-based: a camelCase qualifier must not smuggle the
    // credential past a whole-key alias list.
    expect(out.authorizationHeader).toBe("<redacted>");
    expect(out.tokenCount).toBe(3);
    expect(out.author).toBe("violet");
    expect(out.plan).toBe("starter");
  });

  it("readsANameAsTheFreeTextRulesDo", () => {
    // The names tests read and pass back, dropped whole under an any-part rule.
    const readable = {
      nextPageToken: "CAESBQi4",
      pageToken: "abc",
      csrfToken: "x",
      tokenCount: 3,
      authMethod: "sso",
      idempotencyKey: "k1",
      items: [{ secretName: "tls" }],
      password_set: false,
    };
    expect(JSON.parse(JSON.stringify(redactRecordedBody(readable)))).toEqual(readable);
    const out = redactRecordedBody({
      DB_PASSWORD: "hunter2",
      clientSecret: "short",
      AWS_SECRET_ACCESS_KEY: "k",
      refreshToken: { value: "abc" },
      sessionId: "s1",
      "Set-Cookie": "sid=abc",
      Authorization: "Custom abc",
      apikey: 12345,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      DB_PASSWORD: "<redacted>",
      clientSecret: "<redacted>",
      AWS_SECRET_ACCESS_KEY: "<redacted>",
      refreshToken: "<redacted>",
      sessionId: "<redacted>",
      "Set-Cookie": "<redacted>",
      Authorization: "<redacted>",
      apikey: "<redacted>",
    });
  });

  it("credentialAliasKeysMaskWholeIncludingContainers", () => {
    // `credential`/`credentials` (and passwd/pwd/private-key) are on the key
    // list, so even a container under them drops whole. Losing a username
    // beside the password is harmless; an opaque scalar under `credentials`
    // surviving is the leak.
    const out = redactRecordedBody({
      credential: "user:pass-base64",
      credentials: { password: "hunter2", username: "violet" },
      passwd: "x",
      "private-key": "-----BEGIN...",
    }) as Record<string, unknown>;
    expect(out.credential).toBe("<redacted>");
    expect(out.credentials).toBe("<redacted>");
    expect(out.passwd).toBe("<redacted>");
    expect(out["private-key"]).toBe("<redacted>");
  });

  it("aNonCredentialContainerIsWalkedSoItsOwnCredentialKeysAreJudgedInPlace", () => {
    // `profile` is not on the key list — the walk descends and the key rule
    // fires where the credential actually is, keeping the username.
    const out = redactRecordedBody({
      profile: { password: "hunter2", username: "violet" },
    }) as Record<string, unknown>;
    expect(out.profile).toEqual({ password: "<redacted>", username: "violet" });
  });
});

describe("JSON cookie values the quoted-key rule must cover", () => {
  it("redacts a set-cookie array, keeping the JSON valid", () => {
    const out = redactText('{"set-cookie":["sid=opaqueSession; HttpOnly","b=opaqueTwo"]}');
    expect(out).not.toContain("opaque");
    expect(
      z.strictObject({ "set-cookie": z.literal("<redacted>") }).parse(JSON.parse(out)),
    ).toBeTruthy();
  });

  it("redacts a cookie value containing escaped quotes, keeping the JSON valid", () => {
    const out = redactText(JSON.stringify({ "set-cookie": 'sid="opaqueSession"; HttpOnly' }));
    expect(out).not.toContain("opaqueSession");
    expect(
      z.strictObject({ "set-cookie": z.literal("<redacted>") }).parse(JSON.parse(out)),
    ).toBeTruthy();
  });
});

/**
 * A literal hit must not hide a credential shape from the shape scrubber: the
 * marker it inserts ends a JWT or URL match early, and what lies beyond the
 * marker then matches nothing. All values are synthetic.
 */
describe("createSecretRedactor: a literal cannot cut a credential shape", () => {
  const HEADER = "eyJhbGciOiJIUzI1NiJ9";
  const PAYLOAD = "eyJzdWIiOiJzeW50aGV0aWMifQ";
  // `OK` is a real learned literal: a sensitive read registers its statusText.
  const JWT = `${HEADER}.${PAYLOAD}.sYnThEtIcSiGOKnAtUrEtailpiece`;
  const OTHER_JWT = `${HEADER}.${PAYLOAD}.sYnThEtIcSiGnAtUrEtailpiece`;
  const JOIN_PATH = "/org/t/rooms/room_a/join";
  const JOIN_URL = `http://192-0-2-1.sslip.io:9473${JOIN_PATH}?t=${JWT}`;

  it("a join URL cut inside its token keeps the endpoint and loses the token", () => {
    expect(createSecretRedactor(["OK"])(JSON.stringify({ joinUrl: JOIN_URL }))).toBe(
      `{"joinUrl":"http://192-0-2-1.sslip.io:9473${JOIN_PATH}?<redacted-secret>"}`,
    );
  });

  // `947` is a real learned literal too: a content-length header value. It cuts
  // the URL at its port, so the query scrubber would never see the query. The
  // port's colon goes as `new URL` normalizes the empty port the cut leaves.
  it.each([
    ["only the port", ["947"]],
    ["the port and the token", ["OK", "947"]],
  ])("a join URL cut at %s loses the token", (_where, literals) => {
    expect(createSecretRedactor(literals)(JSON.stringify({ joinUrl: JOIN_URL }))).toBe(
      `{"joinUrl":"http://192-0-2-1.sslip.io/<redacted-secret>3${JOIN_PATH}?<redacted-secret>"}`,
    );
  });

  it("an opaque query value does not survive a cut at the port", () => {
    expect(createSecretRedactor(["947"])("got http://h.example:9473/x?t=opaque-code end")).toBe(
      "got http://h.example/<redacted-secret>3/x?<redacted-secret> end",
    );
  });

  it.each([
    ["bearer token", "sent bearer abcOKdef here", "sent <redacted-secret> here"],
    [
      "authorization value",
      "authorization: Basic abcOKdef end",
      "authorization: <redacted-secret> end",
    ],
    ["cookie line", "set-cookie: a=bOKc; Path=/", "set-cookie: <redacted>"],
    ["JSON credential", '{"token":"abcOKdef"}', '{"token":"<redacted-secret>"}'],
    ["key=value credential", "password=abcOKdef1 end", "password=<redacted-secret> end"],
    ["bracketed key=value", "password=[abcOKdef1 end", "password=<redacted-secret> end"],
    ["email", "from persOKon@test.example end", "from <redacted-secret> end"],
    ["relative URL query", "see /cb?code=abcOKdef end", "see /cb?<redacted-secret> end"],
    ["protocol-relative userinfo", "to //user:paOKss@h.example/x", "to <redacted-secret>"],
    ["absolute URL userinfo", "to https://user:paOKss@h.example/x", "to <redacted-secret>"],
    ["URL username alone", "to https://usOKer@h.example/x", "to <redacted-secret>"],
    ["URL password alone", "to https://:paOKss@h.example/x", "to <redacted-secret>"],
    [
      "fragment",
      "to https://h.example/x#abcOKdef end",
      "to https://h.example/x#<redacted-secret> end",
    ],
  ])("a literal inside a %s leaves nothing of it", (_label, text, expected) => {
    expect(createSecretRedactor(["OK"])(text)).toBe(expected);
  });

  it("a presigned URL's key id and signature do not survive a cut, in a query no rule names", () => {
    // Only the URL rule protects these: no credential rule names `X-Amz-*`. A
    // short literal in the host or query must not end the URL match before them.
    const presigned =
      "https://b.s3.us-west-2.amazonaws.com/k?X-Amz-Credential=AKIAEXAMPLE%2F2026" +
      "&X-Amz-Expires=14400&X-Amz-Signature=0123abcdef";
    expect(createSecretRedactor(["2"])(JSON.stringify({ uploadUrl: presigned }))).toBe(
      '{"uploadUrl":"https://b.s3.us-west-/<redacted-secret>.amazonaws.com/k?<redacted-secret>"}',
    );
    expect(createSecretRedactor(["14400"])(JSON.stringify({ uploadUrl: presigned }))).toBe(
      '{"uploadUrl":"https://b.s3.us-west-2.amazonaws.com/k?<redacted-secret>"}',
    );
  });

  it("a literal in a credential key cannot unmask the key's value", () => {
    // `TOKEN` is the rule's name, cut by the literal.
    expect(createSecretRedactor(["OK"])("TOKEN=abcdef123 end")).toBe(
      "T<redacted-secret>EN=<redacted-secret> end",
    );
    expect(createSecretRedactor(["token"])("token=abcdef123 end")).toBe(
      "<redacted-secret>=<redacted-secret> end",
    );
    const json = createSecretRedactor(["OK"])('{"TOKEN":"abcdef123"}');
    expect(json).toBe('{"T<redacted-secret>EN":"<redacted-secret>"}');
    expect(JSON.parse(json)).toEqual({ "T<redacted-secret>EN": "<redacted-secret>" });
  });

  it("a literal that spills past a shape's start masks the shape too", () => {
    // The hit starts in plain text and ends inside the JWT's first segment.
    const literal = `run ${HEADER.slice(0, 12)}`;
    expect(createSecretRedactor([literal])(`a run ${OTHER_JWT} b`)).toBe("a <redacted-secret> b");
  });

  it("a shape containing another is masked through it", () => {
    expect(createSecretRedactor(["947"])(`Cookie: u=http://h.example:9473/x?t=${JWT}`)).toBe(
      "Cookie: <redacted>",
    );
  });

  it("a shape the URL's masked query cuts goes with it, though no literal touches it", () => {
    // The literal touches only the port, so the URL's query is masked. That cuts
    // the cookie rule's `cookie:`, which ends past the URL at the end of the line.
    expect(createSecretRedactor(["947"])("GET http://h.example:9473/x?cookie: abc def")).toBe(
      "GET http://h.example/<redacted-secret>3/x?<redacted-secret> <redacted-secret>",
    );
  });

  it("a literal over a JSON value's closing quote cannot expose the next pair", () => {
    // Its marker leaves the first value unterminated, so the JSON rule ends that
    // value at the next pair's opening quote and no longer sees that pair.
    const text = '{"token":"abc123OKdef"} 20 {"token":"ghijkl789"}';
    expect(createSecretRedactor(['OKdef"} 20'])(text)).toBe(
      '{"token":"<redacted-secret> {"token":"<redacted-secret>"}',
    );
  });

  it("a JSON credential array stays valid JSON beside a literal, and loses every value", () => {
    const out = createSecretRedactor(["OK"])('{"set-cookie":["a=1","b=2"],"status":"OK"}');
    expect(out).toBe('{"set-cookie":"<redacted>","status":"<redacted-secret>"}');
    expect(JSON.parse(out)).toEqual({ "set-cookie": "<redacted>", status: "<redacted-secret>" });
    expect(createSecretRedactor(["OK"])('{"cookie":["aOKb", "cd"]}')).toBe(
      '{"cookie":"<redacted>"}',
    );
  });

  // At this size a backtracking pattern never returns. A synchronous regex ignores a
  // test timeout, but `vm`'s bound terminates it, so a regression fails here rather
  // than stalling the suite. The bound only ends a stuck run: nothing asserts speed.
  it.each([
    ["with no literal", (text: string) => redactText(text), "", '"cookie":['],
    ["under a credential name", (text: string) => redactText(text), "", '"access_token":['],
    ["under a header name", (text: string) => redactText(text), "", '"authorization":['],
    [
      "behind a cookie line that used to discard it",
      (text: string) => createSecretRedactor(["OK"])(text),
      "<redacted-secret> Cookie: <redacted>",
      'OK Cookie: "cookie":[',
    ],
  ])(
    "an unterminated JSON credential array does not backtrack, %s",
    (_label, redact, expected, head) => {
      const text = `${head}${'"x" '.repeat(200)}!`;
      const out = runInNewContext("run()", { run: () => redact(text) }, { timeout: 10_000 });
      expect(out).toBe(expected === "" ? text : expected);
    },
  );

  it("the array rule still takes every spacing it took before", () => {
    for (const array of ['["a","b"]', '["a" , "b"]', '["a" "b"]', '[ "a",\n"b", ]', "[]"]) {
      expect(redactText(`{"cookie":${array}}`)).toBe('{"cookie":"<redacted>"}');
    }
  });

  it("an unparseable protocol-relative authority does not survive a cut", () => {
    // Its `/` hides the userinfo from the parser, so `redactUrl` drops it all.
    expect(createSecretRedactor(["OK"])("to //user:pOKa/ss@h.example/x end")).toBe(
      "to <redacted-secret> end",
    );
  });

  it("an unparseable absolute URL holding an `@` loses its authority and path", () => {
    // The bad port makes the parser refuse it, so nothing else would take the password.
    const url = "https://user:SuperSecret!@h.example:99999/p";
    expect(redactText(`to ${url} end`)).toBe("to https://<redacted> end");
    expect(redactText("to https://user:pa/ss@h.example:99999/p end")).toBe(
      "to https://<redacted> end",
    );
    expect(createSecretRedactor(["OK"])(`OK ${url}`)).toBe("<redacted-secret> <redacted-secret>");
    // An `@` only in the query says nothing about userinfo: the endpoint stays.
    expect(redactText("to https://h.example:99999/p?by=a@b end")).toBe(
      "to https://h.example:99999/p?<redacted> end",
    );
  });

  it("an unparseable absolute URL keeps its endpoint and loses its query", () => {
    expect(createSecretRedactor(["OK"])("OK http://h.example:99999/x?t=abc")).toBe(
      "<redacted-secret> http://h.example:99999/x?<redacted><redacted-secret>",
    );
  });

  // The parser takes these for userinfo where a pattern would not. In the first,
  // an email rule's match also cuts the URL ahead of the password.
  it.each([
    ["extra slashes", "https:///alice@example.net:SuperSecret!@h.example/p"],
    ["a backslash", "https://\\alice:SuperSecret!@h.example/p"],
  ])("noncanonical userinfo after %s does not survive beside a literal", (_label, url) => {
    expect(createSecretRedactor(["OK"])(`OK ${url}`)).toBe("<redacted-secret> <redacted-secret>");
  });

  it("a literal that contains a shape is still masked whole", () => {
    // Running shapes first would rewrite this URL so the literal no longer
    // matched, and would publish its path: the reason shapes do not simply run
    // ahead of the mask.
    const literal = "https://h.example/invite/AbC123?x=1";
    expect(createSecretRedactor([literal])(`link ${literal} sent`)).toBe(
      "link <redacted-secret> sent",
    );
    expect(createSecretRedactor(["prefix-Bearer abc"])("prefix-Bearer abcdef end")).toBe(
      "<redacted-secret> end",
    );
  });

  it("a text with a literal has every credential masked; one without keeps each rule's marker", () => {
    const text = `then ${OTHER_JWT} from person@test.example`;
    expect(createSecretRedactor(["OK"])(`OK ${text}`)).toBe(
      "<redacted-secret> then <redacted-secret> from <redacted-secret>",
    );
    expect(createSecretRedactor(["OK"])(text)).toBe("then <redacted-jwt> from <email>");
  });

  it("a literal in a URL with nothing to scrub cuts only itself", () => {
    expect(createSecretRedactor(["947"])("GET http://h.example:9473/x done")).toBe(
      "GET http://h.example/<redacted-secret>3/x done",
    );
  });

  it("is stable on its own output, as the REST-then-daemon chain needs", () => {
    const redact = createSecretRedactor(["OK", "947"]);
    const once = redact(`${JOIN_URL} and ${OTHER_JWT}`);
    expect(once).toBe(
      `http://192-0-2-1.sslip.io/<redacted-secret>3${JOIN_PATH}?<redacted-secret> and <redacted-secret>`,
    );
    expect(redact(once)).toBe(once);
  });

  it("past the masking budget the whole text is still masked", () => {
    const nested = Array.from({ length: 64 }, (_, i) => "x".repeat(i + 1));
    expect(createSecretRedactor(nested)("x".repeat(16 * 1024))).toBe("<redacted-secret>");
  });
});

describe("a relative URL's fragment is stripped whatever its path holds", () => {
  it.each([
    "/keep#t=synthetic-cap-5c1e",
    "/team/@alice#t=synthetic-cap-5c1e",
    "/équipe/x;v=1#t=synthetic-cap-5c1e",
    "./keep#t=synthetic-cap-5c1e",
    "../keep?t=synthetic-cap-5c1e",
  ])("stripsTheFragmentOf %s", (path) => {
    const out = redactText(`web goto → ${path} (timeout 30000ms)`);
    expect(out).not.toContain("synthetic-cap-5c1e");
    // The path is re-serialized by the URL parser (`é` as `%C3%A9`); only the fragment goes.
    expect(out).toMatch(/^web goto → \.{0,2}\/\S*[?#]<redacted> \(timeout 30000ms\)$/);
  });
});

it("stripsTheFragmentOfALinkQuotedInBackticks", () => {
  const out = redactText("open `/keep#t=synthetic-cap-5c1e` now");
  expect(out).toBe("open `/keep#<redacted>` now");
});

describe("relative-URL scrubbing stays linear on text a page controls", () => {
  // Every `=` both opens a candidate and continues a path: a backtracking regex
  // rescans the rest of the text from each one (about 19 s for this input).
  it("scansARunOfCandidateStartsOnce", () => {
    const hostile = "/=".repeat(64_000);
    expect(redactText(hostile)).toBe(hostile);
    expect(redactText(`${hostile}#t=synthetic-cap-5c1e`)).not.toContain("synthetic-cap-5c1e");
  }, 2_000);
});

describe("a secret is masked in the spellings a URL, a form or a JSON string gives it", () => {
  const token = "Ab3+xY/9zQ==";
  const phrase = 'blue "harbor" lamp';
  const redact = createSecretRedactor([token, phrase]);
  const redactValues = createSecretValueRedactor([token, phrase]);

  it.each([
    ["a path segment", `https://app.example/reset/${encodeURIComponent(token)}`],
    ["a relative request line", `GET /reset/${encodeURIComponent(token)} 200`],
    ["a form body", `${new URLSearchParams({ t: phrase, next: "1" })}`],
    [
      "a lowercase-hex path",
      `GET /reset/${encodeURIComponent(token).replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase())} 200`,
    ],
    ["an encodeURI path", `/p/${encodeURI(phrase)}`],
  ])("masksAnEncodedSecretIn %s", (_where, text) => {
    for (const out of [redact(text), redactValues(text)]) {
      expect(out).toContain("<redacted-secret>");
      expect(out).not.toMatch(/Ab3|xY|9zQ|harbor/i);
    }
  });

  it("masksAFormEncodedSecretWithThePunctuationOnlyTheFormSerializerEscapes", () => {
    const tilde = "synthetic~capability!5c1e";
    const body = `${new URLSearchParams({ t: tilde })}`;
    expect(body).toBe("t=synthetic%7Ecapability%215c1e");
    expect(createSecretRedactor([tilde])(body)).toBe("t=<redacted-secret>");
  });

  it("masksAJsonEscapedSecretInsideAStillParsableBody", () => {
    const body = z
      .strictObject({ note: z.string() })
      .parse(JSON.parse(redactValues(JSON.stringify({ note: phrase }))));
    expect(body).toEqual({ note: "<redacted-secret>" });
  });

  it("leavesUnrelatedEncodedPathsAlone", () => {
    const path = "https://app.example/docs/hello%20world/a%2Fb";
    expect(redact(path)).toBe(path);
  });
});

describe("a secret is matched in the text as decoded, in any spelling an encoder writes", () => {
  const secret = "Ab3+xY/9zQ==synthetic";
  const marked = "Ab3&x<y-synthetic9";
  const accented = "grän-synthetic-77";
  const redactors = [
    createSecretRedactor([secret, marked, accented]),
    createSecretValueRedactor([secret, marked, accented]),
  ];
  const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, (t) => t.toLowerCase());
  const mixedHex = (text: string) =>
    text.replace(/%[0-9A-F]{2}/g, (t, at: number) => (at % 2 ? t.toLowerCase() : t));

  it.each([
    ["Python quote(safe='/')", encodeURIComponent(secret).replace(/%2F/g, "/")],
    ["Go url.PathEscape", "Ab3+xY%2F9zQ==synthetic"],
    ["double percent-encoding", encodeURIComponent(encodeURIComponent(secret))],
    ["lowercase hex", lowerHex(encodeURIComponent(secret))],
    ["mixed-case hex", mixedHex(encodeURIComponent(secret))],
    ["PHP json_encode", JSON.stringify(secret).slice(1, -1).replace(/\//g, "\\/")],
    ["Go/Rails JSON escapes", "Ab3\\u0026x\\u003cy-synthetic9"],
    ["Python ensure_ascii", "gr\\u00e4n-synthetic-77"],
    ["HTML entities", "Ab3&amp;x&lt;y-synthetic9"],
    ["form encoding", new URLSearchParams({ t: secret }).toString().slice(2)],
  ])("%s", (_encoder, spelling) => {
    for (const redact of redactors) {
      const out = redact(`before ${spelling} after`);
      expect(out).toBe("before <redacted-secret> after");
    }
  });

  it("aBearerTokenInPhpEscapedJsonIsMaskedWholeByShapeAlone", () => {
    const out = redactText('{"auth":"Bearer Ab3+xY\\/9zQsyntheticKey"}');
    expect(z.strictObject({ auth: z.string() }).parse(JSON.parse(out))).toEqual({
      auth: "<redacted-auth>",
    });
  });

  it("leavesTextThatOnlyLooksEncodedAlone", () => {
    const text = "100% sure, a+b=c, path\\/x &copy; 50%25 off";
    for (const redact of redactors) expect(redact(text)).toBe(text);
  });
});

describe("a secret cut by a truncation boundary is masked by its prefix", () => {
  const secret = "Ab3+xY/9zQsynthSECRETkey0000000000000000";
  const redact = createSecretValueRedactor([secret]);

  it.each([
    [
      "a body cap",
      `Bearer ${secret.slice(0, 30)}…[truncated to 65536 bytes]`,
      "Bearer <redacted-secret>…[truncated to 65536 bytes]",
    ],
    ["a header cap", `x-key ${secret.slice(0, 20)}…`, "x-key <redacted-secret>…"],
    ["the end of the text", `token ${secret.slice(0, 12)}`, "token <redacted-secret>"],
    [
      "an escape the cap left unfinished",
      `body ${encodeURIComponent(secret).slice(0, 20)}%2…[truncated to 65536 bytes]`,
      "body <redacted-secret>…[truncated to 65536 bytes]",
    ],
  ])("at %s", (_where, text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it("leavesAShortOrUnrelatedEndingAlone", () => {
    expect(redact(`token ${secret.slice(0, 7)}`)).toBe(`token ${secret.slice(0, 7)}`);
    expect(redact("the end Ab3+xY/Q")).toBe("the end Ab3+xY/Q");
  });
});

describe("decoded matching stays linear on large hostile text", () => {
  it("decodesAMegabyteOfEscapesInBoundedTime", () => {
    const redact = createSecretRedactor(["Ab3+xY/9zQ==synthetic"]);
    const encoded = encodeURIComponent("Ab3+xY/9zQ==synthetic");
    for (const unit of ["%25", "\\u0041", "&amp;", "+%2B", "A%252541\\u0042&amp;+"]) {
      const filler = unit.repeat(Math.floor(350_000 / unit.length));
      const out = redact(`${filler} ${encoded} ${filler}`);
      expect(out).not.toContain(encoded);
      expect(out).toContain("<redacted-secret>");
    }
  }, 5_000);
});

describe("decoded views keep exact offsets and every decoding round", () => {
  it("masksASecretAfterAnEmojiEntity", () => {
    for (const redact of [
      createSecretRedactor(["A&Bsecret"]),
      createSecretValueRedactor(["A&Bsecret"]),
    ])
      expect(redact("&#128512; A&amp;Bsecret end")).toBe("&#128512; <redacted-secret> end");
  });

  it("masksASecretThatHoldsAnEscapeOnceDoubleEncoded", () => {
    // Only the first decoding round gives this secret back.
    const secret = "Abc%2FdefSecret";
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact(`before ${encodeURIComponent(secret)} after`)).toBe(
        "before <redacted-secret> after",
      );
  });

  it("masksAnEncodedSecretCutByACap", () => {
    const secret = "Ab3+xY/9zQsynthSECRETkey0000000000000000";
    const text = `body ${encodeURIComponent(secret).slice(0, 30)}…[truncated to 65536 bytes]`;
    expect(createSecretValueRedactor([secret])(text)).not.toContain("9zQsynth");
  });

  it("leavesProseEllipsesAloneAndBoundsManyCutMarkers", () => {
    const redact = createSecretValueRedactor(["Ab3+xY/9zQsynthSECRETkey0000000000000000"]);
    const prose = "Loading… please wait… almost there…";
    expect(redact(prose)).toBe(prose);
    // Every ellipsis here is a cut marker (before a closing quote), and none
    // ends a secret: the text is published as written, in bounded time.
    const markers = 'x…"'.repeat(20_000);
    expect(redact(markers)).toBe(markers);
  }, 2_000);
});

it("masksAnEmailWithALongLocalPart", () => {
  const address = `${"a.b%2B".repeat(15)}@example.com`;
  expect(redactText(`to ${address} now`)).toBe("to <email> now");
});

describe("decoded views nest in any order and keep every character", () => {
  it("masksAPercentEncodedJsonEscapedSecret", () => {
    const secret = "Ab3+xY/9zQ==synthetic";
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact("x Ab3%2BxY%5C%2F9zQ%3D%3Dsynthetic y")).toBe("x <redacted-secret> y");
  });

  it("keepsAByteOrderMarkInsideAPercentEncodedSecret", () => {
    const secret = "synthetic\uFEFFkey-77";
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact("x synthetic%EF%BB%BFkey-77 y")).toBe("x <redacted-secret> y");
  });
});

it("masksAJsonEscapedSecretAfterABackslash", () => {
  const secret = 'blue "harbor" lamp';
  const body = `\\${JSON.stringify(secret).slice(1, -1)}`;
  for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
    expect(redact(body)).toBe("\\<redacted-secret>");
});

it("masksASecretCutByTheNetworkLogUrlCap", () => {
  const secret = "opaque-credential-0123456789abcdef";
  expect(
    createSecretValueRedactor([secret])(`https://h.example/x/${secret.slice(0, 20)}…<truncated>`),
  ).toBe("https://h.example/x/<redacted-secret>…<truncated>");
});

describe("decoding and cut detection hold at their edges", () => {
  it("decodesADeepChainBesideOtherEncodings", () => {
    const secret = "north/cedar-secret";
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact("\\u0041 &amp; + north%25252Fcedar-secret end")).not.toContain("cedar");
  });

  it("masksASecretCutInsideAPercentEncodedCharacter", () => {
    const secret = "Abcdefghi\u20acrest-of-secret";
    expect(createSecretValueRedactor([secret])("x Abcdefghi%E2%82…")).toBe("x <redacted-secret>…");
  });

  it("masksASecretWhoseOwnTextLooksLikeAnUnfinishedEscape", () => {
    const secret = "Abcdefg&abcdefg-rest";
    expect(createSecretValueRedactor([secret])("x Abcdefg&abcdefg…")).toBe("x <redacted-secret>…");
  });
});

it("masksADoublyJsonEscapedUnicodeSecretBesideOtherEncodings", () => {
  const secret = "Synth\u00e9tic-key-9a";
  const once = JSON.stringify(secret).slice(1, -1).replace("\u00e9", "\\u00e9");
  const twice = JSON.stringify(once).slice(1, -1);
  const noise = String.raw`\u0041 &amp;amp; %252541 + `;
  for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
    expect(redact(`${noise}${twice}`)).not.toContain("tic-key-9a");
});

it("masksASecretThatHoldsAnEntityWhenUriEncoded", () => {
  const secret = "blue &amp; harbor";
  for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
    expect(redact("response blue%20&amp;%20harbor done")).toBe("response <redacted-secret> done");
});

it("aRepetitiveSecretCutByACapIsMaskedWithoutMaskingTheWholeText", () => {
  const capped = `plain-tok-4c7e9a1b ${"z".repeat(45)}…[truncated to 64 bytes]`;
  expect(createSecretValueRedactor([capped])(`data ${capped}`)).toBe("data <redacted-secret>");
  const whole = `plain-tok-4c7e9a1b ${"z".repeat(200)}`;
  expect(createSecretValueRedactor([whole])(`data ${capped}`)).toBe(
    "data <redacted-secret>…[truncated to 64 bytes]",
  );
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

describe("masking depends on the text, never on how much the session has learned", () => {
  // A bearer token plus a session cookie is already this much.
  const learned = Array.from({ length: 9 }, (_, i) => syntheticSecret(500, i + 1));
  const redactors = [createSecretRedactor(learned), createSecretValueRedactor(learned)];

  it.each(["attest.rest.request-ladder", "browser interaction failed", "ok", "invoice-2041"])(
    "leavesAShortTextWithNoSecretAlone: %s",
    (text) => {
      for (const redact of redactors) expect(redact(text)).toBe(text);
    },
  );

  it("stillMasksAWholeAndACutSecretBesideALargeLearnedSet", () => {
    const secret = learned[4] as string;
    for (const redact of redactors) {
      expect(redact(`detail ${secret} end`)).toBe("detail <redacted-secret> end");
      expect(redact(`body ${secret.slice(0, 40)}…[truncated to 64 bytes]`)).toBe(
        "body <redacted-secret>…[truncated to 64 bytes]",
      );
      expect(redact(`token ${secret.slice(0, 12)}`)).toBe("token <redacted-secret>");
    }
  });

  it("masksOnlyTheCutSecretWhenManyMarkersSurroundIt", () => {
    const secret = learned[2] as string;
    const noise = 'x…"'.repeat(5_000);
    expect(createSecretValueRedactor(learned)(`${noise} ${secret.slice(0, 30)}…" ${noise}`)).toBe(
      `${noise} <redacted-secret>…" ${noise}`,
    );
  });

  it("masksACutTokenAmongTokensThatShareItsOpening", () => {
    // Ten tokens with one header: nine fail a few characters past it.
    const header = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9x";
    const tokens = Array.from({ length: 10 }, (_, i) => header + syntheticSecret(1_000, i + 50));
    const cut = (tokens[9] as string).slice(0, 900);
    for (const redact of [createSecretRedactor(tokens), createSecretValueRedactor(tokens)])
      expect(redact(`body ${cut}`)).toBe("body <redacted-secret>");
  });

  it("masksACutSecretAfterManyDecoysOfItsOpening", () => {
    const secret = `abcdefgh${syntheticSecret(1_000, 77)}`;
    const decoys = "abcdefgh ".repeat(400);
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact(`${decoys}${secret.slice(0, 40)}`)).toBe(`${decoys}<redacted-secret>`);
  });

  it("neverPublishesACutPrefixWhenTheSearchRunsOutOfBudget", () => {
    // Runs of the secret's own character, each a long failed candidate: the
    // search gives up comparing, and must not then publish the real cut prefix.
    const secret = `${"z".repeat(1_000)}q`;
    const text = `status ok ${`${"z".repeat(100)}y`.repeat(9)}${"z".repeat(100)}`;
    const out = createSecretValueRedactor([secret])(text);
    expect(out.startsWith("status ok ")).toBe(true);
    expect(out.endsWith("<redacted-secret>")).toBe(true);
    expect(out.endsWith(`${"z".repeat(8)}`)).toBe(false);
  });

  it("leavesARunOfASecretsOwnCharacterReadableWhenItEndsDifferently", () => {
    // Each place in the run agrees with the secret for hundreds of characters
    // before the last one differs, so reading from the opening at every place
    // would spend the budget and mask the clean text unread.
    const secret = `${"0".repeat(287)}2`;
    const text = `${"0".repeat(255)}1`;
    for (const redact of [createSecretRedactor([secret]), createSecretValueRedactor([secret])])
      expect(redact(text)).toBe(text);
  });

  it("staysBoundedWhenAThousandSecretsShareAnOpeningTheTextRepeats", () => {
    // Every opening in the text is a cut prefix of all 1,000 secrets: one span
    // per place, not one per secret (5,000,000 spans would exhaust the heap).
    const shared = Array.from(
      { length: 1_000 },
      (_, i) => `abcdefgh${syntheticSecret(38, i + 900)}`,
    );
    const out = createSecretValueRedactor(shared)('abcdefgh…"'.repeat(5_000));
    // Each opening is masked up to its own cut, and every marker stays.
    expect(out).toBe('<redacted-secret>…"'.repeat(5_000));
  }, 5_000);

  // One sensitive response listing this many links on the app's own origin
  // teaches every one of them. Each is longer than a clean URL on that origin
  // and shares its first 8 characters, so each is a candidate wherever one ends.
  const links = Array.from(
    { length: 50_000 },
    (_, i) => `http://127.0.0.1:5000/items/${i}?view=full`,
  );
  // Each paired with the same redactor for a session that learned nothing.
  const linkRedactors = [
    [createSecretRedactor(links), createSecretRedactor([])],
    [createSecretValueRedactor(links), createSecretValueRedactor([])],
  ] as const;

  it("leavesACleanValueReadableHoweverManyLearnedValuesShareItsOpening", () => {
    const page = "http://127.0.0.1:5000/items?page=2";
    for (const [redact, unlearned] of linkRedactors) {
      for (const text of [page, `GET ${page}`]) expect(redact(text)).toBe(unlearned(text));
    }
    expect(createSecretValueRedactor(links)(page)).toBe(page);
    // 15s (not 5s) tolerates 50k-entry construction under full parallel worker
    // contention while still catching quadratic regressions.
  }, 15_000);

  it("stillMasksACutValueAmongThousandsThatShareItsOpening", () => {
    const cut = (links[4_321] as string).slice(0, 32);
    for (const [redact, unlearned] of linkRedactors) {
      expect(redact(`body ${cut}…[truncated to 64 bytes]`)).toBe(
        "body <redacted-secret>…[truncated to 64 bytes]",
      );
      // A cut that no learned value continues is left as it was.
      const unknown = '"http://127.0.0.1:5000/items/x…"';
      expect(redact(unknown)).toBe(unlearned(unknown));
    }
  }, 5_000);

  it("keepsATextThatSortsBetweenTwoSecretsAgreeingWithParts", () => {
    // The text sorts between the two: it differs from the first at its 9th
    // character and from the second at its 10th, while the first agrees
    // with it again after that. Neither secret starts with it.
    const secrets = ["ababababaaa", "ababababbbbaa"];
    const pairs = [
      [createSecretRedactor(secrets), createSecretRedactor([])],
      [createSecretValueRedactor(secrets), createSecretValueRedactor([])],
    ] as const;
    for (const [redact, unlearned] of pairs) {
      expect(redact("id ababababba")).toBe(unlearned("id ababababba"));
      expect(redact("id ababababbbb")).toBe("id <redacted-secret>");
    }
  });

  it("masksACutSecretWhenItsNeighboursSettleTheSearchWithoutReadingTheText", () => {
    // Secrets that agree with each other longer than with the text let the
    // search decide a step from what it knows of them. One secret in each set
    // starts with the text, and is found only if those steps go the right way.
    const sets = [
      [["aaa", "aab", "aba", "b"], "id ababababab"],
      [["aa", "baa", "bbaa", "bbab", "bbb"], "id ababababba"],
    ] as const;
    for (const [suffixes, text] of sets) {
      const secrets = suffixes.map((suffix) => `abababab${suffix}`);
      for (const redact of [createSecretRedactor(secrets), createSecretValueRedactor(secrets)])
        expect(redact(text)).toBe("id <redacted-secret>");
    }
  });

  it("leavesALongCleanValueReadableBesideLearnedValuesThatShareMostOfIt", () => {
    // Half the learned values agree with the clean ones for 2,000 characters,
    // half part from them right after the origin. A search that read those
    // 2,000 characters again at every step ran out of budget and masked them.
    const origin = "http://127.0.0.1:5000";
    const deep = `${origin}/${"segment/".repeat(250)}item-`;
    const learnedHere = [
      ...Array.from({ length: 128 }, (_, i) => `${deep}${1_000 + i}/private`),
      ...Array.from({ length: 128 }, (_, i) => `${origin}/a${i}`),
    ];
    const pairs = [
      [createSecretRedactor(learnedHere), createSecretRedactor([])],
      [createSecretValueRedactor(learnedHere), createSecretValueRedactor([])],
    ] as const;
    for (const [redact, unlearned] of pairs) {
      // One sorts among the learned values, one after all of them.
      for (const text of [`${deep}0999`, `${deep}9999`]) expect(redact(text)).toBe(unlearned(text));
      expect(redact(`body ${deep}10…[truncated to 64 bytes]`)).toBe(
        "body <redacted-secret>…[truncated to 64 bytes]",
      );
    }
  });

  it("staysFastForShortTextsWhenTensOfThousandsOfSecretsShareAnOpening", () => {
    const shared = Array.from(
      { length: 40_000 },
      (_, i) => `abcdefgh${i.toString(36).padStart(8, "k")}`,
    );
    const redact = createSecretValueRedactor(shared);
    for (let i = 0; i < 200; i++) {
      const code = `attest.rest.step-${i}`;
      expect(redact(code)).toBe(code);
    }
  }, 5_000);

  it("staysFastWithMegabytesOfLearnedSecrets", () => {
    // 2 MiB of secrets, half the session cap: the cost of a text must not
    // multiply by it for each cut marker the text holds.
    const many = Array.from({ length: 400 }, (_, i) => syntheticSecret(5_000, i + 101));
    const redact = createSecretValueRedactor(many);
    for (let i = 0; i < 2_000; i++) {
      const code = `attest.rest.step-${i}`;
      expect(redact(code)).toBe(code);
    }
    const markers = 'x…"'.repeat(20_000);
    expect(redact(markers)).toBe(markers);
    const cut = `${markers} ${(many[7] as string).slice(0, 64)}…[truncated to 64 bytes]`;
    expect(redact(cut)).toBe(`${markers} <redacted-secret>…[truncated to 64 bytes]`);
  }, 5_000);
});

describe("a known secret is masked in its base64 spellings", () => {
  // Synthetic. 29 bytes, so each alignment leaves a different unstable edge.
  const secret = "synthetic-b64-capability-7f3a";
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const redactors = [createSecretRedactor([secret]), createSecretValueRedactor([secret])];
  const pieces = [0, 1, 2].flatMap((lead) => {
    const core = b64(`${"\0".repeat(lead)}${secret}`).slice(4, -4);
    return Array.from({ length: core.length - 7 }, (_, i) => core.slice(i, i + 8));
  });
  const expectMasked = (text: string) => {
    for (const redact of redactors) {
      const out = redact(text);
      expect(out).toContain("<redacted-secret>");
      for (const form of [out, out.replace(/-/g, "+").replace(/_/g, "/")])
        for (const piece of pieces) expect(form).not.toContain(piece);
    }
  };

  it("masksTheSecretEncodedAlonePaddedAndUnpadded", () => {
    const padded = b64(secret);
    expect(padded.endsWith("=")).toBe(true);
    expectMasked(`blob ${padded} end`);
    expectMasked(`blob ${padded.replace(/=+$/, "")} end`);
    for (const redact of redactors)
      expect(redact(`blob ${padded.replace(/=+$/, "")} end`)).toBe("blob <redacted-secret> end");
  });

  it.each([0, 1, 2])("masksTheSecretEmbeddedAtByteOffset%iOfALongerPayload", (offset) => {
    const payload = `${"u:p".slice(0, offset)}${secret}|scope=read&ttl=3600`;
    expectMasked(`config: ${b64(payload)}`);
    expectMasked(`config: ${b64(`{"n":1,"note":"${payload}"}`)}`);
  });

  it("masksTheUrlSafeAlphabet", () => {
    // `?>` and `~~` put `/` and `+` in the standard alphabet's output.
    const marked = "synth?>etic~~b64?>capability~~7f3a?>";
    const standard = b64(`id=${marked};`);
    expect(standard).toMatch(/[+/]/);
    const urlSafe = standard.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const redact of [createSecretRedactor([marked]), createSecretValueRedactor([marked])]) {
      for (const text of [standard, urlSafe]) {
        const out = redact(`t ${text}`);
        expect(out).toContain("<redacted-secret>");
        expect(out.length).toBeLessThan(40);
      }
    }
  });

  it("masksABase64SpellingThatIsItselfPercentEncoded", () => {
    // `+` and `/` inside the spelling, so only percent-decoding can find it.
    const marked = "synth?>etic~~b64?>capability~~7f3a?>";
    const encoded = encodeURIComponent(b64(`x${marked}`));
    expect(encoded).toMatch(/[A-Za-z0-9](?:%2B|%2F)[A-Za-z0-9]/);
    for (const redact of [createSecretRedactor([marked]), createSecretValueRedactor([marked])]) {
      const out = redact(`/cb/${encoded}/done`);
      expect(out).toMatch(/^\/cb\/.{0,4}<redacted-secret>.{0,8}\/done$/);
    }
  });

  it.each([
    ["base64 at 76 columns", 76, "\n"],
    ["openssl at 64 columns", 64, "\n"],
    ["MIME with CRLF", 76, "\r\n"],
  ])("masksASecretSplitByTheLineBreaksOf %s", (_writer, columns, eol) => {
    // The secret straddles the first break, wherever its bytes fall in a group.
    for (const lead of [0, 1, 2].map((shift) => (columns * 3) / 4 - 10 + shift)) {
      const encoded = b64(
        `${"h".repeat(lead)}${secret} and a tail long enough to wrap again, twice over`,
      );
      const wrapped = (encoded.match(new RegExp(`.{1,${columns}}`, "g")) as string[]).join(eol);
      expect(wrapped.split(eol).length).toBeGreaterThan(1);
      for (const redact of redactors) {
        const out = redact(`out:\n${wrapped}\ndone`);
        expect(out).toContain("<redacted-secret>");
        const joined = out.replace(/\r?\n/g, "");
        for (const piece of pieces) expect(joined).not.toContain(piece);
        expect(out.startsWith("out:\n")).toBe(true);
        expect(out.endsWith("\ndone")).toBe(true);
      }
      const body = z
        .strictObject({ stdout: z.string() })
        .parse(JSON.parse(redactors[1]?.(JSON.stringify({ stdout: wrapped })) as string));
      for (const piece of pieces) expect(body.stdout.replace(/\r?\n/g, "")).not.toContain(piece);
    }
  });

  it("stillMasksAMultiLineSecretWhoseWrappedLinesNeedMoreDecoding", () => {
    const body = Array.from({ length: 3 }, (_, i) => syntheticSecret(64, i + 7_000)).join("\n");
    const pem = `-----BEGIN SYNTHETIC KEY-----\n${body}\n-----END SYNTHETIC KEY-----`;
    const encoded = pem.replaceAll("SYNTHETIC", "%2553YNTHETIC");
    for (const redact of [createSecretRedactor([pem]), createSecretValueRedactor([pem])]) {
      expect(redact(pem)).toBe("<redacted-secret>");
      expect(redact(`key: ${encoded} end`)).toBe("key: <redacted-secret> end");
    }
  });

  it("leavesWrappedBase64AndOrdinaryLinesWithNoSecretAlone", () => {
    const wrapped = (b64("p".repeat(300)).match(/.{1,76}/g) as string[]).join("\n");
    const log = `step one ok\n${"path/segment_".repeat(8)}\nnext line\n${wrapped}\nend`;
    for (const redact of redactors) expect(redact(log)).toBe(log);
  });

  it.each([0, 1, 2])("drawsTheLineAtSevenBytesAtByteOffset%i", (offset) => {
    // `public` (6 bytes) is too short at every alignment; `publics` is not.
    const lead = "u:p".slice(0, offset);
    const six = `x ${b64(`${lead}public|rest-of-the-payload`)} y`;
    for (const redact of [createSecretRedactor(["public"]), createSecretValueRedactor(["public"])])
      expect(redact(six)).toBe(six);
    const seven = `x ${b64(`${lead}publics|rest-of-the-payload`)} y`;
    for (const redact of [
      createSecretRedactor(["publics"]),
      createSecretValueRedactor(["publics"]),
    ])
      expect(redact(seven)).toContain("<redacted-secret>");
  });

  it("masksABase64SpellingCutByACap", () => {
    for (const redact of redactors)
      expect(redact(`body ${b64(secret).slice(0, 20)}…[truncated to 20 bytes]`)).toBe(
        "body <redacted-secret>…[truncated to 20 bytes]",
      );
  });

  it("leavesBase64TextThatHoldsNoSecretAlone", () => {
    const texts = [
      b64("an ordinary payload: synthetic capability, nothing bound"),
      b64(secret.slice(0, 5) + secret.slice(-5)),
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
    ];
    for (const redact of redactors) for (const text of texts) expect(redact(text)).toBe(text);
  });

  it("doesNotMatchASecretTooShortToTellFromOrdinaryBase64", () => {
    // base64("pro") is `cHJv`, which also opens base64("product").
    const text = `tier ${b64("product")} ${b64("a-pro")}`;
    for (const redact of [createSecretRedactor(["pro"]), createSecretValueRedactor(["pro"])])
      expect(redact(text)).toBe(text);
  });

  it("staysFastForShortTextsWhenThousandsOfSecretsEachHaveBase64Spellings", () => {
    const learned = Array.from({ length: 5_000 }, (_, i) => syntheticSecret(40, i + 3_000));
    const redact = createSecretValueRedactor(learned);
    for (let i = 0; i < 300; i++) {
      const code = `attest.rest.step-${i}`;
      expect(redact(code)).toBe(code);
    }
    expect(redact(`x ${b64(`a${learned[4_321]}`)} y`)).toMatch(
      /^x .{0,4}<redacted-secret>.{0,4} y$/,
    );
  }, 5_000);
});

describe("a compound credential name masks its value, whatever Attest knows", () => {
  const value = "Synth3ticValue99";

  it.each([
    [`DB_PASSWORD=${value}`, "DB_PASSWORD=<redacted>"],
    [`export GITHUB_TOKEN=${value}`, "export GITHUB_TOKEN=<redacted>"],
    [`AWS_SECRET_ACCESS_KEY=${value}`, "AWS_SECRET_ACCESS_KEY=<redacted>"],
    [`private_token=${value}`, "private_token=<redacted>"],
    [`auth_token: ${value}`, "auth_token=<redacted>"],
    [`secret_key=${value}`, "secret_key=<redacted>"],
    [`X-Api-Key: ${value}`, "X-Api-Key=<redacted>"],
    [`api-key: ${value}`, "api-key=<redacted>"],
    [`passwd=${value}`, "passwd=<redacted>"],
    [`pwd=${value}`, "pwd=<redacted>"],
    [`myDbPassword: ${value}`, "myDbPassword=<redacted>"],
    [`client_credentials=${value}`, "client_credentials=<redacted>"],
    [`--db-password=${value} --port 5432`, "--db-password=<redacted> --port 5432"],
    [`password := "${value}"`, "password=<redacted>"],
  ])("masksTheValueOfABarePair: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
  });

  it("masksAQuotedValueWholeAndLeavesAQuotedPhrase", () => {
    expect(redactText(`DB_PASSWORD="${value}" next`)).toBe("DB_PASSWORD=<redacted> next");
    expect(redactText(`DB_PASSWORD='${value}' next`)).toBe("DB_PASSWORD=<redacted> next");
    // A phrase is judged whole, not by its first word: no credential has spaces.
    for (const phrase of [
      `DB_PASSWORD="${value} with space" next`,
      `password: 'must hold 1 digit and 8 characters'`,
    ]) {
      expect(redactText(phrase)).toBe(phrase);
    }
  });

  it("masksTextJoinedToAQuotedValuesClosingQuote", () => {
    expect(redactText('DB_PASSWORD="token="HiddenCRED987654 next')).toBe(
      "DB_PASSWORD=<redacted> next",
    );
    expect(redactText(`x_token = "${value}"; y = 2`)).toBe("x_token=<redacted>; y = 2");
    expect(redactText(`DB_PASSWORD=""'${value}' next`)).toBe("DB_PASSWORD=<redacted> next");
    expect(redactText(`DB_PASSWORD="".${value} next`)).toBe("DB_PASSWORD=<redacted> next");
    expect(redactText(`{'db_password': 'it\\'s${value}'}`)).toBe("{'db_password':'<redacted>'}");
  });

  it("stopsAnUnquotedValueAtTheQuoteThatClosesItsJsonString", () => {
    expect(redactText(`{"cmd":"run DB_PASSWORD=${value}","next":"kept"}`)).toBe(
      '{"cmd":"run DB_PASSWORD=<redacted>","next":"kept"}',
    );
    expect(redactText(`{"cmd":"run DB_PASSWORD='${value}'","exitCode":7}`)).toBe(
      '{"cmd":"run DB_PASSWORD=<redacted>","exitCode":7}',
    );
  });

  it("masksAValueWhoseQuotesAreEscapedInsideAJsonString", () => {
    const outer = z.strictObject({ cmd: z.string(), exitCode: z.number() });
    const command = outer.parse(
      JSON.parse(redactText(JSON.stringify({ cmd: `run DB_PASSWORD="${value}"`, exitCode: 7 }))),
    );
    expect(command).toEqual({ cmd: "run DB_PASSWORD=<redacted>", exitCode: 7 });
    const nested = outer.parse(
      JSON.parse(
        redactText(JSON.stringify({ cmd: JSON.stringify({ db_password: value }), exitCode: 7 })),
      ),
    );
    expect(z.strictObject({ db_password: z.string() }).parse(JSON.parse(nested.cmd))).toEqual({
      db_password: "<redacted>",
    });
  });

  it("masksACredentialThatFollowsAMarker", () => {
    expect(redactText('DB_PASSWORD="<redacted>still-secret-123"')).toBe("DB_PASSWORD=<redacted>");
  });

  it("masksStringValuesOfQuotedNamesAndKeepsTheJsonValid", () => {
    const body = {
      db_password: value,
      authToken: value,
      privateKey: value,
      "api-key": value,
      n: 1,
    };
    const parsed = z
      .object({
        db_password: z.string(),
        authToken: z.string(),
        privateKey: z.string(),
        "api-key": z.string(),
        n: z.number(),
      })
      .strict()
      .parse(JSON.parse(redactText(JSON.stringify(body))));
    expect(parsed).toEqual({
      db_password: "<redacted>",
      authToken: "<redacted>",
      privateKey: "<redacted>",
      "api-key": "<redacted>",
      n: 1,
    });
    expect(redactText(`{'db_password': '${value}'}`)).toBe("{'db_password':'<redacted>'}");
  });

  it.each([
    "TOKEN_COUNT=42000",
    "MONKEY=banana12345",
    "MONKey=banana12345",
    "HTMLTokenizer=bpe-v2-2026",
    "monkey: see1234567",
    "hotkey=ctrl+shift+p9",
    "password_hint=first pet",
    "tokenizer=bpe-v2-2026",
    "max_tokens=4096",
    "secrets: inherit",
    "key: ArrowDown",
    '"key":"ArrowDown12"',
    "primary_key=42",
    "sort_key=created_at",
    "cache-key: user-profile",
    '"sortKey":"createdAt"',
    "REQUIRE_PASSWORD=true",
    '"hasToken": "false"',
    '"retryToken": 3',
    '"authToken": null',
    'DB_PASSWORD=""',
    "PWD=/home/runner/work/project",
    "pwd: C:\\Users\\runner",
    '"credentials":"include"',
    "credentials: same-origin",
  ])("leavesANonCredentialPairAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });

  it("keepsTheKnownSecretMarkerBesideALiteral", () => {
    const redact = createSecretRedactor(["lit-0001-synthetic"]);
    expect(redact(`DB_PASSWORD="${value}" lit-0001-synthetic`)).toBe(
      'DB_PASSWORD="<redacted-secret>" <redacted-secret>',
    );
    expect(redact(`{"db_password":"${value}","x":"lit-0001-synthetic"}`)).toBe(
      '{"db_password":"<redacted-secret>","x":"<redacted-secret>"}',
    );
  });

  // Each of these is one long run of name characters: tried from every letter
  // it costs its length squared.
  it("readsALongRunOfNameCharactersOnce", () => {
    for (const hostile of [
      "a_".repeat(64_000),
      "aB".repeat(64_000),
      "-".repeat(128_000),
      '"a_key":'.repeat(16_000),
    ]) {
      expect(redactText(hostile)).toBe(hostile);
      expect(redactText(`${hostile} DB_PASSWORD=${value}`)).not.toContain(value);
    }
  }, 2_000);
});

describe("an Authorization header loses every credential part, not only the first", () => {
  it("masksADigestHeaderThroughItsLastParameter", () => {
    const out = redactText(
      'Proxy-Authorization: Digest username="u", realm="r", nonce="n1", response="Synth3ticValue99", opaque="o" sent',
    );
    expect(out).toBe("Proxy-Authorization: <redacted-auth> sent");
  });

  it("masksPastAnEscapedQuoteAndSpacesAroundTheEquals", () => {
    expect(
      redactText(
        'Authorization: Digest username="a\\"b", realm = "r", response="Synth3ticValue99" sent',
      ),
    ).toBe("Authorization: <redacted-auth> sent");
  });

  it("masksPastAnExtendedUsernameParameter", () => {
    expect(
      redactText(
        "Authorization: Digest username*=UTF-8''J%C3%A4s%C3%B8n, response=\"0123456789abcdef0123456789abcdef\" sent",
      ),
    ).toBe("Authorization: <redacted-auth> sent");
  });

  it("masksAQuotedTokenAfterTheScheme", () => {
    expect(redactText('Authorization: Basic "Zm9vOmJhcg==" sent')).toBe(
      "Authorization: <redacted-auth> sent",
    );
  });

  it("masksASigV4HeaderThroughItsSignature", () => {
    const out = redactText(
      "authorization: AWS4-HMAC-SHA256 Credential=AKIDSYNTH/20261116/us-west-2/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=Synth3ticValue99 sent",
    );
    expect(out).toBe("authorization: <redacted-auth> sent");
  });

  it("stopsAtProseAfterTheHeader", () => {
    expect(redactText("Authorization: Basic Zm9vOmJhcg==, then retried")).toBe(
      "Authorization: <redacted-auth>, then retried",
    );
  });

  it("staysLinearOnARunOfParameters", () => {
    const hostile = `authorization: Digest ${"a=, ".repeat(64_000)}`;
    expect(redactText(hostile)).not.toContain("a=");
  }, 2_000);
});

describe("a secret registered with a trailing newline", () => {
  // A value read from a file or a command's output ends in a newline; the
  // program handed it prints it without one.
  it("isMaskedWherePrintedTrimmed", () => {
    for (const make of [createSecretRedactor, createSecretValueRedactor]) {
      const redact = make(["synthetic-trim-secret-01\n", "  synthetic-padded-secret-02\r\n"]);
      expect(redact("got synthetic-trim-secret-01 back")).toBe("got <redacted-secret> back");
      expect(redact("got synthetic-padded-secret-02.")).toBe("got <redacted-secret>.");
    }
  });
});

// Synthetic tokens are assembled here so no line of this file holds a string
// a secret scanner would report.
const glue = (...parts: string[]) => parts.join("");
const FILL = "Synth3ticFill0123456789abcdefghijkl";

describe("ordinary text under a credential-like name stays readable", () => {
  it.each([
    "nextPageToken=CgwI9v2jBhDAzL7hAhAB1234",
    '{"nextPageToken":"CiAKGjBpNDd2Nmp2Zml2cXRwYjBpOXA"}',
    "page_token=abc123def456ghi789",
    "continuation_token: 1!MDAwMDAx!abcdefgh12345678",
    "cursor_token=eyJvZmZzZXQiOjEwMH0x",
    '{"new_password":"must be at least 8 characters"}',
    "confirm_password: does not match",
    "has_token=yes",
    "use_secret=yes",
    "mfa_token: sent",
    "Idempotency-Key: 6f1c2a9e-3b7d-4c15-9e0a-2d8f4b6c1a37",
    '{"idempotency_key":"6f1c2a9e-3b7d-4c15-9e0a-2d8f4b6c1a37"}',
    "cache-key: user-profile-v2-1234567890",
    '{"objectKey":"uploads/2026/11/report-12345.pdf"}',
    '{"media_s3_key":"orgs/abc/item_123/media.opus"}',
    '{"storage_key":"orgs/abc/item_123/chunks/000042.opus"}',
    '{"supplied_caption_key":"orgs/abc/item_123/captions-2026-11-17.json"}',
    "routing_key=orders.created.v2",
    'data-key="item-12345"',
    "csrf_token=4f9d2c7a81b3e6f05a1c",
    "STRIPE_KEY=test_51Synth3ticValue",
    "signing_key=synthetic-signing-key-value",
    "public_key=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISynth3ticPublicKeyMaterial0000",
    `stripe_publishable_key=${glue("pk", "_test_", FILL)}`,
    `client key ${glue("pk", "_live_", FILL)} loaded`,
    "GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json",
    "DB_PWD=/run/secrets/db1",
    "password=./secrets/db1.txt",
    "token=~/.config/app/token1",
    "secret=C:\\keys\\app1.txt",
    "DB_PASSWORD=https://vault.example.test/v1/db1",
    "imagePullSecret: regcred",
    "pwd=build",
    "authorization: role=admin, scope=read",
    "authorization: denied for user 12345678",
    "authorization: role=admin; scope=read",
    '{"authorization":["required", "for this route"]}',
    '{"token":["a","b"]}',
    '{"authorization":"required for this route"}',
    "npm_config_registry=https://registry.example.test/",
    "class sk-button-primary applied",
    "task-0123456789abcdefghijklmnop done",
    "AKIA is the prefix of an access key id",
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });

  it.each([
    "yes",
    "no",
    "true",
    "false",
    "on",
    "off",
    "enabled",
    "disabled",
    "sent",
    "none",
    "null",
  ])("leavesAFlagWordUnderEveryCredentialName: %s", (word) => {
    for (const name of ["password", "API_TOKEN", "client_secret", "X-Api-Key"]) {
      expect(redactText(`${name}=${word}`)).toBe(`${name}=${word}`);
      expect(redactText(`{"${name}":"${word}"}`)).toBe(`{"${name}":"${word}"}`);
    }
  });
});

describe("a bare credential name masks any value that is not prose, a flag or a place", () => {
  // Each value holds a digit: a short run of lower-case letters alone is a
  // status word (`token=expired`), which the last describe of this file covers.
  it.each([
    ["password=hunter2", "hunter2", "password=<redacted>"],
    ['{"password":"letme1n"}', "letme1n", '{"password":"<redacted>"}'],
    ["secret: ab1", "ab1", "secret=<redacted>"],
    ["token=abcdef7", "abcdef7", "token=<redacted>"],
    ["client_secret=sh0rt", "sh0rt", "client_secret=<redacted>"],
    ["PASSWD=ab1", "ab1", "PASSWD=<redacted>"],
    ["Client-Secret: xy9", "xy9", "Client-Secret=<redacted>"],
    ["API-KEY=k1", "k1", "API-KEY=<redacted>"],
    ['{"apikey":"z9"}', "z9", '{"apikey":"<redacted>"}'],
    ['{"refreshToken":"ab1"}', "ab1", '{"refreshToken":"<redacted>"}'],
    ["auth_token=ab1", "ab1", "auth_token=<redacted>"],
    ["private_key: ab1", "ab1", "private_key=<redacted>"],
    ["secret_key=ab1", "ab1", "secret_key=<redacted>"],
    ["access_token=ab1", "ab1", "access_token=<redacted>"],
    [
      "login --password=hunter2 --user violet",
      "hunter2",
      "login --password=<redacted> --user violet",
    ],
    // The next field of a log line is not prose.
    ["password=hunter2 user=violet", "hunter2", "password=<redacted> user=violet"],
    ["Password: hunter2 Username: violet", "hunter2", "Password=<redacted> Username: violet"],
    ["token=abcdef7 && run", "abcdef7", "token=<redacted> && run"],
    ["password=hunter2 user = violet", "hunter2", "password=<redacted> user = violet"],
    ["clientsecret=sh0rt", "sh0rt", "clientsecret=<redacted>"],
    ['{"accesstoken":"ab1"}', "ab1", '{"accesstoken":"<redacted>"}'],
    ["privatekey: ab1", "ab1", "privatekey=<redacted>"],
    ["PaSsWoRd=hunter2", "hunter2", "PaSsWoRd=<redacted>"],
    ['{"Api_Key":"z9"}', "z9", '{"Api_Key":"<redacted>"}'],
  ])("masksAnyValueUnderABareName: %s", (text, value, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text.replace(value, "<redacted-secret>")}\n<redacted-secret>`,
    );
  });

  it("leavesANestedNameToTheRuleThatReadsItsQuotedValue", () => {
    // `cookie=` is a name, not the value: masking it would take what the
    // cookie rule needs to find the session after it.
    expect(redactText('secret=cookie="sid=opaqueSession42"')).toBe("secret=cookie=<redacted>");
    expect(redactText('secret=cookie= "sid=opaqueSession42"')).toBe("secret=cookie=<redacted>");
    // Only a name the cookie rule reads: short base64 padding is a value.
    expect(redactText('password=YWI= "login"')).toBe('password=<redacted> "login"');
    expect(redactText('password=hunter2"tail"')).toBe('password=<redacted>"tail"');
  });

  it.each([
    "password: must be at least 8 characters",
    '{"password":"must be at least 8 characters"}',
    "token: expired yesterday",
    "token=yes",
    "Password: Required",
    '{"secret":"optional"}',
    '{"password": null}',
    "password=",
    '{"password":""}',
    "password:\nusername",
    '{"secret":"<redacted-secret>"}',
    // A compound name keeps the generated-value test, and `pwd` is a directory.
    "new_password=hunter2",
    "DB_PASSWORD=letmein",
    "has_token=abcdefg",
    "pwd=hunter2",
    '{"session_token":"abc"}',
    // A run-together name that only ends like a bare one.
    "myclientsecret=short",
    "nopassword=hunter2",
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });
});

describe("an unmistakable credential shape is masked, whatever Attest knows", () => {
  it.each([
    [
      "Authorization: Bearer 12|Synth3ticLaravelValue99 sent",
      "Authorization: <redacted-auth> sent",
    ],
    ["Authorization: Key keyid01:Synth3ticValue99", "Authorization: <redacted-auth>"],
    [
      `Authorization: AWS ${glue("AKIA", "SYNTHETICKEY0001")}:Synth3ticSignature0=`,
      "Authorization: <redacted-auth>",
    ],
    ["Authorization: SharedKey acct01:U3ludGgzdGljVmFsdWU5OQ==", "Authorization: <redacted-auth>"],
    ["Authorization: Token Synth3ticValue99", "Authorization: <redacted-auth>"],
    [
      'Authorization: OAuth oauth_signature_method="PLAINTEXT", oauth_signature="Synth3tic99%26Value99"',
      "Authorization: <redacted-auth>",
    ],
    [
      '[Authorization: Digest username="u", response="0123456789abcdef0123456789abcdef"] sent',
      "[Authorization: <redacted-auth>] sent",
    ],
    ["Authorization: Custom_scheme-v2 12|Synth3ticValue99", "Authorization: <redacted-auth>"],
    ["authorization=Synth3ticValue99", "authorization=<redacted-auth>"],
    ["Proxy-Authorization: Basic U3ludGgzdGljOlZhbHVlOTk=", "Proxy-Authorization: <redacted-auth>"],
    [
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIDSYNTH/20261117/us-west-2/s3/aws4_request SignedHeaders=host;x-amz-date Signature=Synth3ticValue99",
      "Authorization: <redacted-auth>",
    ],
    [
      '{"Authorization":"Key keyid01:Synth3ticValue99","n":1}',
      '{"Authorization":"<redacted-auth>","n":1}',
    ],
    ['{"authorization":["Bearer 12|Synth3ticValue99"]}', '{"authorization":"<redacted-auth>"}'],
    ['{"authorization":"Synth3ticValue99"}', '{"authorization":"<redacted-auth>"}'],
    ['{"authorization":" Basic U3ludGgzdGljOlZhbHVlOTk="}', '{"authorization":"<redacted-auth>"}'],
    [
      '{"authorization":["Basic U3ludGgzdGljOk9uZTE=","Basic U3ludGgzdGljOlR3bzI="],"n":1}',
      '{"authorization":"<redacted-auth>","n":1}',
    ],
    ['{"Proxy-Authorization":["Synth3ticValue99"]}', '{"Proxy-Authorization":"<redacted-auth>"}'],
    ["Authorization: ApiKey U3ludGgzdGljVmFsdWU5OQ== sent", "Authorization: <redacted-auth> sent"],
    [
      "authorization: syn_api_abc123def456, status=401",
      "authorization: <redacted-auth>, status=401",
    ],
    ["X-Upstream: bearer 12|Synth3ticValue99 ok", "X-Upstream: <redacted-auth> ok"],
  ])("masksTheWholeAuthorizationCredential: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(redactText(masked)).toBe(masked);
  });

  it("leavesTheFieldAfterAPaddedBasicCredentialToItsOwnRule", () => {
    // The `=` padding ahead of `","` is not a Digest parameter.
    expect(
      redactText(
        '{"authorization":"Basic U3ludGgzdGljOlZhbHVlOTk=","password":"Synth3ticValue99"}',
      ),
    ).toBe('{"authorization":"<redacted-auth>","password":"<redacted>"}');
  });

  it("masksAJsonDigestHeaderWholeThroughQuotesEscapedTwice", () => {
    const header = 'Digest username="a\\"b", realm="r", response="Synth3ticValue99"';
    const parsed = z
      .strictObject({ authorization: z.string(), n: z.number() })
      .parse(JSON.parse(redactText(JSON.stringify({ authorization: header, n: 1 }))));
    expect(parsed).toEqual({ authorization: "<redacted-auth>", n: 1 });
    const beside = createSecretRedactor(["known-literal-0001"])(
      `${JSON.stringify({ authorization: header })} known-literal-0001`,
    );
    expect(beside).toBe('{"authorization":"<redacted-secret>"} <redacted-secret>');
  });

  it("readsAnUnterminatedJsonAuthorizationStringOnce", () => {
    const hostile = `"authorization":"Basic ${" ".repeat(256_000)}x\n`;
    expect(redactText(hostile)).toBe('"authorization":"<redacted-auth>\n');
  }, 2_000);

  it("readsALongUnlistedSchemeOnce", () => {
    const hostile = `authorization: ${"a".repeat(256_000)} abcd12345678`;
    expect(redactText(hostile)).toBe("authorization: <redacted-auth>");
  }, 2_000);

  it("masksAnAuthorizationCredentialWholeBesideALiteral", () => {
    const redact = createSecretRedactor(["unrelated-literal-0001"]);
    expect(redact('{"Authorization":"Key keyid01:Synth3ticValue99"} unrelated-literal-0001')).toBe(
      '{"Authorization":"<redacted-secret>"} <redacted-secret>',
    );
  });

  it.each([
    glue("gh", "p_", FILL),
    glue("gh", "o_", FILL),
    glue("gh", "u_", FILL),
    glue("gh", "s_", FILL),
    glue("gh", "r_", FILL),
    glue("github", "_pat_", FILL, "_", FILL),
    glue("gl", "pat-", FILL),
    glue("xo", "xb-", "0123456789-0123456789-", FILL),
    glue("xo", "xp-", "0123456789-", FILL),
    glue("s", "k-", FILL),
    glue("s", "k-proj-", FILL),
    glue("s", "k-ant-", "api03-", FILL),
    glue("np", "m_", FILL),
    glue("AK", "IA", "SYNTHETIC0000001"),
    glue("AS", "IA", "SYNTHETIC0000001"),
    glue("s", "k_live_", FILL),
    glue("r", "k_live_", FILL),
  ])("masksAnIssuerPrefixedTokenAnywhere: %#", (token) => {
    expect(redactText(`created ${token}, stored`)).toBe("created <redacted>, stored");
    expect(redactText(`{"value":"${token}"}`)).toBe('{"value":"<redacted>"}');
    expect(redactText(`SOME_SETTING=${token}`)).toBe("SOME_SETTING=<redacted>");
    expect(
      createSecretRedactor(["unrelated-literal-0001"])(`x ${token} unrelated-literal-0001`),
    ).toBe("x <redacted-secret> <redacted-secret>");
  });

  it("masksAValueWholeWhenItOnlyStartsWithAnIssuerPrefix", () => {
    const value = `${glue("gh", "p_", FILL)}.TailSynth3tic99`;
    expect(redactText(`password=${value}`)).toBe("password=<redacted>");
    expect(
      z
        .strictObject({ client_secret: z.string() })
        .parse(JSON.parse(redactText(JSON.stringify({ client_secret: value })))),
    ).toEqual({ client_secret: "<redacted>" });
    expect(
      createSecretRedactor(["known-literal-0001"])(`password=${value} known-literal-0001`),
    ).toBe("password=<redacted-secret> <redacted-secret>");
  });

  it("masksAPemPrivateKeyBlockAndOneCutBeforeItsEnd", () => {
    const begin = glue("-----BEGIN RSA ", "PRIVATE KEY-----");
    const end = glue("-----END RSA ", "PRIVATE KEY-----");
    const body = "U3ludGgzdGljS2V5TWF0ZXJpYWwwMDAwMDAwMDAwMDAwMDAw\nU3ludGgzdGljTW9yZQ==";
    expect(redactText(`key:\n${begin}\n${body}\n${end}\nnext line`)).toBe(
      "key:\n<redacted>\nnext line",
    );
    expect(redactText(`${glue("-----BEGIN ", "PRIVATE KEY-----")}\\n${body}`)).toBe("<redacted>");
    const cert = `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
    expect(redactText(cert)).toBe(cert);
    const pub = `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
    expect(redactText(pub)).toBe(pub);
  });

  const long = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
  it.each([
    [`token=${long}`, "token=<redacted>"],
    [`client_secret=${long}`, "client_secret=<redacted>"],
    [`access_token=${long}`, "access_token=<redacted>"],
    [`refresh_token: ${long}`, "refresh_token=<redacted>"],
    [`api_key=${long}`, "api_key=<redacted>"],
    [`AWS_SECRET_ACCESS_KEY=${long}`, "AWS_SECRET_ACCESS_KEY=<redacted>"],
    [`privateKey: ${long}`, "privateKey=<redacted>"],
    ["password=hunter2pass", "password=<redacted>"],
    [`{"APIKey":"${long}"}`, '{"APIKey":"<redacted>"}'],
    [`{"IDToken":"${long}"}`, '{"IDToken":"<redacted>"}'],
    [
      `{Name:alice DBPassword:${long} APIToken:${long}}`,
      "{Name:alice DBPassword=<redacted> APIToken=<redacted>}",
    ],
    // A namespace word does not let off a name that ends in `password` or `secret`.
    [`REDIS_CACHE_PASSWORD=${long}`, "REDIS_CACHE_PASSWORD=<redacted>"],
    [`PUBLIC_API_SECRET=${long}`, "PUBLIC_API_SECRET=<redacted>"],
    // One base64 value in 64 starts with `/`.
    ["AWS_SECRET_ACCESS_KEY=/k3JSynth3tic+Value/99abcDEF=", "AWS_SECRET_ACCESS_KEY=<redacted>"],
    [`{"access_token":["${long}"],"n":1}`, '{"access_token":"<redacted>","n":1}'],
    [`{"refresh_token":["short", "${long}"]}`, '{"refresh_token":"<redacted>"}'],
    ["password=correct-horse-battery-staple", "password=<redacted>"],
  ])("masksACredentialLookingPair: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
  });

  it("masksCredentialLookingJsonFieldsAndKeepsTheRest", () => {
    const body = {
      token: long,
      client_secret: long,
      access_token: long,
      refresh_token: long,
      token_type: "bearer",
      expires_in: 3600,
      idempotency_key: "6f1c2a9e-3b7d-4c15-9e0a-2d8f4b6c1a37",
    };
    const parsed = z
      .strictObject({
        token: z.string(),
        client_secret: z.string(),
        access_token: z.string(),
        refresh_token: z.string(),
        token_type: z.string(),
        expires_in: z.number(),
        idempotency_key: z.string(),
      })
      .parse(JSON.parse(redactText(JSON.stringify(body))));
    expect(parsed).toEqual({
      ...body,
      token: "<redacted>",
      client_secret: "<redacted>",
      access_token: "<redacted>",
      refresh_token: "<redacted>",
    });
  });

  // Text a page under test controls: each is a long run of fragments that
  // start a rule and never finish it.
  it("staysLinearOnTextFullOfPrefixLikeFragments", () => {
    for (const fragment of [
      "sk-",
      "sk-ab ",
      "ghp_",
      "github_pat_ ",
      "xoxb-",
      " AKIA",
      "npm_a ",
      "-----BEGIN ",
      "-----BEGIN A A A A ",
      "-----END A PRIVATE ",
      "authorization: ",
      "authorization: a b ",
      "Authorization: Bearer ",
      "bearer ",
    ]) {
      const hostile = fragment.repeat(Math.ceil(256_000 / fragment.length));
      redactText(hostile);
      expect(redactText(`${hostile} password=${long}`)).not.toContain(long);
    }
    const open = `${glue("-----BEGIN ", "PRIVATE KEY-----")}\n${"QUJD\n".repeat(50_000)}`;
    expect(redactText(open)).toBe("<redacted>");
  }, 2_000);
});

describe("a JWT is masked by its real shape only", () => {
  const HEADER = "eyJhbGciOiJIUzI1NiJ9";
  const PAYLOAD = "eyJzdWIiOiJzeW50aGV0aWMifQ";
  it("masksATokenWhoseFirstSegmentOpensAsBase64Json", () => {
    expect(redactText(`got ${HEADER}.${PAYLOAD}.Synth3ticSignature0 back`)).toBe(
      "got <redacted-jwt> back",
    );
    expect(
      createSecretRedactor(["known-literal-0001"])(
        `${HEADER}.${PAYLOAD}.Synth3ticSignature0 known-literal-0001`,
      ),
    ).toBe("<redacted-secret> <redacted-secret>");
  });

  // RFC 7519 does not ask for a compact header: a signer may leave whitespace
  // in it, and the token then opens `eyAi` or `ewog`, not `eyJ`.
  it.each([
    '{ "alg": "HS256" }',
    '{\n  "alg": "HS256"\n}',
    '{\r\n\t"alg":"HS256"}',
    '{"alg":"HS256"}',
  ])("masksATokenWhoseHeaderIsJsonWithWhitespace: %j", (header) => {
    const first = Buffer.from(header).toString("base64url");
    const token = `${first}.${PAYLOAD}.Synth3ticSignature0`;
    expect(redactText(`got ${token} back`)).toBe("got <redacted-jwt> back");
    expect(createSecretRedactor(["known-literal-0001"])(`${token} known-literal-0001`)).toBe(
      "<redacted-secret> <redacted-secret>",
    );
  });

  it.each([
    // The first two letters of an encoded `{` open ordinary words too.
    "eyeball-service.deployment-config.production-values",
    "ewok-village-01.deployment-config.production-values",
    "eyAnotherName.deployment-config.production-values",
    "at org.springframework.security.authentication.ProviderManager.authenticate(ProviderManager.java:182)",
    "io.opentelemetry.instrumentation.spring-webmvc",
    "my-service-name.deployment-config.production-values.yaml",
    "at authentication.ProviderManager.authenticate(X.java:1)",
    "1234567890.1234567890.1234567890",
    "aaaaaaaaaa.bbbbbbbbbb.cccccccccc",
    // `eyJ` must open the first segment, not sit inside it.
    "configeyJhbGciOi.deployment-config.production-values",
  ])("leavesADottedNameAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });

  it("staysLinearOnALongDottedRun", () => {
    for (const fragment of ["aaaaaaaaaa.", "eyJaaaaaaa.", "eyJ", "eyAiaaaaaa.", "ewogICAgIC", "ey"])
      redactText(fragment.repeat(40_000));
  }, 2_000);
});

describe("an issuer prefix is read as a token only where it is one", () => {
  it.each([
    `class="${glue("s", "k-", "circle-fade-dot-wrapper-large")}"`,
    glue("s", "k-", "live-button-with-a-long-class-name"),
    glue("s", "k-", "button-primary-large-rounded-x"),
  ])("leavesAnSkClassNameAsWritten: %#", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });

  it.each([
    glue("s", "k-", "abcdefghijklmnopqrstuvwx9"),
    glue("s", "k-proj-", "a1B2c3D4e5F6g7H8i9J0k1L2"),
    // A generated key can come out with no digit; it still has capitals,
    // which a CSS class does not.
    glue("s", "k-", "wgEYKAVPocbUeY_BvQaHPdctNmnZXDHTbxWlkCHpzjM"),
    glue("xo", "xe-", "1-My0xLTEyMzQ1Njc4OTAtMTIzNDU2"),
    glue("xo", "xe.xo", "xp-1-", "Mi0yLTEyMzQ1Njc4OTAtMTIzNDU2Nzg5MA"),
    glue("xo", "xc-", "1234567890-abcdefghij"),
    glue("xo", "xd-", "AbCdEfGhIjKlMnOp"),
    // A session cookie is copied URL-encoded or raw: `%2F`, `%2B`, `%3D` or
    // `/`, `+`, `=`, before or after the tenth character.
    glue("xo", "xd-", "AbC%2FDefGhIjKlMnOpQrStUvWxYz"),
    glue("xo", "xd-", "AbCdEfGhIjKlMnOp%2BQrStUvWxYz%3D%3D"),
    glue("xo", "xd-", "AbC/DefGhIjKl+MnOpQrStUvWxYz=="),
    glue("xa", "pp-", "1-A0123456789-1234567890123-abcdef0123456789abcdef"),
  ])("masksTheToken: %#", (token) => {
    const out = redactText(`created ${token}, stored`);
    expect(out).not.toContain(token.slice(-12));
    expect(out).toContain("<redacted>");
    expect(
      createSecretRedactor(["unrelated-literal-0001"])(`x ${token} unrelated-literal-0001`),
    ).not.toContain(token.slice(-12));
  });

  it("staysLinearOnADigitFreeSkRun", () => {
    redactText(`sk-${"a-".repeat(128_000)}`);
    redactText("sk-a ".repeat(60_000));
  }, 2_000);
});

describe("a PGP private key block is masked like a PEM one", () => {
  const body = "lQOYBFSynth3ticKeyMaterial0000000000000000000000\nU3ludGgzdGljTW9yZQ==\n=AbCd";
  const begin = glue("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----");
  const end = glue("-----END PGP ", "PRIVATE KEY BLOCK-----");
  it("masksTheBlockAndOneCutBeforeItsEnd", () => {
    expect(redactText(`key:\n${begin}\n\n${body}\n${end}\nnext line`)).toBe(
      "key:\n<redacted>\nnext line",
    );
    expect(redactText(`${begin}\n\n${body}`)).toBe("<redacted>");
    expect(
      createSecretRedactor(["known-literal-0001"])(`${begin}\n${body}\n${end} known-literal-0001`),
    ).toBe("<redacted-secret> <redacted-secret>");
  });

  it("leavesAPublicKeyBlockAsWritten", () => {
    const pub = `-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n${body}\n-----END PGP PUBLIC KEY BLOCK-----`;
    expect(redactText(pub)).toBe(pub);
  });
});

describe("a name and its value are read on one line only", () => {
  it.each([
    "serviceAccountToken:\n  expirationSeconds: 3607\n  path: token",
    "token:\n  expirationSeconds: 3607",
    "accessToken:\n  expirationSeconds: 3600",
    "credentials:\n  accessKeyIdSecretRef: x",
    "password:\n  type: string\n  minLength: 8",
    // The documented limit: a value on the next line is masked only when known.
    "db_password:\n  Zx9Qw8Er7Ty6Ui5",
    "password:\r\n  Zx9Qw8Er7Ty6Ui5",
    "cookie:\n  secure: true\n  sameSite: lax",
    "sessionId:\n  length: 32",
  ])("leavesAsWritten: %j", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });

  it("stillMasksAKnownValueOnTheNextLine", () => {
    expect(createSecretRedactor(["Zx9Qw8Er7Ty6Ui5"])("db_password:\n  Zx9Qw8Er7Ty6Ui5")).toBe(
      "db_password:\n  <redacted-secret>",
    );
  });

  it("stillMasksTheSameLineValueAndStopsAtTheLineEnd", () => {
    expect(redactText("stringData:\n  password: hunter2\n  user: violet")).toBe(
      "stringData:\n  password=<redacted>\n  user: violet",
    );
    expect(redactText("Cookie: sid=opaqueSession42\nnext: 1")).toBe("Cookie: <redacted>\nnext: 1");
  });
});

describe("a credential passed on a command line is masked, whatever follows it", () => {
  it.each([
    ["mysql --password=hunter2 mydb", "hunter2", "mysql --password=<redacted> mydb"],
    [
      "docker login -u ci --password=opensesame registry.test",
      "opensesame",
      "docker login -u ci --password=<redacted> registry.test",
    ],
    [
      'mysql --password=hunter2 -e "select 1"',
      "hunter2",
      'mysql --password=<redacted> -e "select 1"',
    ],
    ["deploy --api-key=k1 now", "k1", "deploy --api-key=<redacted> now"],
    ["cli --token=abcdefg run tests", "abcdefg", "cli --token=<redacted> run tests"],
    ["cli -password=letmein run", "letmein", "cli -password=<redacted> run"],
    ["PASSWORD=opensesame npm test", "opensesame", "PASSWORD=<redacted> npm test"],
    ["  API_KEY=k1 node server.js", "k1", "  API_KEY=<redacted> node server.js"],
    ["ok\nTOKEN=abcdefg ./run.sh --fast", "abcdefg", "ok\nTOKEN=<redacted> ./run.sh --fast"],
  ])("masksTheValue: %s", (text, value, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text.replace(value, "<redacted-secret>")}\n<redacted-secret>`,
    );
  });

  it.each([
    "run --password=true --verbose",
    "run --token=none mydb",
    "run --password= mydb",
    "run --password=./secrets/db.txt mydb",
    "PASSWORD=false npm test",
    "password=hunter2 for the db",
    "mysql --db-password=hunter2 mydb",
    "DB_PASSWORD=hunter2 npm test",
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });
});

describe("a status word or a sentence under a bare credential name stays readable", () => {
  it.each([
    '{"token":"expired"}',
    "token=invalid",
    "access_token: missing",
    "access_token: expired",
    "refresh_token=rotated",
    '{"access_token":"invalid"}',
    '{"errors":{"password":"is required","token":"expired"}}',
    "token: token_not_valid",
    // 16 letters is the longest status word.
    "password: invalid_password",
    "No such token: 'tok_x'",
    '{"error":{"type":"invalid_request_error","message":"No such token: \'tok_visa_bad\'","param":"token"}}',
    "Invalid token: abc",
    "Unexpected token: punc (})",
    "error: unknown secret: foo-bar",
    "Bad token: expected 6 digits",
    "expected token: IDENT",
    // The documented cost: a weak all-lower-case password is not masked by shape.
    "secret=changeme",
    '{"password":"letmein"}',
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
    expect(createSecretRedactor(["known-literal-0001"])(`${text}\nknown-literal-0001`)).toBe(
      `${text}\n<redacted-secret>`,
    );
  });

  it.each([
    // Not a status word: a digit, an upper-case letter, a hyphen or 17+ letters.
    ["token=expired1", "token=<redacted>"],
    ["token=Expired", "token=<redacted>"],
    ['{"token":"abc-def"}', '{"token":"<redacted>"}'],
    ["password: abcdefghijklmnopq", "password=<redacted>"],
    ["Invalid token: 9f8e7d6c5b4a39281706", "Invalid token=<redacted>"],
    ["using password: Synth3ticValue99", "using password=<redacted>"],
    ["export TOKEN=abc1", "export TOKEN=<redacted>"],
    ["env password=hunter2", "env password=<redacted>"],
    ["user=violet password=hunter2", "user=violet password=<redacted>"],
    ["DEBUG token=abc1", "DEBUG token=<redacted>"],
    // `name=value` is an assignment whatever word stands before it: only a
    // `name: value` reads as a sentence.
    ['info password="TopSecret!"', "info password=<redacted>"],
    ["info password=hunter2", "info password=<redacted>"],
    ["login password=hunter2", "login password=<redacted>"],
    ["level=info token=abc1", "level=info token=<redacted>"],
    ['DEBUG password="TopSecret!"', "DEBUG password=<redacted>"],
    ["retrying with token:=abc1", "retrying with token=<redacted>"],
  ])("stillMasks: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
  });

  it("masksAKnownWeakPasswordWhateverItsShape", () => {
    expect(createSecretRedactor(["changeme"])("secret=changeme")).toBe("secret=<redacted-secret>");
  });

  it("readsALongLineOfWordsBeforeANameOnce", () => {
    const hostile = `${"word ".repeat(60_000)}token: abc`;
    expect(redactText(hostile)).toBe(hostile);
    redactText("a token: b ".repeat(30_000));
  }, 2_000);
});

describe("realistic framework output stays readable", () => {
  it.each([
    'Parameters: {"authenticity_token"=>"[FILTERED]", "user"=>{"login"=>"bob", "password"=>"[FILTERED]"}, "commit"=>"Log in"}',
    "ActiveRecord::RecordInvalid (Validation failed: Password is too short (minimum is 8 characters), Token has already been taken)",
    "django.core.exceptions.ImproperlyConfigured: The SECRET_KEY setting must not be empty.",
    '{"password": ["This password is too common."], "token": ["This field is required."]}',
    '{"detail":"Invalid token.","code":"token_not_valid"}',
    '{"error":"invalid_grant","error_description":"Token is expired or revoked"}',
    "UnauthorizedError: jwt expired",
    "An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation: The security token included in the request is invalid.",
    "        secretKeyRef:\n          name: app-secrets\n          key: database-password",
    "  tokenExpirationSeconds: 3607",
    "Step 4/9 : ARG NPM_TOKEN",
    "npm notice Access token expired or revoked. Please try logging in again.",
    "Error: Input required and not supplied: token",
    '{"id":"pi_3OqXyZ2eZvKYlo2C1a2b3c4d","object":"payment_intent","client_secret":null,"status":"requires_payment_method"}',
    "com.amazonaws.services.securitytoken.model.ExpiredTokenException",
  ])("leavesAsWritten: %j", (text) => {
    expect(redactText(text)).toBe(text);
  });
});
