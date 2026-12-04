import { createHash, randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import type { ExecutorContext } from "../../src/executor/types.js";
import {
  type RestCallAction,
  createRestApiExecutor,
  restApiExecutor,
} from "../../src/executors/rest.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const ctx = (): ExecutorContext => ({ signal: new AbortController().signal });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// 0xff and a lone 0x80 never decode as UTF-8, so any text decode on the way
// shows up as a digest mismatch; 0x00 checks NUL survives.
const BINARY = Buffer.concat([Buffer.from([0xff, 0x00, 0x80, 0xfe]), randomBytes(4096)]);

const digestSchema = z.strictObject({ sizeBytes: z.number(), sha256: z.string() });
// Strict and complete: a field the ladder gains (a stray payload copy) fails here.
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
  requestBytes: digestSchema.optional(),
  responseBytes: digestSchema.optional(),
});

function ladderOf(diagnostics: { code: string; detail?: unknown }[] | undefined) {
  const diag = (diagnostics ?? []).find((d) => d.code === "attest.rest.request-ladder");
  if (!diag) throw new Error("no request-ladder diagnostic emitted");
  return z.strictObject({ entries: z.array(ladderEntrySchema) }).parse(diag.detail).entries;
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value !== null && typeof value === "object")
    return Object.values(value).flatMap(stringLeaves);
  return [];
}

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

describe("rest-api binary bodies", () => {
  let server: Server;
  let handler: Handler;
  let baseUrl: string;

  beforeEach(async () => {
    handler = (_req, res) => res.end();
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const build = (config: Record<string, unknown> = {}) =>
    createRestApiExecutor({ baseUrl, ...config } as never, createFixedSessionResources({}));

  it("sends a bytes body verbatim and records only its size and digest in the ladder", async () => {
    let received: Buffer | undefined;
    let contentType: string | undefined;
    let contentLength: string | undefined;
    handler = async (req, res) => {
      received = await readAll(req);
      contentType = req.headers["content-type"];
      contentLength = req.headers["content-length"];
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "PUT",
        path: "/lfs/objects/abc",
        bytes: BINARY,
        headers: { "content-type": "application/octet-stream" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(received && sha256(received)).toBe(sha256(BINARY));
    expect(contentType).toBe("application/octet-stream");
    expect(contentLength).toBe(String(BINARY.byteLength));
    expect(outcome.raw.json).toEqual({ ok: true });
    expect(outcome.raw.bytes).toBeUndefined();
    const [hop] = ladderOf(outcome.diagnostics);
    expect(hop?.requestBytes).toEqual({ sizeBytes: BINARY.byteLength, sha256: sha256(BINARY) });
    expect(hop?.body).toBe('{"ok":true}');
    const encoded = [BINARY.toString("base64"), BINARY.toString("hex"), BINARY.toString("latin1")];
    for (const leaf of stringLeaves(outcome.diagnostics))
      for (const form of encoded) expect(leaf.includes(form.slice(0, 64))).toBe(false);
  });

  it("returns the whole final body as bytes with its digest, and leaves text empty", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
      res.end(BINARY);
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/pack", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    const bytes = outcome.raw.bytes;
    if (!bytes) throw new Error("expected bytes");
    expect(sha256(Buffer.from(bytes.base64, "base64"))).toBe(sha256(BINARY));
    expect(bytes.sha256).toBe(sha256(BINARY));
    expect(bytes.sizeBytes).toBe(BINARY.byteLength);
    expect(outcome.raw.body).toBe("");
    expect(outcome.raw.json).toBeNull();
    expect(outcome.raw.truncated).toBe(false);
    const [hop] = ladderOf(outcome.diagnostics);
    expect(hop?.body).toBe("");
    expect(hop?.responseBytes).toEqual({ sizeBytes: BINARY.byteLength, sha256: sha256(BINARY) });
  });

  it("uses its own cap: a body past bodyCapBytes but within binaryBodyCapBytes arrives whole", async () => {
    handler = (_req, res) => res.end(BINARY);
    const exec = await build({ bodyCapBytes: 16 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/poster", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.raw.bytes?.sizeBytes).toBe(BINARY.byteLength);
    expect(outcome.raw.truncated).toBe(false);
  });

  it("returns no partial body past binaryBodyCapBytes: bytes is null and truncated is true", async () => {
    handler = (_req, res) => res.end(BINARY);
    const exec = await build({ binaryBodyCapBytes: 1024 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/big", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.bytes).toBeNull();
    expect(outcome.raw.truncated).toBe(true);
    expect(ladderOf(outcome.diagnostics)[0]?.responseBytes).toBeUndefined();
  });

  it("returns an empty body as zero bytes, not as null", async () => {
    handler = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/empty", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.raw.bytes).toEqual({
      base64: "",
      sha256: sha256(Buffer.alloc(0)),
      sizeBytes: 0,
    });
  });

  it("reads a followed redirect as text and only the final body as bytes", async () => {
    handler = (req, res) => {
      if (req.url === "/newest") {
        res.writeHead(302, { location: "/blob", "content-type": "text/plain" });
        res.end("see /blob");
        return;
      }
      res.end(BINARY);
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/newest", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.raw.redirects).toBe(1);
    expect(outcome.raw.bytes?.sha256).toBe(sha256(BINARY));
    const [first, second] = ladderOf(outcome.diagnostics);
    expect(first?.body).toBe("see /blob");
    expect(first?.responseBytes).toBeUndefined();
    expect(second?.responseBytes?.sha256).toBe(sha256(BINARY));
  });

  it("reads an unfollowed redirect itself as bytes", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: "/elsewhere" });
      res.end("moved");
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/newest",
        responseBody: "bytes",
        followRedirects: false,
      }),
      ctx(),
    );
    expect(outcome.raw.status).toBe(302);
    expect(Buffer.from(outcome.raw.bytes?.base64 ?? "", "base64").toString()).toBe("moved");
  });

  it("replays bytes on 307 and 308, and records the length it sent", async () => {
    const seen: { url?: string; method?: string; digest: string }[] = [];
    handler = async (req, res) => {
      const body = await readAll(req);
      seen.push({ url: req.url, method: req.method, digest: sha256(body) });
      if (req.url === "/start") {
        res.writeHead(307, { location: "/again" });
        res.end();
      } else if (req.url === "/again") {
        res.writeHead(308, { location: "/done" });
        res.end();
      } else res.end("ok");
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "POST",
        path: "/start",
        bytes: BINARY,
        headers: { "content-type": "application/x-git-receive-pack-request" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(seen).toEqual(
      ["/start", "/again", "/done"].map((url) => ({
        url,
        method: "POST",
        digest: sha256(BINARY),
      })),
    );
    const ladder = ladderOf(outcome.diagnostics);
    expect(ladder.map((hop) => hop.requestBytes?.sizeBytes)).toEqual([
      BINARY.byteLength,
      BINARY.byteLength,
      BINARY.byteLength,
    ]);
    expect(
      z.record(z.string(), z.string()).parse(ladder[0]?.requestHeaders)["content-length"],
    ).toBe(String(BINARY.byteLength));
  });

  // Exactly the redirects fetch turns into a bodyless GET: a POST answered by
  // 301/302, and any method but GET/HEAD answered by 303. Following one would
  // report a completed call for an upload that never happened.
  for (const [status, method] of [
    [301, "POST"],
    [302, "POST"],
    [303, "POST"],
    [303, "PUT"],
  ] as const) {
    it(`returns a ${status} to a ${method} with bytes instead of resending it without them`, async () => {
      const seen: string[] = [];
      handler = async (req, res) => {
        await readAll(req);
        seen.push(`${req.method} ${req.url}`);
        res.writeHead(status, { location: "/storage" });
        res.end("moved");
      };
      const exec = await build();
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method,
          path: "/lfs/objects/abc",
          bytes: BINARY,
          headers: { "content-type": "application/octet-stream" },
        }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.status).toBe(status);
      expect(outcome.raw.redirects).toBe(0);
      expect(seen).toEqual([`${method} /lfs/objects/abc`]);
      expect(outcome.diagnostics?.map((d) => d.code)).toContain(
        "attest.rest.redirect-not-followed",
      );
    });
  }

  // fetch keeps the method and body on these, so an object PUT that a storage
  // API redirects still uploads, and no warning is owed.
  for (const [status, method] of [
    [301, "PUT"],
    [302, "PUT"],
    [302, "PATCH"],
  ] as const) {
    it(`follows a ${status} to a ${method} with bytes and replays them`, async () => {
      const seen: { line: string; digest: string }[] = [];
      handler = async (req, res) => {
        seen.push({ line: `${req.method} ${req.url}`, digest: sha256(await readAll(req)) });
        if (req.url === "/lfs/objects/abc") {
          res.writeHead(status, { location: "/storage" });
          res.end("moved");
        } else res.end("stored");
      };
      const exec = await build();
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method,
          path: "/lfs/objects/abc",
          bytes: BINARY,
          headers: { "content-type": "application/octet-stream" },
        }),
        ctx(),
      );
      expect(outcome.raw.status).toBe(200);
      expect(outcome.raw.redirects).toBe(1);
      expect(seen).toEqual([
        { line: `${method} /lfs/objects/abc`, digest: sha256(BINARY) },
        { line: `${method} /storage`, digest: sha256(BINARY) },
      ]);
      expect(outcome.diagnostics?.map((d) => d.code)).not.toContain(
        "attest.rest.redirect-not-followed",
      );
    });
  }

  it("strips credentials from a cross-origin 307 and still replays the bytes", async () => {
    const foreign = createServer(async (req, res) => {
      foreignSeen = { headers: req.headers, digest: sha256(await readAll(req)) };
      res.end("stored");
    });
    let foreignSeen: { headers: IncomingMessage["headers"]; digest: string } | undefined;
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    try {
      const foreignUrl = `http://localhost:${(foreign.address() as AddressInfo).port}/object`;
      handler = async (req, res) => {
        await readAll(req);
        res.writeHead(307, { location: foreignUrl });
        res.end();
      };
      const exec = await build({
        defaultHeaders: { authorization: "Bearer team-token-0123456789" },
        targets: { storage: { baseUrl: new URL(foreignUrl).origin } },
      });
      const outcome = await exec.execute(
        restApiExecutor.actions.call({
          method: "PUT",
          path: "/lfs/objects/abc",
          bytes: BINARY,
          headers: { "content-type": "application/octet-stream", "x-api-key": "k-0123456789abc" },
        }),
        ctx(),
      );
      expect(outcome.raw.status).toBe(200);
      expect(foreignSeen?.digest).toBe(sha256(BINARY));
      expect(foreignSeen?.headers.authorization).toBeUndefined();
      expect(foreignSeen?.headers["x-api-key"]).toBeUndefined();
    } finally {
      foreign.closeAllConnections?.();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("reads the final 3xx as bytes when maxRedirects stops the chain", async () => {
    handler = (req, res) => {
      res.writeHead(302, { location: req.url === "/a" ? "/b" : "/c" });
      res.end(req.url === "/a" ? "first" : "second");
    };
    const exec = await build({ maxRedirects: 1 });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/a", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.raw.status).toBe(302);
    expect(Buffer.from(outcome.raw.bytes?.base64 ?? "", "base64").toString()).toBe("second");
    const [first, last] = ladderOf(outcome.diagnostics);
    expect(first?.body).toBe("first");
    expect(first?.responseBytes).toBeUndefined();
    expect(last?.responseBytes?.sizeBytes).toBe(6);
  });

  it("asks for no content coding, so the digest and size are of the bytes the server stored", async () => {
    const stored = Buffer.alloc(50_000, 7);
    let offered: string | undefined;
    handler = (req, res) => {
      offered = req.headers["accept-encoding"];
      if (offered?.includes("gzip")) {
        const zipped = gzipSync(stored);
        res.writeHead(200, { "content-encoding": "gzip", "content-length": zipped.byteLength });
        res.end(zipped);
      } else {
        res.writeHead(200, { "content-length": stored.byteLength });
        res.end(stored);
      }
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/artifact", responseBody: "bytes" }),
      ctx(),
    );
    expect(offered).toBe("identity");
    expect(outcome.raw.headers["content-length"]).toBe(String(outcome.raw.bytes?.sizeBytes));
    expect(outcome.raw.bytes?.sha256).toBe(sha256(stored));
    const chosen = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/artifact",
        responseBody: "bytes",
        headers: { "accept-encoding": "gzip" },
      }),
      ctx(),
    );
    expect(offered).toBe("gzip");
    expect(chosen.raw.bytes?.sha256).toBe(sha256(stored));
    // A text call is untouched: fetch's own coding offer, not identity.
    await exec.execute(restApiExecutor.actions.call({ method: "GET", path: "/artifact" }), ctx());
    expect(offered).toBeDefined();
    expect(offered).not.toBe("identity");
  });

  it("sends a bytes body of exactly binaryBodyCapBytes", async () => {
    let received: Buffer | undefined;
    handler = async (req, res) => {
      received = await readAll(req);
      res.end();
    };
    const exec = await build({ binaryBodyCapBytes: BINARY.byteLength });
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "PUT",
        path: "/at-cap",
        bytes: BINARY,
        headers: { "content-type": "application/octet-stream" },
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(received && sha256(received)).toBe(sha256(BINARY));
  });

  it("keeps a body of exactly binaryBodyCapBytes across chunks, and refuses one byte more", async () => {
    const cap = 3000;
    handler = (req, res) => {
      const size = req.url === "/at-cap" ? cap : cap + 1;
      // Several writes, so the cap is crossed inside the stream, not at its end.
      for (let at = 0; at < size; at += 1000) res.write(Buffer.alloc(Math.min(1000, size - at), 1));
      res.end();
    };
    const exec = await build({ binaryBodyCapBytes: cap });
    const at = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/at-cap", responseBody: "bytes" }),
      ctx(),
    );
    expect(at.raw.bytes?.sizeBytes).toBe(cap);
    const over = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/over-cap", responseBody: "bytes" }),
      ctx(),
    );
    expect(over.raw.bytes).toBeNull();
    expect(over.raw.truncated).toBe(true);
  });

  it("times out like any call and keeps the bytes field", async () => {
    handler = () => {
      // Never answers.
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({
        method: "GET",
        path: "/hang",
        responseBody: "bytes",
        timeoutMs: 50,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.bytes).toBeNull();
  });

  const partialArtifact: Handler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "8192" });
    return res;
  };

  it("returns no bytes when the server resets mid-body, and keeps the hop's head in the ladder", async () => {
    handler = (req, res) => {
      partialArtifact(req, res);
      // Closed only once the head and the first KiB are flushed, so the
      // client always sees them before the connection ends: no timer decides.
      res.write(BINARY.subarray(0, 1024), () => res.socket?.destroy());
    };
    const exec = await build();
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/artifact", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.status).toBe(0);
    expect(outcome.raw.bytes).toBeNull();
    const [hop] = ladderOf(outcome.diagnostics);
    expect(hop?.status).toBe(200);
    expect(hop?.responseHeaders["content-length"]).toBe("8192");
    expect(hop?.responseBytes).toBeUndefined();
  });

  it("returns no bytes when the server stalls mid-body until the call's deadline", async () => {
    handler = (req, res) => {
      partialArtifact(req, res);
      res.write(BINARY.subarray(0, 1024));
    };
    const exec = await build();
    const outcome = await exec.execute(
      // The stall never ends, so these hold whenever the deadline lands,
      // before or after the head arrives; nothing here depends on timing.
      restApiExecutor.actions.call({
        method: "GET",
        path: "/artifact",
        responseBody: "bytes",
        timeoutMs: 50,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.status).toBe(0);
    expect(outcome.raw.bytes).toBeNull();
  });

  it("keeps the bytes field on a failed call so a driver's schema need not branch", async () => {
    const exec = await createRestApiExecutor(
      { baseUrl: "http://127.0.0.1:1" } as never,
      createFixedSessionResources({}),
    );
    const outcome = await exec.execute(
      restApiExecutor.actions.call({ method: "GET", path: "/x", responseBody: "bytes" }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.bytes).toBeNull();
  });

  describe("refuses calls that cannot carry bytes honestly", () => {
    const base = {
      executor: "rest-api" as const,
      kind: "call" as const,
      payload: {
        method: "POST",
        path: "/x",
        headers: { "content-type": "application/octet-stream" },
        query: {},
        bodyKind: "bytes" as const,
        body: "AAEC",
        timeoutMs: null,
        followRedirects: true,
        expectRedirects: null,
      },
    };
    const cases: [string, Record<string, unknown>][] = [
      ["non-canonical base64 (whitespace)", { body: "AAEC\n" }],
      ["non-canonical base64 (missing padding)", { body: "AAE" }],
      // Both decode leniently (to 0x00 and 0x00 0x01), dropping set bits.
      ["non-canonical base64 (stray bits before ==)", { body: "AB==" }],
      ["non-canonical base64 (stray bits before =)", { body: "AAF=" }],
      ["base64 with padding inside", { body: "AA==AAAA" }],
      ["base64 outside the alphabet", { body: "AA-_" }],
      ["a bytes body on GET", { method: "GET" }],
      ["a bytes body that is not a string", { body: [0, 1, 2] }],
      [
        "a bytes response from a file call",
        { bodyKind: "file", body: "/f", followRedirects: false, responseBody: "bytes" },
      ],
      ["a bytes response marked private", { sensitiveResponse: true, responseBody: "bytes" }],
      ["an unknown response mode", { responseBody: "text" }],
    ];
    for (const [name, patch] of cases) {
      it(name, async () => {
        let hits = 0;
        handler = (_req, res) => {
          hits++;
          res.end();
        };
        const exec = await build();
        const outcome = await exec.execute(
          { ...base, payload: { ...base.payload, ...patch } } as never,
          ctx(),
        );
        expect(outcome.status).toBe("failed");
        expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.rest.invalid-call");
        expect(hits).toBe(0);
      });
    }

    it("a bytes body without a content-type", async () => {
      const exec = await build();
      const outcome = await exec.execute(
        { ...base, payload: { ...base.payload, headers: {} } } as never,
        ctx(),
      );
      expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.rest.invalid-call");
    });

    it("a bytes body over binaryBodyCapBytes, before anything is sent", async () => {
      let hits = 0;
      handler = (_req, res) => {
        hits++;
        res.end();
      };
      const exec = await build({ binaryBodyCapBytes: 2 });
      const outcome = await exec.execute(base as never, ctx());
      expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.rest.invalid-call");
      expect(hits).toBe(0);
    });

    it("a content-length that disagrees with the bytes", async () => {
      const exec = await build();
      const outcome = await exec.execute(
        {
          ...base,
          payload: {
            ...base.payload,
            headers: { "content-type": "application/octet-stream", "content-length": "9" },
          },
        } as never,
        ctx(),
      );
      expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.rest.invalid-call");
    });

    it("a transfer-encoding header beside the bytes", async () => {
      const exec = await build();
      const outcome = await exec.execute(
        {
          ...base,
          payload: {
            ...base.payload,
            headers: { "content-type": "application/octet-stream", "transfer-encoding": "chunked" },
          },
        } as never,
        ctx(),
      );
      expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.rest.invalid-call");
    });

    it("keeps the bytes field when a bytes-response call is refused by validation", async () => {
      const exec = await build();
      const action = {
        ...base,
        payload: { ...base.payload, sensitiveResponse: true, responseBody: "bytes" as const },
      } as RestCallAction;
      const outcome = await exec.execute(action, ctx());
      expect(outcome.status).toBe("failed");
      expect(outcome.raw.bytes).toBeNull();
    });

    it("a constructor call whose bytes are not a Uint8Array", () => {
      expect(() =>
        restApiExecutor.actions.call({
          method: "PUT",
          path: "/x",
          bytes: [1, 2, 3] as unknown as Uint8Array,
        }),
      ).toThrow(/must be a Uint8Array/);
    });

    it("a constructor call with two bodies", () => {
      expect(() =>
        restApiExecutor.actions.call({
          method: "POST",
          path: "/x",
          ...({ body: "text", bytes: BINARY } as object),
        } as never),
      ).toThrow(/one of body, file or bytes/);
    });
  });

  it("accepts every canonical padding: one, two and three trailing bytes arrive intact", async () => {
    const received: string[] = [];
    handler = async (req, res) => {
      received.push((await readAll(req)).toString("hex"));
      res.end();
    };
    const exec = await build();
    for (const body of ["AA==", "AAE=", "AAEC"]) {
      const outcome = await exec.execute(
        {
          executor: "rest-api",
          kind: "call",
          payload: {
            method: "PUT",
            path: "/x",
            headers: { "content-type": "application/octet-stream" },
            query: {},
            bodyKind: "bytes",
            body,
            timeoutMs: null,
            followRedirects: true,
            expectRedirects: null,
          },
        },
        ctx(),
      );
      expect(outcome.status).toBe("completed");
    }
    expect(received).toEqual(["00", "0001", "000102"]);
  });

  it("encodes constructor bytes from a view without its neighbours in the backing buffer", () => {
    const backing = Buffer.from([9, 9, 1, 2, 3, 9]);
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 3);
    const action = restApiExecutor.actions.call({
      method: "PUT",
      path: "/x",
      bytes: view,
      headers: { "content-type": "application/octet-stream" },
    });
    expect(action.payload.bodyKind).toBe("bytes");
    expect(Buffer.from(action.payload.body as string, "base64")).toEqual(Buffer.from([1, 2, 3]));
    expect(action.payload.followRedirects).toBe(true);
  });
});
