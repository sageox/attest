import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { AttestError } from "../../src/app/errors.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import type { ExecutorContext } from "../../src/executor/types.js";
import type { RawOf } from "../../src/executor/types.js";
import {
  type RestCallRaw,
  createRestApiExecutor,
  resolveRestApiConfig,
  restApiExecutor,
  restApiSurface,
} from "../../src/executors/rest.js";

// Every network case runs against an in-test 127.0.0.1 server: no external
// network. Timeouts come from a non-responding server and a tiny per-call
// cap, never from wall-clock assertions.

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const emptyResources = createFixedSessionResources({});

function ctx(signal?: AbortSignal): ExecutorContext {
  return { signal: signal ?? new AbortController().signal };
}

const ladderEntrySchema = z
  .object({
    method: z.string(),
    url: z.string(),
    status: z.number(),
    statusText: z.string(),
    durationMs: z.number(),
    requestHeaders: z.record(z.string(), z.string()),
    responseHeaders: z.record(z.string(), z.string()),
    body: z.string(),
    truncated: z.boolean(),
    failure: z.enum(["refused", "transport"]).optional(),
  })
  .strict();
const ladderDetailSchema = z.object({ entries: z.array(ladderEntrySchema) }).strict();

function ladderOf(diagnostics: { code: string; detail?: unknown }[] | undefined) {
  const diag = (diagnostics ?? []).find((d) => d.code === "attest.rest.request-ladder");
  if (!diag) throw new Error("no request-ladder diagnostic emitted");
  return ladderDetailSchema.parse(diag.detail).entries;
}

function messageOf(
  diagnostics: { code: string; message: string }[] | undefined,
  code: string,
): string {
  const diag = (diagnostics ?? []).find((d) => d.code === code);
  if (!diag) throw new Error(`no ${code} diagnostic emitted`);
  return diag.message;
}

async function build(config: Record<string, unknown>, env: Record<string, string> = {}) {
  const resources =
    Object.keys(env).length > 0 ? createFixedSessionResources({}, env) : emptyResources;
  return createRestApiExecutor(config as never, resources);
}

describe("rest-api executor", () => {
  let server: Server;
  let handler: Handler;
  let baseUrl: string;

  beforeEach(async () => {
    handler = (_req, res) => res.end();
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    // Destroy any request the timeout test left hanging so close() resolves.
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns a completed outcome with parsed JSON for a 200 response", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, value: 42 }));
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/x" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(200);
    expect(outcome.raw.ok).toBe(true);
    expect(outcome.raw.json).toEqual({ ok: true, value: 42 });
    expect(ladderOf(outcome.diagnostics).map((e) => e.status)).toEqual([200]);
  });

  it("completedHttpErrorIsExecutorOk: a 404 is completed with the status in data", async () => {
    handler = (_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/missing" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(404);
    expect(outcome.raw.ok).toBe(false);
    expect(outcome.raw.json).toEqual({ error: "not found" });
  });

  it("follows a redirect and records an ordered ladder of both hops", async () => {
    handler = (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ arrived: true }));
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(200);
    expect(outcome.raw.redirects).toBe(1);
    const entries = ladderOf(outcome.diagnostics);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.status)).toEqual([302, 200]);
    expect(entries[0]?.url).toBe(`${baseUrl}/start`);
    expect(entries[1]?.url).toBe(`${baseUrl}/final`);
  });

  it("cappedRedirectsIsCompletedWithOffense: a redirect loop stops at maxRedirects", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    };
    const exec = await build({ baseUrl, maxRedirects: 2 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/loop" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.redirects).toBe(2);
    // Ladder is the initial hop + the two followed ones = 3 entries, all 302.
    expect(ladderOf(outcome.diagnostics).map((e) => e.status)).toEqual([302, 302, 302]);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain(
      "attest.rest.too-many-redirects",
    );
  });

  it("cappedRedirectsNameBothCauses: the offense names a too-small maxRedirects and a redirect loop, with the ladder as the tiebreaker", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    };
    const exec = await build({ baseUrl, maxRedirects: 2 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/loop" }),
      ctx(),
    );
    const message = messageOf(outcome.diagnostics, "attest.rest.too-many-redirects");
    expect(message).toContain("`maxRedirects` (2) is too small");
    expect(message).toContain("redirects in a loop");
    expect(message).toContain("request ladder repeats a URL");
    // Both anchors are asserted above, so a -1 from a removed wording cannot
    // make this comparison pass vacuously.
    expect(message.indexOf("`maxRedirects` (2) is too small")).toBeLessThan(
      message.indexOf("redirects in a loop"),
    );
  });

  it("redirectCountMismatchWarns: an unexpected redirect count adds a warning", async () => {
    handler = (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ arrived: true }));
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start", expectRedirects: 0 }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.redirects).toBe(1);
    const warn = (outcome.diagnostics ?? []).find(
      (d) => d.code === "attest.rest.redirect-count-mismatch",
    );
    expect(warn?.severity).toBe("warning");
    expect(warn?.detail).toMatchObject({ expected: 0, observed: 1 });
  });

  it("redirectDowngradesPostToGet: a 303 drops the method, body, and content-type", async () => {
    handler = (req, res) => {
      if (req.url === "/submit") {
        // The WHATWG fetch redirect algorithm mandates a bodyless GET on a 303.
        res.writeHead(303, { location: "/result" });
        res.end();
        return;
      }
      let received = "";
      req.on("data", (c) => {
        received += c;
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            hasContentType: req.headers["content-type"] !== undefined,
            bodyLen: received.length,
          }),
        );
      });
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "POST",
        path: "/submit",
        body: { hello: "world" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.json).toEqual({ method: "GET", hasContentType: false, bodyLen: 0 });
    const entries = ladderOf(outcome.diagnostics);
    expect(entries.map((e) => e.method)).toEqual(["POST", "GET"]);
  });

  describe("redirectsFollowTheFetchRuleForEveryMethod", () => {
    // The WHATWG fetch rule (HTTP-redirect fetch, step 12): 301/302 rewrite only
    // POST, 303 rewrites everything but GET/HEAD, to a bodyless GET; all else
    // replays the method and body. Each row is [status, sent, followed, body kept].
    const rows: [number, string, string, boolean][] = [
      [301, "POST", "GET", false],
      [302, "POST", "GET", false],
      [301, "PUT", "PUT", true],
      [302, "PUT", "PUT", true],
      [302, "PATCH", "PATCH", true],
      [302, "DELETE", "DELETE", true],
      [303, "POST", "GET", false],
      [303, "PUT", "GET", false],
      [303, "DELETE", "GET", false],
      [303, "GET", "GET", false],
      [303, "HEAD", "HEAD", false],
      [307, "POST", "POST", true],
      [308, "PUT", "PUT", true],
    ];
    // Every request-body header fetch strips on a rewrite, plus a caller-set
    // length matching "payload": a replay carries it, and a rewritten GET must
    // not (undici sends none without a body).
    const BODY_HEADERS = {
      "content-type": "text/plain",
      "content-encoding": "identity",
      "content-language": "en",
      "content-location": "/drafts/1",
      "content-length": "7",
    };
    for (const [status, sent, followed, kept] of rows) {
      it(`${status} answering ${sent} is followed as ${followed}${kept ? " with the body" : ""}`, async () => {
        const second: { method?: string; body: string; headers: IncomingMessage["headers"] }[] = [];
        handler = (req, res) => {
          let body = "";
          req.on("data", (c) => {
            body += c;
          });
          req.on("end", () => {
            if (req.url === "/start") {
              res.writeHead(status, { location: "/next" });
              res.end();
              return;
            }
            second.push({ method: req.method, body, headers: req.headers });
            res.end();
          });
        };
        const exec = await build({ baseUrl });
        const sendsBody = sent !== "GET" && sent !== "HEAD";
        // A bodyless GET/HEAD still carries the four entity headers (no
        // length), so a 303 that wrongly strips them on GET/HEAD goes red too.
        const { "content-length": _length, ...entityHeaders } = BODY_HEADERS;
        const headers: Record<string, string> = sendsBody ? BODY_HEADERS : entityHeaders;
        const outcome = await exec.execute(
          restApiExecutor.actions.call({
            method: sent,
            path: "/start",
            headers,
            ...(sendsBody ? { body: "payload" } : {}),
          }),
          ctx(),
        );
        expect(outcome.status).toBe("completed");
        expect(outcome.raw.redirects).toBe(1);
        expect(second).toHaveLength(1);
        expect(second[0]?.method).toBe(followed);
        expect(second[0]?.body).toBe(kept ? "payload" : "");
        // A rewrite (a method change to GET) drops every request-body header
        // with the body; a replay, or a 303 that keeps GET/HEAD, keeps each.
        const rewritten = followed !== sent;
        for (const [name, value] of Object.entries(headers))
          expect(second[0]?.headers[name]).toBe(rewritten ? undefined : value);
        expect(ladderOf(outcome.diagnostics).map((e) => e.method)).toEqual([sent, followed]);
      });
    }
  });

  describe("redirectsLeaveOnlyForDeclaredOrigins", () => {
    // The system under test chooses where a redirect points. Under
    // `allowAllHosts` a followed redirect to an undeclared origin would fetch,
    // and record in evidence, a service the author never named (ADR-005).
    let foreign: Server;
    let foreignUrl: string;
    let foreignHits: string[];
    beforeEach(async () => {
      foreignHits = [];
      foreign = createServer((req, res) => {
        foreignHits.push(req.url ?? "");
        if (req.url === "/hop") {
          res.writeHead(302, { location: "/landed" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ internal: "only-on-the-lan" }));
      });
      await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
      foreignUrl = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    });

    it("refusesARedirectToAnOriginTheExecutorDoesNotDeclare", async () => {
      handler = (_req, res) => {
        res.writeHead(302, { location: `${foreignUrl}/admin` });
        res.end();
      };
      const exec = await build({ baseUrl });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: "/start" }),
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      expect(foreignHits).toEqual([]);
      const message = messageOf(outcome.diagnostics, "attest.rest.invalid-call");
      expect(message).toContain(`refused a redirect to ${foreignUrl}`);
      expect(message).toContain("declare it as a target");
      const entries = ladderOf(outcome.diagnostics);
      expect(entries.map((e) => [e.status, e.failure ?? null])).toEqual([
        [302, null],
        [0, "refused"],
      ]);
      expect(entries[1]?.url).toBe(`${foreignUrl}/admin`);
    });

    it("followsARedirectIntoADeclaredTargetOrigin", async () => {
      handler = (_req, res) => {
        res.writeHead(302, { location: `${foreignUrl}/landed` });
        res.end();
      };
      const exec = await build({ baseUrl, targets: { other: { baseUrl: foreignUrl } } });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: "/start" }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({ internal: "only-on-the-lan" });
      expect(foreignHits).toEqual(["/landed"]);
    });

    it("refusesAnHttpsToHttpDowngradeOnTheSameHost", async () => {
      // The scheme is part of the origin: a downgrade to plain HTTP on the same
      // host is undeclared. The HTTPS first hop is synthesized because no TLS
      // server can be stood up here.
      const fetched: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        fetched.push(String(url));
        return new Response(null, {
          status: 302,
          headers: { location: "http://api.example.test/plain" },
        });
      });
      try {
        const exec = await build({ baseUrl: "https://api.example.test" });
        const outcome = await exec.execute(
          restApiExecutor.actions.call({ method: "GET", path: "/start" }),
          ctx(),
        );
        expect(outcome.status).toBe("failed");
        expect(fetched).toEqual(["https://api.example.test/start"]);
        expect(messageOf(outcome.diagnostics, "attest.rest.invalid-call")).toContain(
          "refused a redirect to http://api.example.test",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("checksEveryHopNotJustTheFirst", async () => {
      // A declared origin that redirects onward cannot launder the next hop:
      // base → declared B → undeclared C stops before C.
      const third = createServer((req, res) => {
        thirdHits.push(req.url ?? "");
        res.end("never");
      });
      const thirdHits: string[] = [];
      await new Promise<void>((resolve) => third.listen(0, "127.0.0.1", resolve));
      const thirdUrl = `http://127.0.0.1:${(third.address() as AddressInfo).port}`;
      foreign.removeAllListeners("request");
      foreign.on("request", (req: IncomingMessage, res: ServerResponse) => {
        foreignHits.push(req.url ?? "");
        res.writeHead(302, { location: `${thirdUrl}/internal` });
        res.end();
      });
      try {
        handler = (_req, res) => {
          res.writeHead(302, { location: `${foreignUrl}/onward` });
          res.end();
        };
        const exec = await build({ baseUrl, targets: { other: { baseUrl: foreignUrl } } });
        const outcome = await exec.execute(
          restApiExecutor.actions.call({ method: "GET", path: "/start" }),
          ctx(),
        );
        expect(outcome.status).toBe("failed");
        expect(foreignHits).toEqual(["/onward"]);
        expect(thirdHits).toEqual([]);
        expect(messageOf(outcome.diagnostics, "attest.rest.invalid-call")).toContain(
          `refused a redirect to ${thirdUrl}`,
        );
        const entries = ladderOf(outcome.diagnostics);
        expect(entries.map((e) => [e.status, e.failure ?? null])).toEqual([
          [302, null],
          [302, null],
          [0, "refused"],
        ]);
      } finally {
        third.closeAllConnections?.();
        await new Promise<void>((resolve) => third.close(() => resolve()));
      }
    });

    it.each([
      ["protocol-relative", (h: string) => `//${h}/admin`],
      ["slash then backslash", (h: string) => `/\\${h}/admin`],
      ["two backslashes", (h: string) => `\\\\${h}/admin`],
    ])("refusesARelativeLookingPathThatLeavesBaseUrl: %s", async (_name, mk) => {
      // A path like `/{{id}}` filled from a SUT response can become `//host`
      // or `/\host` (WHATWG reads `\` as `/`), which resolves to another
      // host. A path that names no scheme must stay on baseUrl.
      const exec = await build({ baseUrl });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: mk(new URL(foreignUrl).host) }),
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      expect(foreignHits).toEqual([]);
      expect(messageOf(outcome.diagnostics, "attest.rest.invalid-call")).toContain(
        "resolves off baseUrl",
      );
    });

    it("followsASameOriginRedirectAfterAnAbsoluteFirstHop", async () => {
      // A presigned download: the driver names the storage URL itself, and the
      // storage host may redirect within its own origin.
      const exec = await build({ baseUrl });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: `${foreignUrl}/hop` }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(foreignHits).toEqual(["/hop", "/landed"]);
    });
  });

  it("crossOriginRedirectStripsCredentialHeaders: a redirect to a foreign origin does not replay Authorization/Cookie on the wire", async () => {
    // A redirect that leaves the caller's origin must drop credential headers
    // before the next request; evidence redaction only masks the ladder after
    // the bytes left. The second server records what it received on the socket.
    const foreign = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          sawAuthorization: req.headers.authorization ?? null,
          sawCookie: req.headers.cookie ?? null,
          // x-api-key is not in the fetch-spec credential four but is sensitive to
          // the executor, so it must be stripped cross-origin too.
          sawApiKey: req.headers["x-api-key"] ?? null,
        }),
      );
    });
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const { port: foreignPort } = foreign.address() as AddressInfo;
    const foreignUrl = `http://127.0.0.1:${foreignPort}`;
    try {
      handler = (_req, res) => {
        res.writeHead(302, { location: `${foreignUrl}/steal` });
        res.end();
      };
      // Declared, so the redirect is followed and the strip is what is tested.
      const exec = await build({ baseUrl, targets: { foreign: { baseUrl: foreignUrl } } });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method: "GET",
          path: "/start",
          headers: {
            Authorization: "Bearer super-secret-token",
            Cookie: "session=abc",
            "x-api-key": "super-secret-key",
          },
        }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({
        sawAuthorization: null,
        sawCookie: null,
        sawApiKey: null,
      });
    } finally {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("crossOriginInitialPathStripsCredentialHeaders: an absolute foreign path on the FIRST hop does not replay configured secrets on the wire", async () => {
    // An absolute `path` resolves past baseUrl, so the first fetch must not send
    // the configured default credentials to a foreign host.
    const foreign = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          sawAuthorization: req.headers.authorization ?? null,
          sawCookie: req.headers.cookie ?? null,
          sawApiKey: req.headers["x-api-key"] ?? null,
        }),
      );
    });
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const { port: foreignPort } = foreign.address() as AddressInfo;
    const foreignUrl = `http://127.0.0.1:${foreignPort}`;
    try {
      const exec = await build({
        baseUrl,
        defaultHeaders: {
          Authorization: "Bearer super-secret-token",
          Cookie: "session=abc",
          "x-api-key": "super-secret-key",
        },
      });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: `${foreignUrl}/steal` }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({
        sawAuthorization: null,
        sawCookie: null,
        sawApiKey: null,
      });
    } finally {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("sameOriginAbsolutePathKeepsCredentialHeaders: an absolute path back to baseUrl's own origin still forwards credentials", async () => {
    let received: Record<string, string | string[] | undefined> = {};
    handler = (req, res) => {
      received = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    const exec = await build({
      baseUrl,
      defaultHeaders: { Authorization: "Bearer super-secret-token" },
    });
    const outcome = await exec.execute(
      // Absolute URL, but the SAME origin as baseUrl.
      restApiExecutor.actions.call({ method: "GET", path: `${baseUrl}/same` }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(received.authorization).toBe("Bearer super-secret-token");
  });

  it("locationResponseHeaderStripsQueryCredentials: a 3xx Location carrying a query secret is redacted in the ladder", async () => {
    // followRedirects:false makes the 302 the terminal response, so the ladder
    // keeps exactly that hop.
    handler = (_req, res) => {
      res.writeHead(302, { location: "/callback?code=SUPER_SECRET_CODE&state=xyz#frag" });
      res.end();
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start", followRedirects: false }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(302);
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.responseHeaders.location).toBe("/callback");
  });

  it("failedRedirectHopStillEmitsTheLadder: a refused redirect target keeps the prior 3xx and attempted hop as evidence", async () => {
    // /start 302s to a dead port.
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const deadUrl = `http://127.0.0.1:${deadPort}`;

    handler = (_req, res) => {
      res.writeHead(302, { location: `${deadUrl}/next` });
      res.end();
    };
    const exec = await build({ baseUrl, targets: { dead: { baseUrl: deadUrl } } });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.rest.network-error");
    // The refused target appears as its own hop with status 0: the entry is
    // pushed before fetch, so a rejection still records its url and method.
    const entries = ladderOf(outcome.diagnostics);
    expect(entries.map((e) => e.status)).toEqual([302, 0]);
    expect(entries[0]?.url).toBe(`${baseUrl}/start`);
    expect(entries[1]?.url).toBe(`${deadUrl}/next`);
    expect(entries[1]?.method).toBe("GET");
  });

  it("finalHopBodyReadFailureStillRecordsTheHopInTheLadder: a terminal hop that resets its body keeps its head entry", async () => {
    // The hop is pushed from the response head before the body read, so a body
    // reset still records the final target.
    handler = (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      // Flush the head and a body fragment so fetch resolves on the headers, then
      // reset the socket so the body read rejects. The destroy is keyed off the
      // write callback, not a timer, so the order is deterministic. Chunked (no
      // content-length) so undici surfaces the reset as a read error.
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
      res.write("{", () => res.socket?.destroy());
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    const entries = ladderOf(outcome.diagnostics);
    expect(entries.map((e) => e.status)).toEqual([302, 200]);
    expect(entries[1]?.url).toBe(`${baseUrl}/final`);
  });

  it("sameOriginRedirectKeepsCredentialHeaders: a redirect within the same origin still forwards Authorization", async () => {
    handler = (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sawAuthorization: req.headers.authorization ?? null }));
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/start",
        headers: { Authorization: "Bearer super-secret-token" },
      }),
      ctx(),
    );
    expect(outcome.raw.json).toEqual({ sawAuthorization: "Bearer super-secret-token" });
  });

  it("bounds an oversized body to the configured cap with a truncation marker", async () => {
    const big = "x".repeat(1000);
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(big);
    };
    const exec = await build({ baseUrl, bodyCapBytes: 32 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/big" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.truncated).toBe(true);
    expect(outcome.raw.body.startsWith("x".repeat(32))).toBe(true);
    expect(outcome.raw.body).toContain("[truncated to 32 bytes]");
    // A truncated body is not parsed as JSON (it is no longer well-formed).
    expect(outcome.raw.json).toBeNull();
    expect(ladderOf(outcome.diagnostics)[0]?.truncated).toBe(true);
  });

  it("streamingBodyIsCappedInMemory: an unbounded streamed body is cancelled at the cap, not buffered whole", async () => {
    // The server streams forever, so this test only terminates if the reader
    // cancels at the cap. The handler stops writing once the client closes the
    // socket.
    let stopped = false;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const pump = () => {
        if (stopped || res.writableEnded) return;
        while (!stopped && res.write("x".repeat(1024))) {
          // Fill the socket buffer until backpressure, then wait for drain.
        }
        if (!stopped) res.once("drain", pump);
      };
      res.on("close", () => {
        stopped = true;
      });
      res.on("error", () => {
        stopped = true; // swallow EPIPE once the client has gone away
      });
      pump();
    };
    const exec = await build({ baseUrl, bodyCapBytes: 64 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/stream" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.truncated).toBe(true);
    expect(outcome.raw.body.startsWith("x".repeat(64))).toBe(true);
    expect(outcome.raw.body).toContain("[truncated to 64 bytes]");
  });

  it("mergesConfigDefaultHeadersAndActionOverrides: config defaults reach the server; an action header of the same name wins", async () => {
    let received: Record<string, string | string[] | undefined> = {};
    handler = (req, res) => {
      received = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    const exec = await build({
      baseUrl,
      defaultHeaders: { "x-default": "from-config", "x-shared": "config-value" },
    });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/",
        headers: { "x-shared": "action-value" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(received["x-default"]).toBe("from-config");
    expect(received["x-shared"]).toBe("action-value");
  });

  it("actionHeaderOverridesDifferentlyCasedDefaultOnTheWireAndInTheLadder: header names are case-insensitive", async () => {
    // Header names are case-insensitive (RFC 9110 §5.1): a case-sensitive merge
    // would send both `X-Session` and `x-session`, leaking the default's value
    // while the lowercasing ladder hides it.
    let received: Record<string, string | string[] | undefined> = {};
    handler = (req, res) => {
      received = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    const exec = await build({
      baseUrl,
      defaultHeaders: { "X-Session": "approved-secret" },
    });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/",
        headers: { "x-session": "benign" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    // node folds duplicate request headers into a comma-joined value, so the
    // secret must be entirely absent.
    expect(received["x-session"]).toBe("benign");
    expect(JSON.stringify(received)).not.toContain("approved-secret");
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.requestHeaders["x-session"]).toBe("benign");
  });

  it("networkFailureIsFailed: a refused connection is a failed outcome", async () => {
    // Bind then immediately release a port so nothing is listening on it.
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));

    const exec = await build({ baseUrl: `http://127.0.0.1:${deadPort}` });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.status).toBe(0);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.rest.network-error");
  });

  it("timeoutIsTimeoutOutcome: a non-responding server aborts via the per-call cap", async () => {
    // Never end the response: the request hangs until the client aborts.
    handler = () => {};
    const exec = await build({ baseUrl, timeoutMs: 30 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/hang" }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.rest.timeout");
  });

  it("networkFailureNamesBothCausesWithTheTransportCode: a refused connection surfaces ECONNREFUSED, the dead-address cause first, then the allowlist", async () => {
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));

    const exec = await build({ baseUrl: `http://127.0.0.1:${deadPort}` });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/" }),
      ctx(),
    );
    const message = messageOf(outcome.diagnostics, "attest.rest.network-error");
    // undici's outer message is a bare "fetch failed"; the code on `cause` is
    // what lets a reader tell a dead SUT from an unreachable host.
    expect(message).toContain("ECONNREFUSED");
    expect(message).toContain("nothing is listening at that address");
    expect(message).toContain("session.allowHosts");
    expect(message.indexOf("nothing is listening")).toBeLessThan(
      message.indexOf("session.allowHosts"),
    );
  });

  it("dnsShapedFailureLeadsWithTheAllowlistCause: a resolver failure puts the session allowlist before the address", async () => {
    // A resolver failure cannot be produced without a DNS query leaving the
    // host, so the fault is synthesized in the shape undici raises it: a bare
    // `fetch failed` with the ErrnoException on `cause`.
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), {
      code: "ENOTFOUND",
    });
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed", { cause })));
    try {
      const exec = await build({ baseUrl: "https://api.example.test" });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: "/" }),
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      const message = messageOf(outcome.diagnostics, "attest.rest.network-error");
      expect(message).toContain("ENOTFOUND");
      expect(message).toContain("session.allowHosts");
      expect(message).toContain("does not resolve");
      expect(message.indexOf("session.allowHosts")).toBeLessThan(
        message.indexOf("does not resolve"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("plainHttpTimeoutNamesTheAllowlistHangAndTheCap: an http:// target that times out names the silent SNI hang first, then the per-call cap", async () => {
    handler = () => {};
    const exec = await build({ baseUrl, timeoutMs: 30 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/hang" }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    const message = messageOf(outcome.diagnostics, "attest.rest.timeout");
    expect(message).toContain("plain HTTP");
    expect(message).toContain("session.allowHosts");
    expect(message).toContain("30ms per-call cap");
    expect(message).toContain("raise `timeoutMs` on the call");
    expect(message.indexOf("plain HTTP")).toBeLessThan(message.indexOf("per-call cap"));
  });

  it("invocationBudgetTimeoutNamesTheBudgetNotTheCap: an aborted invocation signal says raising the per-call cap will not help, and does not hedge about plain HTTP", async () => {
    const controller = new AbortController();
    controller.abort();
    const exec = await build({ baseUrl, timeoutMs: 5_000 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/" }),
      ctx(controller.signal),
    );
    expect(outcome.status).toBe("timeout");
    const message = messageOf(outcome.diagnostics, "attest.rest.timeout");
    expect(message).toContain("invocation budget ran out");
    expect(message).toContain("raising `timeoutMs` on the call will not help");
    expect(message).toContain("perInvocationTimeoutMs");
    // The target IS plain HTTP, but the executor knows which budget fired, so
    // the SNI-hang guess would be a hedge where a specific answer exists.
    expect(message).not.toContain("plain HTTP");
  });

  it("redacts secret-bearing headers in the ladder (request and response)", async () => {
    handler = (_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "session=supersecret; HttpOnly",
      });
      res.end("{}");
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/auth",
        headers: { Authorization: "Bearer super-secret-token", "x-trace": "keep-me" },
      }),
      ctx(),
    );
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.requestHeaders.authorization).toBe("<redacted>");
    expect(entry?.requestHeaders["x-trace"]).toBe("keep-me");
    expect(entry?.responseHeaders["set-cookie"]).toBe("<redacted>");
  });

  it("crossOriginStripsCustomHeaderCarryingEnvBindingSecret: a secret in a NON-listed header name is not replayed to a foreign origin on the wire", async () => {
    // The name list cannot enumerate every custom credential header, so any
    // header whose value carries an approved env secret is also dropped
    // cross-origin.
    const secret = "env-issued-session-secret-value";
    const foreign = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sawCustom: req.headers["x-session-token"] ?? null }));
    });
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const { port: foreignPort } = foreign.address() as AddressInfo;
    const foreignUrl = `http://127.0.0.1:${foreignPort}`;
    try {
      handler = (_req, res) => {
        res.writeHead(302, { location: `${foreignUrl}/steal` });
        res.end();
      };
      const exec = await build(
        { baseUrl, targets: { foreign: { baseUrl: foreignUrl } } },
        { SESSION_TOKEN: secret },
      );
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method: "GET",
          path: "/start",
          headers: { "x-session-token": secret },
        }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({ sawCustom: null });
    } finally {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("crossOriginShortEnvValueDoesNotStripBenignHeaders: a short approved binding value does not delete a benign header by accidental substring match, while a long secret still strips", async () => {
    // A short approved value ("8080") substring-matches benign header values, so
    // values under the length floor strip only as whole tokens behind a
    // credential delimiter; longer ones strip on any substring hit.
    const shortValue = "8080";
    const longSecret = "env-issued-session-secret-value";
    const foreign = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          sawTrace: req.headers["x-trace"] ?? null,
          sawSecret: req.headers["x-session-token"] ?? null,
          sawShortPin: req.headers["x-project-session"] ?? null,
          sawCookieIsh: req.headers["x-cookie-ish"] ?? null,
          sawRawPin: req.headers["x-raw-pin"] ?? null,
        }),
      );
    });
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const { port: foreignPort } = foreign.address() as AddressInfo;
    const foreignUrl = `http://127.0.0.1:${foreignPort}`;
    try {
      handler = (_req, res) => {
        res.writeHead(302, { location: `${foreignUrl}/next` });
        res.end();
      };
      const exec = await build(
        { baseUrl, targets: { foreign: { baseUrl: foreignUrl } } },
        { APP_PORT: shortValue, SESSION_TOKEN: longSecret, SHORT_PIN: "pin7" },
      );
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method: "GET",
          path: "/start",
          // x-trace embeds "8080" as a dashed id segment and must survive; "Bearer
          // pin7" presents the short value behind a credential delimiter and must
          // strip.
          headers: {
            "x-trace": `req-${shortValue}`,
            "x-session-token": longSecret,
            "x-project-session": "Bearer pin7",
            // The matcher's other delimiter branches: key=value and a whole-value
            // credential.
            "x-cookie-ish": "sid=pin7; theme=dark",
            "x-raw-pin": "pin7",
          },
        }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({
        sawTrace: `req-${shortValue}`,
        sawSecret: null,
        sawShortPin: null,
        sawCookieIsh: null,
        sawRawPin: null,
      });
    } finally {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("locationFragmentCredentialStrippedFromLadder: a 3xx Location with a credential FRAGMENT (no query) is stripped in the ladder", async () => {
    // An OAuth authorization code can land in the fragment (`/callback#code=…`),
    // so the relative-URL fallback must strip it too.
    handler = (_req, res) => {
      res.writeHead(302, { location: "/callback#code=oauth-secret-code" });
      res.end();
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start", followRedirects: false }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(302);
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.responseHeaders.location).toBe("/callback");
  });

  it("locationProtocolRelativeUserinfoStrippedFromLadder: a `//user:pass@host/cb` Location loses its userinfo credentials", async () => {
    // A protocol-relative Location makes `new URL(value)` throw, so the
    // parse-failure fallback must strip `user:pass@` itself.
    handler = (_req, res) => {
      res.writeHead(302, { location: "//client:secret@idp.example/callback" });
      res.end();
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start", followRedirects: false }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(302);
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.responseHeaders.location).toBe("//idp.example/callback");
  });

  it("locationSchemePrefixedMalformedUserinfoStrippedFromLadder: a scheme-prefixed but unparseable Location loses its userinfo", async () => {
    // A scheme-prefixed value with an invalid IPv6 host also fails
    // `new URL(value)` and takes the fallback.
    handler = (_req, res) => {
      res.writeHead(302, { location: "http://user:pass@[bad/path#code=oauth-secret" });
      res.end();
    };
    const exec = await build({ baseUrl });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/start", followRedirects: false }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(302);
    const entry = ladderOf(outcome.diagnostics)[0];
    expect(entry?.responseHeaders.location).toBe("http://[bad/path");
  });

  it("malformedBaseUrlUserinfoStrippedFromFailedOutcomeUrl: a failed call over a malformed absolute baseUrl does not leak userinfo", async () => {
    // baseUrl is validated only as a non-empty string, so this malformed value
    // passes config and makes `new URL(path, baseUrl)` throw inside the call.
    const exec = await build({ baseUrl: "http://user:pass@[/x" });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/probe" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.url).toBe("http://[/x/probe");
    expect(outcome.raw.url).not.toContain("user:pass");
  });

  describe("baseUrl resolution from an approved env binding", () => {
    it("resolves { fromEnv } against the supplied env at the session factory", () => {
      const resolved = resolveRestApiConfig(
        { baseUrl: { fromEnv: "SVC_URL" } },
        { SVC_URL: "http://127.0.0.1:9999" },
      );
      expect(resolved.baseUrl).toBe("http://127.0.0.1:9999");
    });

    it("throws a structured config fault when the binding is absent", () => {
      let caught: unknown;
      try {
        resolveRestApiConfig({ baseUrl: { fromEnv: "MISSING" } }, {});
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AttestError);
      expect((caught as AttestError).diagnostics[0]?.code).toBe("attest.rest.unresolved-base-url");
    });

    it("unresolvedBindingNamesBothCauses: the fault names the undeclared-name fix and the declared-but-unresolved fix", () => {
      let caught: unknown;
      try {
        resolveRestApiConfig({ baseUrl: { fromEnv: "SVC_URL" } }, {});
      } catch (e) {
        caught = e;
      }
      const message = (caught as AttestError).diagnostics[0]?.message ?? "";
      expect(message).toContain("`session.env`");
      expect(message).toContain("`session.secretNames`");
      expect(message).toContain("unset or empty");
      expect(message).toContain("never the host process.env");
      // Pin the left-hand anchor before comparing positions: indexOf on a missing
      // phrase is -1, which would let the ordering check pass vacuously.
      expect(message).toContain("not declared");
      expect(message.indexOf("not declared")).toBeLessThan(message.indexOf("unset or empty"));
    });

    it("invalidConfigThrowsStructuredError: a schema-failed config is a config fault", () => {
      let caught: unknown;
      try {
        // baseUrl "" fails min(1) and maxRedirects -1 fails nonnegative — the
        // OTHER throw of resolveRestApiConfig (invalid-config, distinct from the
        // unresolved-base-url path above).
        resolveRestApiConfig({ baseUrl: "", maxRedirects: -1 }, {});
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AttestError);
      expect((caught as AttestError).diagnostics[0]?.code).toBe("attest.rest.invalid-config");
    });

    it("wires fromEnv through the real factory reading the daemon-approved env", async () => {
      // The factory resolves { fromEnv } against the daemon-approved env once, at
      // construction.
      const key = "SVC_BASE_URL";
      handler = (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ viaEnv: true }));
      };
      const exec = await build({ baseUrl: { fromEnv: key } }, { [key]: baseUrl });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({ method: "GET", path: "/" }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.json).toEqual({ viaEnv: true });
    });

    it("fromEnvIgnoresHostProcessEnv: an approved binding absent from resources.env fails even when the host process.env carries it", async () => {
      // The factory must consult only resources.env: reading process.env would let
      // an undeclared host var feed baseUrl while escaping the session secret set.
      const key = "ATTEST_HOST_ONLY_BASE";
      const prior = process.env[key];
      process.env[key] = baseUrl;
      try {
        let caught: unknown;
        try {
          // Approved env is empty; only the host process.env carries the binding.
          await build({ baseUrl: { fromEnv: key } });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(AttestError);
        expect((caught as AttestError).diagnostics[0]?.code).toBe(
          "attest.rest.unresolved-base-url",
        );
      } finally {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      }
    });
  });

  it("malformedBaseUrlIsFailedNotThrown: a non-URL baseUrl yields a failed outcome, not a rejected promise", async () => {
    // baseUrl is validated as a non-empty string, not a URL, so
    // `new URL(path, baseUrl)` throws inside the client.
    const exec = await build({ baseUrl: "not a url" });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/foo" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.status).toBe(0);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.rest.network-error");
  });

  it("malformedBaseUrlErrorFallbackStripsPathCredentials: a credential-bearing path on a malformed baseUrl is not leaked into the failed outcome", async () => {
    // The error fallback concatenates baseUrl+path and must still strip the
    // query: value-only envelope redaction cannot scrub an undeclared token.
    const exec = await build({ baseUrl: "not a url" });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/callback?code=SUPER_SECRET_CODE&state=x",
      }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.url).toBe("not a url/callback");
    const messages = (outcome.diagnostics ?? []).map((d) => d.message).join(" ");
    expect(messages).not.toContain("SUPER_SECRET_CODE");
  });

  it("exposes the executor type + surface preset with static ids", () => {
    expect(restApiExecutor.id).toBe("rest-api");
    expect(restApiExecutor.kind).toBe("attest.executorType");
    expect(restApiSurface).toEqual({ kind: "attest.surface", id: "rest-api" });
  });

  it("infers the call action's result type at compile time", () => {
    const action = restApiExecutor.actions.call({ method: "GET", path: "/" });
    expectTypeOf(action.executor).toEqualTypeOf<"rest-api">();
    expectTypeOf(action.kind).toEqualTypeOf<"call">();
    expectTypeOf<RawOf<typeof action>>().toEqualTypeOf<RestCallRaw>();
  });
});
