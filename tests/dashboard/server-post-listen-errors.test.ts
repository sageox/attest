import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OrchestratorSnapshot } from "../../src/runtime/orchestrator/orchestrator.js";

// The http factory is wrapped to capture the http.Server the module builds,
// which the returned facade does not expose. Everything else in `node:http`
// stays real.

const createdServers = vi.hoisted(() => [] as Server[]);

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  const createServer = ((...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    createdServers.push(server);
    return server;
  }) as typeof actual.createServer;
  return { ...actual, default: { ...actual, createServer }, createServer };
});

const { createRunEventChannel } = await import("../../src/dashboard/channel.js");
const { startDashboardServer } = await import("../../src/dashboard/server.js");
const { getText } = await import("./sse-client.js");
type DashboardServer = Awaited<ReturnType<typeof startDashboardServer>>;

const emptySnapshot = (): OrchestratorSnapshot => ({
  pool: {
    cap: 4,
    active: 0,
    queued: 0,
    queuedSlots: 0,
    gangsQueued: 0,
    oldestWaitMs: 0,
    queueWaitWarnMs: 600_000,
    queueWaitExceeded: false,
    longestHeldMs: 0,
    longestHeldSessionId: null,
    slotHeldWarnMs: 1_200_000,
    slotHeldExceeded: false,
  },
  runs: [],
  sessions: [],
});

const live: DashboardServer[] = [];
afterEach(async () => {
  for (const server of live.splice(0)) await server.close();
  createdServers.splice(0);
});

describe("a dashboard server error after the listener is up", () => {
  it("isReportedAndSwallowedRatherThanThrownAtTheProcess", async () => {
    const reported: string[] = [];
    const { channel } = createRunEventChannel();
    const server = await startDashboardServer({
      channel,
      snapshot: emptySnapshot,
      onError: (err) => reported.push(err.message),
    });
    live.push(server);

    const httpServer = createdServers.at(-1);
    expect(httpServer, "the module built no http.Server").toBeDefined();
    // The shape `net.Server`'s accept path emits. With no listener this call throws.
    const acceptFailure = Object.assign(new Error("accept EMFILE"), { code: "EMFILE" });
    expect(() => (httpServer as Server).emit("error", acceptFailure)).not.toThrow();
    expect(reported).toEqual(["accept EMFILE"]);

    const pool = await getText(`${server.url}/v1/pool`);
    expect(pool.status).toBe(200);
  });

  it("aRouteThatThrowsIsA500AndAReport: the request listener is the same cliff edge", async () => {
    // A throw inside a Node request listener is an uncaughtException.
    const reported: string[] = [];
    const { channel } = createRunEventChannel();
    let failNext = true;
    const server = await startDashboardServer({
      channel,
      snapshot: () => {
        if (failNext) throw new Error("orchestrator snapshot read failed");
        return emptySnapshot();
      },
      onError: (err) => reported.push(err.message),
    });
    live.push(server);

    const failed = await getText(`${server.url}/v1/pool`);
    expect(failed.status).toBe(500);
    expect(reported).toEqual(["orchestrator snapshot read failed"]);

    failNext = false;
    const recovered = await getText(`${server.url}/v1/pool`);
    expect(recovered.status).toBe(200);
  });

  it("printsTheDefaultReportWithControlCharactersMadeVisible: an error message cannot drive the terminal or the CI log", async () => {
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const { channel } = createRunEventChannel();
      const server = await startDashboardServer({
        channel,
        snapshot: () => {
          throw new Error("bad \u001b]52;c;AAAA\u0007\n::error::forged");
        },
      });
      live.push(server);
      expect((await getText(`${server.url}/v1/pool`)).status).toBe(500);
      (createdServers.at(-1) as Server).emit("error", new Error("accept \u001b[2K##vso[x]"));
    } finally {
      stderr.mockRestore();
    }
    expect(written).toEqual([
      "attest: live dashboard error (bad \\x1b]52;c;AAAA\\x07\n\\x3a:error::forged)\n",
      "attest: live dashboard error (accept \\x1b[2K\\x23#vso[x])\n",
    ]);
  });

  it("keepsTheBindRefusalOnTheRejectionPath: the two halves do not trade places", async () => {
    // The permanent handler must be installed only after `listening`: arming it
    // earlier would swallow the bind failure the caller reads as "there is no
    // dashboard".
    const { channel } = createRunEventChannel();
    const first = await startDashboardServer({ channel, snapshot: emptySnapshot });
    live.push(first);
    const reported: string[] = [];
    await expect(
      startDashboardServer({
        channel,
        snapshot: emptySnapshot,
        port: first.port,
        onError: (err) => reported.push(err.message),
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(reported).toEqual([]);
  });
});
