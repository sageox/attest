import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { diagnosticSchema } from "../../src/contracts/diagnostic.js";
import { jsonValueSchema } from "../../src/contracts/json.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import {
  type RestCallAction,
  createRestApiExecutor,
  restApiExecutor,
} from "../../src/executors/rest.js";

const rawSchema = z.strictObject({
  status: z.number(),
  ok: z.boolean(),
  statusText: z.string(),
  url: z.string(),
  redirects: z.number(),
  durationMs: z.number(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  truncated: z.boolean(),
  json: jsonValueSchema,
});
const outcomeSchema = z.strictObject({
  status: z.enum(["completed", "failed", "timeout"]),
  raw: rawSchema,
  diagnostics: z.array(diagnosticSchema),
});
const ladderSchema = z.strictObject({
  entries: z.array(
    z.strictObject({
      method: z.string(),
      url: z.string(),
      status: z.number(),
      statusText: z.string(),
      durationMs: z.number(),
      requestHeaders: z.record(z.string(), z.string()),
      responseHeaders: z.record(z.string(), z.string()),
      body: z.string(),
      truncated: z.boolean(),
      requestFile: z.strictObject({ path: z.string(), sizeBytes: z.number() }).optional(),
    }),
  ),
});
const receiptSchema = z.strictObject({
  length: z.number(),
  hash: z.string(),
  contentType: z.string(),
  contentLength: z.string(),
  transferEncoding: z.string().nullable(),
  method: z.string(),
  url: z.string(),
});
function ladder(outcome: z.infer<typeof outcomeSchema>) {
  const diagnostic = outcome.diagnostics.find((d) => d.code === "attest.rest.request-ladder");
  return ladderSchema.parse(diagnostic?.detail).entries;
}
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

describe("REST session-file transport", () => {
  let dir: string;
  let file: string;
  let server: Server;
  let baseUrl: string;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  let requests: number;
  const binary = Buffer.from([0, 255, 128, 254, 13, 10, 0, 195, 40]);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "attest-rest-file-"));
    file = join(dir, "input.bin");
    await writeFile(file, binary);
    requests = 0;
    handler = (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bytes = Buffer.concat(chunks);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            length: bytes.length,
            hash: hash(bytes),
            contentType: req.headers["content-type"],
            contentLength: req.headers["content-length"],
            transferEncoding: req.headers["transfer-encoding"] ?? null,
            method: req.method,
            url: req.url,
          }),
        );
      });
    };
    server = createServer((req, res) => {
      requests++;
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  async function execute(
    action: RestCallAction,
    signal = new AbortController().signal,
    config: Record<string, unknown> = {},
  ) {
    const executor = await createRestApiExecutor(
      { baseUrl, ...config } as never,
      createFixedSessionResources({}),
    );
    return outcomeSchema.parse(
      JSON.parse(JSON.stringify(await executor.execute(action, { signal }))),
    );
  }
  function put(overrides: Record<string, unknown> = {}) {
    return restApiExecutor.actions.call({
      method: "PUT",
      path: "/upload",
      file,
      headers: { "Content-Type": "audio/mpeg" },
      ...overrides,
    });
  }

  it.each([false, true])("uploads exact bytes with known framing (empty=%s)", async (empty) => {
    const bytes = empty ? Buffer.alloc(0) : binary;
    await writeFile(file, bytes);
    const action = put();
    // Round-trip the action too: no live file handle crosses the dispatch wire.
    const outcome = await execute(JSON.parse(JSON.stringify(action)) as RestCallAction);
    expect(outcome.status).toBe("completed");
    expect(receiptSchema.parse(outcome.raw.json)).toEqual({
      length: bytes.length,
      hash: hash(bytes),
      contentType: "audio/mpeg",
      contentLength: String(bytes.length),
      transferEncoding: null,
      method: "PUT",
      url: "/upload",
    });
    const entry = ladder(outcome)[0];
    expect(entry?.requestFile).toEqual({ path: file, sizeBytes: bytes.length });
    expect(entry?.requestHeaders["content-type"]).toBe("audio/mpeg");
    expect(entry?.status).toBe(200);
  });

  it("preserves existing query octets and redacts signed response echoes", async () => {
    const query = "?X-Amz-Signature=secret%2fsignature&name=a%20b~&dup=1&dup=2";
    let receivedUrl = "";
    const receive = handler;
    handler = (req, res) => {
      receivedUrl = req.url ?? "";
      receive(req, res);
    };
    const outcome = await execute(
      put({ path: `${baseUrl}/upload${query}`, query: { extra: "a b" } }),
    );
    expect(receivedUrl).toBe(`/upload${query}&extra=a+b`);
    expect(outcome.raw.url).toBe(`${baseUrl}/upload`);
    const receipt = receiptSchema.parse(outcome.raw.json);
    // The signed query holds a learned secret in lowercase-hex spelling
    // (`secret%2fsignature`), so the whole query takes the secret marker.
    expect(receipt.url).toBe("/upload?<redacted-secret>");
    expect(ladder(outcome)[0]?.url).toBe(`${baseUrl}/upload`);
    const capturedReceipt = receiptSchema.parse(JSON.parse(ladder(outcome)[0]?.body ?? ""));
    expect(capturedReceipt.url).toBe("/upload?<redacted-secret>");
  });

  it.each([301, 302, 303, 307, 308])("stops at HTTP %s without replaying bytes", async (status) => {
    handler = (req, res) => {
      req.resume();
      res.writeHead(status, {
        location: "http://localhost:1/other?token=redirect-secret",
      });
      res.end();
    };
    const outcome = await execute(put());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(status);
    expect(outcome.raw.redirects).toBe(0);
    expect(outcome.raw.headers.location).toBe("http://localhost:1/other");
    expect(requests).toBe(1);
  });

  it("does not replay a same-origin redirect", async () => {
    handler = (req, res) => {
      req.resume();
      res.writeHead(307, { location: "/other" });
      res.end();
    };
    const outcome = await execute(put());
    expect(outcome.raw.status).toBe(307);
    expect(requests).toBe(1);
  });

  it.each([400, 403, 500])("keeps HTTP %s completed for business assertions", async (status) => {
    handler = (req, res) => {
      req.resume();
      res.writeHead(status);
      res.end("rejected");
    };
    const outcome = await execute(put());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(status);
    expect(outcome.raw.ok).toBe(false);
  });

  it.each(["missing", "directory", "symlink", "oversize"])(
    "refuses %s files without an empty substitute",
    async (fault) => {
      if (fault === "missing") await rm(file);
      if (fault === "directory") file = dir;
      if (fault === "symlink") {
        const link = join(dir, "link");
        await symlink(file, link);
        file = link;
      }
      const outcome = await execute(
        put(),
        undefined,
        fault === "oversize" ? { maxFileBodyBytes: 1 } : {},
      );
      expect(outcome.status).toBe("failed");
      expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.file-error");
      expect(requests).toBe(0);
    },
  );

  // Root bypasses chmod permissions and cannot exercise this EACCES case.
  it.skipIf(process.getuid?.() === 0)(
    "refuses an unreadable file without sending a request",
    async () => {
      await chmod(file, 0);
      const outcome = await execute(put());
      expect(outcome.status).toBe("failed");
      expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.file-error");
      expect(requests).toBe(0);
    },
  );

  it.each([
    { file: "../host" },
    { file: "/tmp/../secret" },
    { file: "file:///tmp/a" },
    { file: "/tmp/a\0b" },
    { file: "/tmp//a" },
    { file: "/tmp/a\\b" },
    { body: { accidental: true } },
    { followRedirects: true },
    { method: "GET" },
  ])("rejects malformed or ambiguous file input %j", (override) => {
    expect(() => put(override)).toThrow();
  });

  it("validates direct dispatch payloads and rejects live buffers", async () => {
    const action = put();
    const malformed = { ...action, payload: { ...action.payload, bodyKind: "text", body: {} } };
    const outcome = await execute(malformed as RestCallAction);
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.invalid-call");
    expect(() =>
      restApiExecutor.actions.call({ method: "POST", path: "/", body: binary as never }),
    ).toThrow();
    expect(requests).toBe(0);
  });

  it.each([
    { "content-type": "audio/mpeg", "content-length": "0" },
    { "content-type": "audio/mpeg", "transfer-encoding": "chunked" },
    {},
  ])("rejects invalid file headers %j", async (headers) => {
    const outcome = await execute(put({ headers }));
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.invalid-call");
    expect(requests).toBe(0);
  });

  it("aborts before reading or sending a pre-cancelled file", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await execute(put(), controller.signal);
    expect(outcome.status).toBe("timeout");
    expect(requests).toBe(0);
  });

  it("cancels during a real upload", async () => {
    // Larger than socket buffers so the abort necessarily interrupts transmission.
    await truncate(file, 32 * 1024 * 1024);
    const controller = new AbortController();
    let received = 0;
    handler = (req) => {
      req.once("data", (chunk: Buffer) => {
        received += chunk.length;
        req.pause();
        controller.abort();
      });
    };
    const outcome = await execute(put(), controller.signal);
    expect(outcome.status).toBe("timeout");
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(32 * 1024 * 1024);
    expect(ladder(outcome)[0]?.requestFile?.sizeBytes).toBe(32 * 1024 * 1024);
  });

  it("times out while the receiver stalls", async () => {
    handler = (req) => req.resume();
    // No wall-clock assertion: a silent endpoint cannot produce another outcome.
    const outcome = await execute(put({ timeoutMs: 50 }));
    expect(outcome.status).toBe("timeout");
    expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.timeout");
  });

  it("returns a failed outcome after the receiver resets the connection", async () => {
    handler = (req) => req.socket.destroy();
    const outcome = await execute(put());
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.network-error");
    expect(ladder(outcome)[0]?.status).toBe(0);
  });

  it("preserves an early HTTP rejection while closing the unread file", async () => {
    // Larger than socket buffers: the receiver rejects while bytes remain unread.
    await truncate(file, 32 * 1024 * 1024);
    let rejectedRequest: IncomingMessage | undefined;
    handler = (req, res) => {
      rejectedRequest = req;
      // Closing mid-upload can lose the response to EPIPE (RFC 9112 §9.6).
      // Keep the socket open until teardown so this tests HTTP rejection, not reset.
      res.writeHead(413);
      res.end("too large");
    };
    const outcome = await execute(put());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.status).toBe(413);
    expect(ladder(outcome)[0]?.status).toBe(413);
    expect(rejectedRequest?.complete).toBe(false);
  });

  it("keeps the deadline active while reading response bytes", async () => {
    handler = (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
    };
    const outcome = await execute(put({ timeoutMs: 50 }));
    expect(outcome.status).toBe("timeout");
    expect(ladder(outcome)[0]?.status).toBe(200);
  });

  it.each([
    { bodyKind: "file", body: { path: "/some/file" } },
    { bodyKind: "file", body: "relative.bin" },
    { bodyKind: "file", followRedirects: true },
    { bodyKind: "none", body: "silently dropped" },
    { bodyKind: "unknown" },
    { file: "/unexpected/extra-field" },
  ])("rejects malformed wire bodies %j", async (fields) => {
    const action = put();
    const outcome = await execute({
      ...action,
      payload: { ...action.payload, ...fields },
    } as RestCallAction);
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics.at(-1)?.code).toBe("attest.rest.invalid-call");
    expect(requests).toBe(0);
  });

  it("redacts credential-bearing transport exceptions", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error(`upload failed at ${baseUrl}/upload?X-Amz-Signature=private-signature`),
    );
    const outcome = await execute(put({ path: "/upload?X-Amz-Signature=private-signature" }));
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics.at(-1)?.message).not.toContain("private-signature");
    expect(ladder(outcome)[0]?.url).toBe(`${baseUrl}/upload`);
  });

  it.each([
    "WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n",
    { file: "/ordinary-json", bodyKind: "file" },
  ])("preserves text and JSON body semantics", async (body) => {
    const outcome = await execute(
      restApiExecutor.actions.call({
        method: "PUT",
        path: "/upload",
        body,
        headers: typeof body === "string" ? { "content-type": "text/vtt" } : {},
      }),
    );
    const expected = typeof body === "string" ? body : JSON.stringify(body);
    const receipt = receiptSchema.parse(outcome.raw.json);
    expect(receipt.hash).toBe(hash(expected));
    expect(receipt.length).toBe(Buffer.byteLength(expected));
    expect(receipt.contentType).toBe(typeof body === "string" ? "text/vtt" : "application/json");
    expect(ladder(outcome)[0]?.requestFile).toBeUndefined();
  });
});
