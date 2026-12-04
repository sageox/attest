import { once } from "node:events";
import { get } from "node:http";
import { type Socket, createConnection, createServer as createTcpServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  type DashboardServer,
  createRunEventChannel,
  startDashboardServer,
} from "../../src/dashboard/index.js";
import type { ScreencastFrame } from "../../src/runtime/daemon.js";
import type { OrchestratorSnapshot } from "../../src/runtime/index.js";
import { type SseFrame, getText, openSse } from "./sse-client.js";

const live: DashboardServer[] = [];
afterEach(async () => {
  for (const server of live.splice(0)) await server.close();
});

function emptySnapshot(): OrchestratorSnapshot {
  return {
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
  };
}

function frame(seq: number): ScreencastFrame {
  return { ts: "2026-08-26T00:00:00.000Z", seq, data: `frame-${seq}`, width: 800, height: 600 };
}

function pushableUpstream(): {
  stream: AsyncIterable<ScreencastFrame>;
  push(frame: ScreencastFrame): void;
  end(): void;
} {
  const queued: ScreencastFrame[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push: (f) => {
      queued.push(f);
      wake?.();
      wake = null;
    },
    end: () => {
      ended = true;
      wake?.();
      wake = null;
    },
    stream: {
      async *[Symbol.asyncIterator](): AsyncGenerator<ScreencastFrame> {
        for (;;) {
          while (queued.length > 0) yield queued.shift() as ScreencastFrame;
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
}

async function serve(
  screencast?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<AsyncIterable<ScreencastFrame> | null>,
  onError?: (err: Error) => void,
): Promise<DashboardServer> {
  const { channel } = createRunEventChannel();
  const server = await startDashboardServer({
    channel,
    snapshot: emptySnapshot,
    ...(screencast !== undefined ? { screencast } : {}),
    ...(onError !== undefined ? { onError } : {}),
  });
  live.push(server);
  return server;
}

const url = (server: DashboardServer, sid: string): string =>
  `http://127.0.0.1:${server.port}/v1/sessions/${sid}/_screencast`;

describe("the dashboard's live screencast route", () => {
  it("streamsFramesUnderTheEventNameTheSpaListensFor", async () => {
    const upstream = pushableUpstream();
    const opened: string[] = [];
    const server = await serve(async (sid) => {
      opened.push(sid);
      return upstream.stream;
    });

    const stream = await openSse(url(server, "sess-1"));
    expect(stream.status).toBe(200);
    // A browser fails an EventSource outright on any other MIME type.
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    expect(opened).toEqual(["sess-1"]);

    upstream.push(frame(0));
    upstream.push(frame(1));
    await stream.waitForFrames(2);

    expect(stream.frames.map((f) => f.event)).toEqual(["frame", "frame"]);
    expect(stream.frames.map((f) => f.data)).toEqual([frame(0), frame(1)]);

    stream.abort();
  });

  it("carriesTheSessionIdThroughEvenWhenItNeedsEscaping", async () => {
    const opened: string[] = [];
    const server = await serve(async (sid) => {
      opened.push(sid);
      return pushableUpstream().stream;
    });
    const stream = await openSse(`${url(server, "run%2Fweb%20a")}`);
    expect(stream.status).toBe(200);
    expect(opened).toEqual(["run/web a"]);
    stream.abort();
  });

  it("aMalformedEscapeInTheIdIsAnAnswerNotAnUncaughtExceptionThatEndsTheRun", async () => {
    // `decodeURIComponent` throws on `%zz`, and a throw out of a request listener
    // is an uncaughtException that would end the run.
    const opened: string[] = [];
    const server = await serve(async (sid) => {
      opened.push(sid);
      return pushableUpstream().stream;
    });

    const refused = await getText(url(server, "%zz"));
    expect(refused.status).toBe(410);
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: "GONE" } });
    expect(opened).toEqual([]);

    const after = await openSse(url(server, "sess-1"));
    expect(after.status).toBe(200);
    expect(opened).toEqual(["sess-1"]);
    after.abort();
  });

  it("answers410WhenTheSessionHasNoLiveViewSoThePaneSaysEndedInsteadOfSpinning", async () => {
    // The SPA treats 410 as final and retries any other status once a second.
    const server = await serve(async () => null);
    const refused = await getText(url(server, "sess-gone"));
    expect(refused.status).toBe(410);
    const body = JSON.parse(refused.body) as { error?: { code?: string } };
    expect(body.error?.code).toBe("GONE");
  });

  it("answers410WhenTheServerWasGivenNoFrameReaderAtAll", async () => {
    const server = await serve();
    const refused = await getText(url(server, "sess-1"));
    expect(refused.status).toBe(410);
    expect(refused.headers["content-type"]).toContain("application/json");
  });

  it("containsAReaderThatThrowsWhereItPromisedNull", async () => {
    const server = await serve(async () => {
      throw new Error("daemon gone");
    });
    const refused = await getText(url(server, "sess-1"));
    expect(refused.status).toBe(410);
  });

  it("opensOneUpstreamForTwoViewersAndDropsItWhenBothLeave", async () => {
    const upstream = pushableUpstream();
    let opens = 0;
    const signals: AbortSignal[] = [];
    const server = await serve(async (_sid, signal) => {
      opens += 1;
      signals.push(signal);
      return upstream.stream;
    });

    const one = await openSse(url(server, "sess-1"));
    const two = await openSse(url(server, "sess-1"));
    expect(opens).toBe(1);

    upstream.push(frame(0));
    await Promise.all([one.waitForFrames(1), two.waitForFrames(1)]);
    expect(one.frames[0]?.data).toEqual(frame(0));
    expect(two.frames[0]?.data).toEqual(frame(0));

    one.abort();
    upstream.push(frame(1));
    await two.waitForFrames(2);
    expect(signals[0]?.aborted).toBe(false);

    two.abort();
    await waitFor(() => signals[0]?.aborted === true);
  });

  it("endsTheViewersResponseWhenTheUpstreamStopsSoAReconnectGetsAFreshAnswer", async () => {
    const upstream = pushableUpstream();
    const server = await serve(async () => upstream.stream);
    const stream = await openSse(url(server, "sess-1"));
    upstream.push(frame(0));
    await stream.waitForFrames(1);

    upstream.end();
    await stream.ended;
    expect(stream.frames).toHaveLength(1);
  });

  it("aTabThatStoppedReadingLosesItsOwnFramesAndRepaintsOnceItsSocketDrains", async () => {
    // `res.write` answers false only when a real peer has stopped reading, so the
    // route's write/drain join needs the paused client below; a fake viewer cannot
    // reach it.
    const upstream = pushableUpstream();
    const server = await serve(async () => upstream.stream);

    const stuck = await openSse(url(server, "sess-1"), { paused: true });
    const reading = await openSse(url(server, "sess-1"));
    expect(stuck.status).toBe(200);
    expect(reading.status).toBe(200);

    // How many frames congest a stalled socket depends on the host (Linux
    // autotuning let a CI runner's loopback absorb 120 of these), so the count is
    // derived from the measured paused-loopback buffer: four buffers' worth congests
    // the socket, and twice the per-viewer cap after that must overflow the queue.
    const heavy = "A".repeat(FRAME_BYTES);
    const buffered = await pausedLoopbackCapacity(FRAME_BYTES);
    const total = Math.ceil((4 * buffered) / FRAME_BYTES) + 2 * VIEWER_QUEUE_CAP;
    for (let seq = 1; seq <= total; seq += 1) {
      upstream.push({ ...frame(seq), data: heavy });
      // One event-loop turn per frame, so the reading viewer keeps draining.
      await new Promise((resolve) => setImmediate(resolve));
    }

    upstream.push(frame(10_001));
    await waitFor(() => seqsOf(reading.frames).includes(10_001));

    stuck.resumeReading();
    upstream.push(frame(10_002));
    // Short of the suite's own timeout, so a frozen pane reports itself as a
    // pane that never repainted rather than as a hung test.
    await waitFor(() => seqsOf(stuck.frames).includes(10_002), 3_000);

    const precondition = `${total} frames of ${FRAME_BYTES} bytes against a ${buffered}-byte paused loopback buffer`;
    expect(
      stuck.frames.filter((f) => f.event === "dropped").length,
      `no dropped event after ${precondition}`,
    ).toBeGreaterThan(0);
    // Fewer than all: a transport that never reported congestion would have
    // buffered every frame. None twice: reading `false` as "refused" would repaint.
    const painted = seqsOf(stuck.frames);
    expect(painted.length, precondition).toBeLessThan(total);
    expect(new Set(painted).size).toBe(painted.length);

    stuck.abort();
    reading.abort();
  });

  it("aViewerThatGivesUpWhileTheUpstreamIsStillOpeningLeavesNothingScreencasting", async () => {
    // The viewer is registered before the open is awaited, so a hangup that lands
    // before `subscribe` resolves must still detach it.
    let releaseOpen: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    // One upstream per open: the raced pump stays parked on its generator, and a
    // shared queue would feed the retry's frames to it.
    const raced = pushableUpstream();
    const retry = pushableUpstream();
    const signals: AbortSignal[] = [];
    let opens = 0;
    const server = await serve(async (_sid, signal) => {
      opens += 1;
      signals.push(signal);
      if (opens > 1) return retry.stream;
      await gate;
      return raced.stream;
    });

    // Not `openSse`: the head is written only after `subscribe` resolves, so this
    // request never reaches a response callback.
    const req = get(url(server, "sess-1"), { headers: { accept: "text/event-stream" } });
    req.on("error", () => {
      // Hanging up on our own request is the point; the rejection is not.
    });
    await waitFor(() => opens === 1);
    req.destroy();
    // The gate must not open until the server has seen the hangup, or the response
    // closes after `subscribe` resolved, which is the ordinary path. A full round
    // trip on a second connection proves the close was delivered.
    await getText(`http://127.0.0.1:${server.port}/v1/pool`);
    await new Promise((resolve) => setImmediate(resolve));
    releaseOpen();

    await waitFor(() => signals[0]?.aborted === true, 3_000);

    const next = await openSse(url(server, "sess-1"));
    expect(opens).toBe(2);
    retry.push(frame(7));
    await next.waitForFrames(1);
    expect(next.frames[0]?.data).toEqual(frame(7));
    next.abort();
  });

  it("aViewerAbandoningAnOpenThatNeverSettlesStillAbortsItAndFreesTheSession", async () => {
    // A hung open resolves nothing, so the detach has to work before `subscribe`
    // resolves.
    const retry = pushableUpstream();
    const signals: AbortSignal[] = [];
    let opens = 0;
    const server = await serve((_sid, signal) => {
      opens += 1;
      signals.push(signal);
      if (opens === 1) return new Promise(() => {});
      return Promise.resolve(retry.stream);
    });

    const req = get(url(server, "sess-1"), { headers: { accept: "text/event-stream" } });
    req.on("error", () => {
      // Hanging up on our own request is the point; the rejection is not.
    });
    await waitFor(() => opens === 1);
    req.destroy();

    await waitFor(() => signals[0]?.aborted === true, 3_000);

    const next = await openSse(url(server, "sess-1"));
    expect(opens).toBe(2);
    retry.push(frame(7));
    await next.waitForFrames(1);
    expect(next.frames[0]?.data).toEqual(frame(7));
    next.abort();
  });

  it("dropsLiveStreamsOnServerCloseInsteadOfWaitingOnThem", async () => {
    const upstream = pushableUpstream();
    const signals: AbortSignal[] = [];
    const server = await serve(async (_sid, signal) => {
      signals.push(signal);
      return upstream.stream;
    });
    const stream = await openSse(url(server, "sess-1"));
    upstream.push(frame(0));
    await stream.waitForFrames(1);

    await server.close();
    live.splice(live.indexOf(server), 1);
    await stream.ended;
    expect(signals[0]?.aborted).toBe(true);
  });
});

// Mirrors MAX_QUEUED_FRAMES in src/dashboard/screencast.ts.
const VIEWER_QUEUE_CAP = 60;
const FRAME_BYTES = 64 * 1024;
/** A paused loopback that has not refused this much never will; stop and say so. */
const PROBE_LIMIT_BYTES = 512 * 1024 * 1024;

// Bytes a loopback TCP connection accepts while its reader reads nothing,
// measured on this host: what a stalled tab's socket swallows before `write`
// answers false. Yielding between writes lets the kernel move bytes across and
// autotune.
async function pausedLoopbackCapacity(chunkBytes: number): Promise<number> {
  const accepted: Socket[] = [];
  const server = createTcpServer({ pauseOnConnect: true }, (socket) => accepted.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("probe server did not bind");
  const writer = createConnection(address.port, "127.0.0.1");
  try {
    await once(writer, "connect");
    const chunk = Buffer.alloc(chunkBytes, 0x41);
    let written = 0;
    for (;;) {
      const accepting = writer.write(chunk);
      written += chunk.length;
      if (!accepting) return written;
      if (written > PROBE_LIMIT_BYTES)
        throw new Error(`a paused loopback accepted ${written} bytes without refusing any`);
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    writer.destroy();
    for (const socket of accepted) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function seqsOf(frames: SseFrame[]): number[] {
  return frames
    .filter((f) => f.event === "frame")
    .map((f) => (f.data as { seq?: number }).seq)
    .filter((seq): seq is number => seq !== undefined);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error("condition never became true");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
