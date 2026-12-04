// Layer 1 drives the route over a real socket against a fake CDP session.
// Layer 2 spawns the shipped daemon and skips when `dist/` is absent.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer as createHttpServer,
} from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleScreencastRequest } from "../../../src/backends/shuru/guest/screencast-route.js";
import {
  type ScreencastManager,
  createScreencastManager,
} from "../../../src/backends/shuru/guest/screencast.js";
import {
  ROUTE,
  SCREENCAST_FRAME_EVENT,
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
} from "../../../src/backends/shuru/protocol.js";
import { readScreencastFrames } from "../../../src/backends/shuru/wire.js";
import type { ScreencastFrame } from "../../../src/runtime/daemon.js";
import { generateContractBundleInto } from "../../runtime/contract-bundle.js";
import { type FakeCdp, cdpFrame, fakeCdpSession } from "./fake-cdp.js";

// The daemon refuses requests without the descriptor's request token.
const TEST_REQUEST_TOKEN = "1".repeat(64);
const AUTH = { [SESSION_TOKEN_HEADER]: TEST_REQUEST_TOKEN };

const distEntry = fileURLToPath(
  new URL("../../../dist/backends/shuru/guest/daemon-entry.js", import.meta.url),
);

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

// A client's abort reaches the server's `close` event asynchronously.
async function waitFor(what: string, predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface RouteHarness {
  url: string;
  manager: ScreencastManager;
  cdp: FakeCdp;
  close(): Promise<void>;
}

async function mountRoute(
  opts: { available?: boolean; attach?: boolean } = {},
): Promise<RouteHarness> {
  const cdp = fakeCdpSession();
  const manager = createScreencastManager();
  if (opts.attach !== false) manager.attach(cdp.session);
  const available = opts.available ?? opts.attach !== false;
  const server: Server = createHttpServer((req, res) => {
    handleScreencastRequest(req, res, { manager, available });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}${ROUTE.screencast}`,
    manager,
    cdp,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The manager logs one JSON line per lifecycle event on stdout.
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the guest's streaming route wires a socket to the session's frame source", () => {
  it("aViewerGetsTheFramesAndLeavingIsWhatStopsTheCdpScreencast", async () => {
    const route = await mountRoute();
    const viewer = new AbortController();
    try {
      const res = await fetch(route.url, {
        headers: { accept: "text/event-stream" },
        signal: viewer.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toBe("no-store");

      await waitFor("the upstream CDP screencast to start", () =>
        route.cdp.sent.includes("Page.startScreencast"),
      );
      expect(route.manager.subscriberCount).toBe(1);

      const frames: ScreencastFrame[] = [];
      const pump = (async () => {
        for await (const frame of readScreencastFrames(res.body as AsyncIterable<Uint8Array>)) {
          frames.push(frame);
          if (frames.length === 2) return;
        }
      })();
      route.cdp.emit(cdpFrame("QUJD"));
      route.cdp.emit(cdpFrame("REVG"));
      await pump;

      expect(frames.map((f) => f.data)).toEqual(["QUJD", "REVG"]);
      expect(frames[0]).toMatchObject({ seq: 0, width: 800, height: 600 });
      expect(frames[1]?.seq).toBe(1);
      // The parser dispatches on the event name.
      expect(SCREENCAST_FRAME_EVENT).toBe("frame");

      // The socket closing is the stop command: nothing sends one.
      viewer.abort();
      await waitFor(
        "the guest to notice the viewer left",
        () => route.manager.subscriberCount === 0,
      );
      await waitFor("Page.stopScreencast", () => route.cdp.sent.includes("Page.stopScreencast"));
      expect(route.manager.isStreaming).toBe(false);
      expect(route.cdp.listenerCount()).toBe(0);
    } finally {
      viewer.abort();
      await route.close();
    }
  }, 20_000);

  it("twoTabsCostOneUpstreamAndOnlyTheSecondLeaverStopsIt", async () => {
    const route = await mountRoute();
    const first = new AbortController();
    const second = new AbortController();
    try {
      const open = async (signal: AbortSignal): Promise<Response> =>
        fetch(route.url, { headers: { accept: "text/event-stream" }, signal });
      const a = await open(first.signal);
      const b = await open(second.signal);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);

      await waitFor("both viewers to be counted", () => route.manager.subscriberCount === 2);
      expect(route.cdp.sent.filter((m) => m === "Page.startScreencast")).toHaveLength(1);

      first.abort();
      await waitFor("the first viewer to drop", () => route.manager.subscriberCount === 1);
      expect(route.cdp.sent).not.toContain("Page.stopScreencast");
      expect(route.manager.isStreaming).toBe(true);

      second.abort();
      await waitFor("the last viewer to drop", () => route.manager.subscriberCount === 0);
      await waitFor("Page.stopScreencast", () => route.cdp.sent.includes("Page.stopScreencast"));
    } finally {
      first.abort();
      second.abort();
      await route.close();
    }
  }, 20_000);

  it("aSessionWithNoBrowserRefusesRatherThanHoldingAStreamItCanNeverFill", async () => {
    const route = await mountRoute({ attach: false });
    try {
      const res = await fetch(route.url, { headers: { accept: "text/event-stream" } });
      expect(res.status).toBe(410);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect((await res.json()) as { error?: string }).toMatchObject({
        error: expect.stringContaining("no browser"),
      });
      expect(route.manager.subscriberCount).toBe(0);
      expect(route.manager.isStreaming).toBe(false);
    } finally {
      await route.close();
    }
  }, 20_000);
});

// A loopback socket does not report back-pressure on demand: the kernel takes
// hundreds of kilobytes first.
interface FakeTransport {
  res: ServerResponse;
  writes: string[];
  congest(): void;
  drain(): void;
}

function fakeTransport(): FakeTransport {
  const emitter = new EventEmitter();
  const writes: string[] = [];
  let accepting = true;
  const res = Object.assign(emitter, {
    writeHead: (): void => {},
    flushHeaders: (): void => {},
    end: (): void => {},
    write: (chunk: string): boolean => {
      writes.push(chunk);
      return accepting;
    },
  }) as unknown as ServerResponse;
  return {
    res,
    writes,
    congest: () => {
      accepting = false;
    },
    drain: () => {
      accepting = true;
      emitter.emit("drain");
    },
  };
}

const fakeRequest = (): IncomingMessage =>
  ({ socket: { setNoDelay: (): void => {} } }) as unknown as IncomingMessage;

describe("a host that stops reading costs the guest frames, never memory", () => {
  it("stopsWritingUntilDrainInsteadOfBufferingFramesInsideTheVm", () => {
    // `res.write` always accepts the chunk; its return value is the only notice
    // that the bytes went into this process's memory instead of onto the wire.
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);
    const transport = fakeTransport();
    handleScreencastRequest(fakeRequest(), transport.res, { manager, available: true });
    expect(manager.subscriberCount).toBe(1);

    cdp.emit(cdpFrame("QUJD"));
    expect(transport.writes).toHaveLength(1);

    // The write that reports the congestion is itself already sent, so this frame
    // is the last one written.
    transport.congest();
    cdp.emit(cdpFrame("REVG"));
    expect(transport.writes).toHaveLength(2);

    for (let i = 0; i < 20; i++) cdp.emit(cdpFrame(`ZHJvcHBlZC${i}`));
    expect(transport.writes).toHaveLength(2);

    transport.drain();
    cdp.emit(cdpFrame("TElWRQ=="));
    expect(transport.writes).toHaveLength(3);
    expect(transport.writes[2]).toContain("TElWRQ==");
  });
});

const reason = existsSync(distEntry) ? null : `no built dist/ at ${distEntry} — run \`pnpm build\``;

describe.runIf(reason !== null)("the guest screencast route is not testable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("the shipped daemon routes /screencast", () => {
  it("aBrowserlessSessionRefusesTheStreamAndStaysHealthyAndShutsDownClean", async () => {
    const bundleDir = freshDir("attest-guest-screencast-bundle-");
    generateContractBundleInto(bundleDir, freshDir("attest-guest-screencast-src-"));
    const port = await freePort();
    const descriptorPath = join(freshDir("attest-guest-screencast-descriptor-"), "session.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        protocolVersion: SESSION_PROTOCOL_VERSION,
        sessionId: "guest-screencast-route",
        port,
        bundleDir,
        artifactsDir: freshDir("attest-guest-screencast-artifacts-"),
        env: {},
        secretNames: [],
        requestToken: TEST_REQUEST_TOKEN,
        helloProof: "2".repeat(64),
      }),
    );

    const child = spawn(process.execPath, [distEntry, descriptorPath], { stdio: "pipe" });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (child.exitCode !== null) throw new Error(`daemon exited early: ${stderr}`);
        try {
          const hello = await fetch(`http://127.0.0.1:${port}${ROUTE.hello}`, { headers: AUTH });
          if (hello.status === 200) {
            const body = (await hello.json()) as { protocolVersion?: number };
            expect(body.protocolVersion).toBe(SESSION_PROTOCOL_VERSION);
            break;
          }
        } catch {
          // Not listening yet.
        }
        if (Date.now() > deadline) throw new Error(`daemon never answered ${ROUTE.hello}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const res = await fetch(`http://127.0.0.1:${port}${ROUTE.screencast}`, {
        headers: { accept: "text/event-stream", ...AUTH },
      });
      expect(res.status).toBe(410);
      expect((await res.json()) as { error?: string }).toMatchObject({
        error: expect.stringContaining("no browser"),
      });

      const stillHealthy = await fetch(`http://127.0.0.1:${port}${ROUTE.hello}`, {
        headers: AUTH,
      });
      expect(stillHealthy.status).toBe(200);
      await stillHealthy.body?.cancel();

      const bye = await fetch(`http://127.0.0.1:${port}${ROUTE.shutdown}`, {
        method: "POST",
        headers: AUTH,
      });
      expect(bye.status).toBe(200);
      await bye.body?.cancel();
      const exited = await Promise.race([
        new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 15_000)),
      ]);
      expect(exited, `daemon did not exit after /shutdown: ${stderr}`).not.toBe("timeout");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 60_000);
});
