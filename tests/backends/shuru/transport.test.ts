import { type RequestListener, type ServerResponse, createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DaemonTransport, MAX_ARTIFACT_BYTES } from "../../../src/backends/shuru/transport.js";
import { artifactsResponseSchema } from "../../../src/backends/shuru/wire.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing test port");
  return `http://127.0.0.1:${address.port}`;
}

describe("bounded finite guest responses", () => {
  it("countsRawBytesAndPreservesSplitUtf8AtTheLimit", async () => {
    const bytes = Buffer.from("€");
    const url = await serve((_req, res) => {
      res.write(bytes.subarray(0, 1));
      res.end(bytes.subarray(1));
    });
    const transport = new DaemonTransport(url, "test-token");
    expect((await transport.request("/invoke", { payload: {}, maxBytes: 3 })).body.toString()).toBe(
      "€",
    );
    await expect(transport.request("/invoke", { payload: {}, maxBytes: 2 })).rejects.toThrow(
      /exceeds 2 bytes/,
    );
  });

  it.each(["content-length", "chunked", "error-body"])(
    "rejectsAndClosesAnOversized %s Response",
    async (mode) => {
      let closed!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const url = await serve((_req, res) => {
        res.once("close", closed);
        if (mode === "content-length") {
          res.writeHead(200, { "content-length": "5" });
          res.flushHeaders(); // No body: rejection must happen at the headers.
        } else {
          res.writeHead(mode === "error-body" ? 500 : 200);
          res.write("1234");
          res.write("5"); // No end: the cumulative cap must close the connection.
        }
      });
      const transport = new DaemonTransport(url, "test-token");
      await expect(transport.request("/", { maxBytes: 4 })).rejects.toThrow(/exceeds 4 bytes/);
      await disconnected;
    },
  );

  it.each([2, 4])(
    "rejectsAnArtifactWhoseListedLengthIs %i ButActualLengthIsThree",
    async (expectedBytes) => {
      const url = await serve((_req, res) => res.end("abc"));
      const transport = new DaemonTransport(url, "test-token");
      await expect(
        transport.request("/artifact", { maxBytes: 8, expectedBytes }),
      ).rejects.toThrow();
      expect(
        (await transport.request("/artifact", { maxBytes: 8, expectedBytes: 3 })).body.toString(),
      ).toBe("abc");
      // A large declaration never raises the independent hard cap.
      await expect(
        transport.request("/artifact", { maxBytes: 2, expectedBytes: 100 }),
      ).rejects.toThrow(/exceeds 2 bytes/);
    },
  );

  it("rejectsDescriptorsAboveTheArtifactPolicy", () => {
    const listing = (bytes: number) => ({
      artifacts: [{ id: "log", kind: "log", name: "log", bytes }],
    });
    expect(artifactsResponseSchema.safeParse(listing(MAX_ARTIFACT_BYTES)).success).toBe(true);
    expect(artifactsResponseSchema.safeParse(listing(MAX_ARTIFACT_BYTES + 1)).success).toBe(false);
  });

  it("enforcesAnAbsoluteDeadlineEvenWhileChunksKeepArriving", async () => {
    let respond!: (response: ServerResponse) => void;
    const responding = new Promise<ServerResponse>((resolve) => {
      respond = resolve;
    });
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const url = await serve((_req, res) => {
      res.once("close", closed);
      res.write("x");
      respond(res);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const transport = new DaemonTransport(url, "test-token");
    let settled = false;
    const pending = transport
      .request("/invoke", { payload: {}, timeoutMs: 1000 })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });
    const res = await responding;
    for (let i = 0; i < 9; i += 1) {
      res.write("x");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toEqual(
      expect.objectContaining({ message: expect.stringContaining("deadline") }),
    );
    await disconnected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("boundsConcurrentReadsPerSessionAndReleasesReservationsAfterAbort", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/ok") res.end("ok");
    });
    const transport = new DaemonTransport(url, "test-token");
    const controller = new AbortController();
    const pending = transport
      .request("/held", { maxBytes: MAX_ARTIFACT_BYTES, signal: controller.signal })
      .catch((error: unknown) => error);
    await expect(transport.request("/held", { maxBytes: MAX_ARTIFACT_BYTES })).rejects.toThrow(
      /in-flight byte budget/,
    );
    controller.abort();
    expect(await pending).toBeInstanceOf(Error);
    expect((await transport.request("/ok", { maxBytes: MAX_ARTIFACT_BYTES })).body.toString()).toBe(
      "ok",
    );
  });

  it("sharesTheHostBudgetAcrossSessionsAndReleasesItOnEveryFailure", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/ok") res.end("ok");
      if (req.url === "/oversized") {
        res.writeHead(200, { "content-length": MAX_ARTIFACT_BYTES + 1 });
        res.flushHeaders();
      }
      if (req.url === "/broken") res.destroy();
    });
    // Each read reserves two artifact buffers; no body allocation is needed to
    // exercise admission control, and a fifth session must be refused.
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    const pending = controllers.map((controller) =>
      new DaemonTransport(url, "test-token")
        .request("/held", {
          maxBytes: MAX_ARTIFACT_BYTES,
          signal: controller.signal,
        })
        .catch((error: unknown) => error),
    );
    const transport = new DaemonTransport(url, "test-token");
    await expect(transport.request("/ok", { maxBytes: MAX_ARTIFACT_BYTES })).rejects.toThrow(
      /in-flight byte budget/,
    );
    for (const controller of controllers) controller.abort();
    await Promise.all(pending);
    for (let i = 0; i < 5; i += 1) {
      await expect(
        transport.request("/oversized", { maxBytes: MAX_ARTIFACT_BYTES }),
      ).rejects.toThrow(/exceeds/);
      await expect(
        transport.request("/broken", { maxBytes: MAX_ARTIFACT_BYTES }),
      ).rejects.toThrow();
    }
    expect((await transport.request("/ok", { maxBytes: MAX_ARTIFACT_BYTES })).body.toString()).toBe(
      "ok",
    );
  });
});
