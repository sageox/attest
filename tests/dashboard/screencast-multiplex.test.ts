import { describe, expect, it } from "vitest";

import {
  ScreencastMultiplex,
  type ScreencastViewer,
  type ScreencastViewerEvent,
  screencastViewerEventText,
} from "../../src/dashboard/screencast.js";
import type { ScreencastFrame } from "../../src/runtime/daemon.js";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function frame(seq: number): ScreencastFrame {
  return {
    ts: `2026-08-26T00:00:${String(seq).padStart(2, "0")}.000Z`,
    seq,
    data: `f${seq}`,
    width: 800,
    height: 600,
  };
}

// Pass the multiplexer's abort signal to make the body reject mid-iteration on
// abort, as a real held-open fetch does. Teardown-ordering cases need it.
function pushableUpstream(signal?: AbortSignal): {
  stream: AsyncIterable<ScreencastFrame>;
  push(frame: ScreencastFrame): void;
  end(): void;
} {
  const queued: ScreencastFrame[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  signal?.addEventListener("abort", () => {
    wake?.();
    wake = null;
  });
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
          if (signal?.aborted === true) throw new Error("upstream aborted");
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

interface FakeViewer extends ScreencastViewer {
  events: ScreencastViewerEvent[];
  seqs(): number[];
  ended: boolean;
  // False models a socket over its high-water mark. Like `res.write`, it still
  // accepts the chunk, so exactly one event lands per congestion episode and
  // re-sending it would duplicate a frame.
  accepting: boolean;
}

function fakeViewer(): FakeViewer {
  const viewer: FakeViewer = {
    events: [],
    ended: false,
    accepting: true,
    seqs: () => viewer.events.flatMap((e) => (e.kind === "frame" ? [e.frame.seq] : [])),
    deliver: (event) => {
      viewer.events.push(event);
      return viewer.accepting;
    },
    end: () => {
      viewer.ended = true;
    },
  };
  return viewer;
}

describe("the screencast multiplexer holds one upstream per session", () => {
  it("opensOnceForManyViewersAndAbortsOnlyWhenTheLastOneLeaves", async () => {
    const upstream = pushableUpstream();
    const signals: AbortSignal[] = [];
    let opens = 0;
    const mux = new ScreencastMultiplex({
      open: async (_sid, signal) => {
        opens += 1;
        signals.push(signal);
        return upstream.stream;
      },
    });

    const a = fakeViewer();
    const b = fakeViewer();
    // Subscribing together is the point: both find no session, and both would open
    // one if the in-flight open were not shared.
    const [handleA, handleB] = await Promise.all([mux.subscribe("s1", a), mux.subscribe("s1", b)]);
    expect(handleA).not.toBeNull();
    expect(handleB).not.toBeNull();
    expect(opens).toBe(1);
    expect(mux.viewerCount("s1")).toBe(2);

    upstream.push(frame(0));
    await settle();
    expect(a.seqs()).toEqual([0]);
    expect(b.seqs()).toEqual([0]);

    const c = fakeViewer();
    const handleC = await mux.subscribe("s1", c);
    expect(opens).toBe(1);
    upstream.push(frame(1));
    await settle();
    expect(c.seqs()).toEqual([1]);

    handleA?.close();
    handleB?.close();
    expect(signals[0]?.aborted).toBe(false);
    expect(mux.hasUpstream("s1")).toBe(true);
    upstream.push(frame(2));
    await settle();
    expect(c.seqs()).toEqual([1, 2]);

    // Dropping the connection is what stops the guest's screencast. Nothing sends
    // a stop.
    handleC?.close();
    expect(signals[0]?.aborted).toBe(true);
    expect(mux.hasUpstream("s1")).toBe(false);
  });

  it("keepsSessionsApartAndReopensAFreshUpstreamForALaterViewer", async () => {
    const perSession = new Map<string, ReturnType<typeof pushableUpstream>>();
    const opened: string[] = [];
    const mux = new ScreencastMultiplex({
      open: async (sid) => {
        opened.push(sid);
        const up = pushableUpstream();
        perSession.set(`${sid}#${opened.length}`, up);
        return up.stream;
      },
    });

    const one = fakeViewer();
    const two = fakeViewer();
    const handleOne = await mux.subscribe("s1", one);
    await mux.subscribe("s2", two);
    expect(opened).toEqual(["s1", "s2"]);

    perSession.get("s1#1")?.push(frame(5));
    await settle();
    expect(one.seqs()).toEqual([5]);
    expect(two.seqs()).toEqual([]);

    handleOne?.close();
    expect(mux.hasUpstream("s1")).toBe(false);
    const again = fakeViewer();
    await mux.subscribe("s1", again);
    expect(opened).toEqual(["s1", "s2", "s1"]);
    perSession.get("s1#3")?.push(frame(9));
    await settle();
    expect(again.seqs()).toEqual([9]);
  });

  it("aRetiredUpstreamNeverTearsDownTheSessionAReconnectingViewerJustOpened", async () => {
    // Aborting the upstream is what ends its iteration, so the retired pump's
    // teardown runs after the reloaded tab has installed a new session under the
    // same id. A teardown addressed by key alone would abort the successor.
    const streams: ReturnType<typeof pushableUpstream>[] = [];
    const mux = new ScreencastMultiplex({
      open: async (_sid, signal) => {
        const up = pushableUpstream(signal);
        streams.push(up);
        return up.stream;
      },
    });

    const first = fakeViewer();
    const handle = await mux.subscribe("s1", first);
    streams[0]?.push(frame(0));
    await settle();
    expect(first.seqs()).toEqual([0]);

    handle?.close();
    const second = fakeViewer();
    const reconnected = await mux.subscribe("s1", second);
    expect(reconnected).not.toBeNull();
    expect(streams).toHaveLength(2);

    // Let the retired upstream's rejection finish propagating.
    await settle();
    await settle();

    expect(second.ended).toBe(false);
    expect(mux.hasUpstream("s1")).toBe(true);
    expect(mux.viewerCount("s1")).toBe(1);
    streams[1]?.push(frame(1));
    await settle();
    expect(second.seqs()).toEqual([1]);
  });

  it("aViewerAbandoningAnUnsettledOpenAbortsItSoALaterViewerGetsAFreshOne", async () => {
    // The viewer is registered before the open is awaited, so a hangup during a
    // hung open must detach it, or the session stays wedged for every later viewer.
    const signals: AbortSignal[] = [];
    let opens = 0;
    const retry = pushableUpstream();
    const mux = new ScreencastMultiplex({
      open: (_sid, signal) => {
        opens += 1;
        signals.push(signal);
        if (opens === 1) return new Promise(() => {});
        return Promise.resolve(retry.stream);
      },
    });

    const abandoned = new AbortController();
    const gone = fakeViewer();
    const pending = mux.subscribe("s1", gone, abandoned.signal);
    await settle();
    expect(opens).toBe(1);

    abandoned.abort();
    await expect(pending).resolves.toBeNull();
    expect(signals[0]?.aborted).toBe(true);
    expect(mux.hasUpstream("s1")).toBe(false);
    expect(mux.viewerCount("s1")).toBe(0);

    const next = fakeViewer();
    const handle = await mux.subscribe("s1", next, new AbortController().signal);
    expect(opens).toBe(2);
    expect(handle).not.toBeNull();
    retry.push(frame(7));
    await settle();
    expect(next.seqs()).toEqual([7]);
    handle?.close();
  });
});

describe("the screencast multiplexer bounds what a slow viewer can cost", () => {
  it("dropsOldestOverTheCapAndTellsTheViewerHowManyFramesItLost", async () => {
    const upstream = pushableUpstream();
    const mux = new ScreencastMultiplex({
      open: async () => upstream.stream,
      maxQueuedFrames: 3,
    });
    const viewer = fakeViewer();
    const handle = await mux.subscribe("s1", viewer);

    viewer.accepting = false;
    for (let seq = 0; seq < 10; seq++) upstream.push(frame(seq));
    await settle();
    expect(viewer.seqs()).toEqual([0]);

    viewer.accepting = true;
    handle?.resume();

    // Frame 0 is not re-sent: it was delivered, congested or not. Seq 1-6 aged out
    // of the 3-frame cap.
    expect(viewer.seqs()).toEqual([0, 7, 8, 9]);
    expect(viewer.events[1]).toEqual({ kind: "dropped", frames: 6 });

    upstream.push(frame(10));
    await settle();
    expect(viewer.events.filter((e) => e.kind === "dropped")).toHaveLength(1);
    expect(viewer.seqs()).toEqual([0, 7, 8, 9, 10]);
  });

  it("neverSendsTwiceWhatMetAFullSocketNorCountsItAsLost", async () => {
    // A frame or gap marker written into a full socket was buffered by it, so
    // retrying either paints a stale frame or claims a gap that never happened.
    const upstream = pushableUpstream();
    const mux = new ScreencastMultiplex({
      open: async () => upstream.stream,
      maxQueuedFrames: 2,
    });
    const viewer = fakeViewer();
    const handle = await mux.subscribe("s1", viewer);

    viewer.accepting = false;
    for (let seq = 0; seq < 6; seq++) upstream.push(frame(seq));
    await settle();
    expect(viewer.seqs()).toEqual([0]);

    handle?.resume();
    expect(viewer.events[1]).toEqual({ kind: "dropped", frames: 3 });
    expect(viewer.seqs()).toEqual([0]);

    viewer.accepting = true;
    handle?.resume();
    expect(viewer.events.filter((e) => e.kind === "dropped")).toEqual([
      { kind: "dropped", frames: 3 },
    ]);
    expect(viewer.seqs()).toEqual([0, 4, 5]);
  });

  it("keepsTheFrameAndTheGapThatATransportThrewAwayForTheNextAttempt", async () => {
    // A transport that throws delivered nothing: the frame stays at the head of
    // the queue, and a gap announcement that threw is made again.
    const upstream = pushableUpstream();
    const mux = new ScreencastMultiplex({
      open: async () => upstream.stream,
      maxQueuedFrames: 2,
    });
    const viewer = fakeViewer();
    let throwOnce = true;
    const take = viewer.deliver;
    viewer.deliver = (event) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("write after end");
      }
      return take(event);
    };
    const handle = await mux.subscribe("s1", viewer);

    for (let seq = 0; seq < 6; seq++) upstream.push(frame(seq));
    await settle();
    expect(viewer.events).toEqual([]);
    expect(throwOnce).toBe(false);

    handle?.resume();
    expect(viewer.events[0]).toEqual({ kind: "dropped", frames: 4 });
    expect(viewer.seqs()).toEqual([4, 5]);
    expect(viewer.events.filter((e) => e.kind === "dropped")).toHaveLength(1);
  });

  it("reAnnouncesAGapWhoseMarkerThrewRatherThanSwallowingIt", async () => {
    const upstream = pushableUpstream();
    const mux = new ScreencastMultiplex({
      open: async () => upstream.stream,
      maxQueuedFrames: 2,
    });
    const viewer = fakeViewer();
    let throwOnMarker = true;
    const take = viewer.deliver;
    viewer.deliver = (event) => {
      if (event.kind === "dropped" && throwOnMarker) {
        throwOnMarker = false;
        throw new Error("write after end");
      }
      return take(event);
    };
    const handle = await mux.subscribe("s1", viewer);

    viewer.accepting = false;
    for (let seq = 0; seq < 6; seq++) upstream.push(frame(seq));
    await settle();
    expect(viewer.seqs()).toEqual([0]);

    viewer.accepting = true;
    handle?.resume();
    expect(throwOnMarker).toBe(false);
    expect(viewer.seqs()).toEqual([0]);

    handle?.resume();
    expect(viewer.events[1]).toEqual({ kind: "dropped", frames: 3 });
    expect(viewer.seqs()).toEqual([0, 4, 5]);
    expect(viewer.events.filter((e) => e.kind === "dropped")).toHaveLength(1);
  });

  it("aStalledViewerNeverBlocksTheRunOrAnotherViewer", async () => {
    const upstream = pushableUpstream();
    let drained = 0;
    const mux = new ScreencastMultiplex({
      open: async () => upstream.stream,
      maxQueuedFrames: 2,
    });
    const stalled = fakeViewer();
    stalled.accepting = false;
    const healthy = fakeViewer();
    await mux.subscribe("s1", stalled);
    await mux.subscribe("s1", healthy);

    // If the multiplexer awaited a viewer, this loop would never finish.
    for (let seq = 0; seq < 50; seq++) {
      upstream.push(frame(seq));
      drained += 1;
    }
    await settle();
    expect(drained).toBe(50);
    expect(healthy.seqs()).toHaveLength(50);
    expect(healthy.events.some((e) => e.kind === "dropped")).toBe(false);
    expect(stalled.seqs()).toEqual([0]);

    const thrower = fakeViewer();
    thrower.deliver = () => {
      throw new Error("write after end");
    };
    await mux.subscribe("s1", thrower);
    upstream.push(frame(50));
    await settle();
    expect(healthy.seqs()).toHaveLength(51);
  });
});

describe("the screencast multiplexer answers honestly when there is nothing to watch", () => {
  it("resolvesNullSoTheRouteCanStillSendAStatusCode", async () => {
    const mux = new ScreencastMultiplex({ open: async () => null });
    const viewer = fakeViewer();
    await expect(mux.subscribe("s1", viewer)).resolves.toBeNull();
    expect(mux.hasUpstream("s1")).toBe(false);
    expect(mux.viewerCount("s1")).toBe(0);
  });

  it("containsAnAdapterThatThrowsWhereItPromisedNull", async () => {
    const mux = new ScreencastMultiplex({
      open: async () => {
        throw new Error("daemon gone");
      },
    });
    await expect(mux.subscribe("s1", fakeViewer())).resolves.toBeNull();
    expect(mux.hasUpstream("s1")).toBe(false);
  });

  it("endsEveryViewerWhenTheUpstreamStopsSoABrowserRetryGetsAFreshAnswer", async () => {
    const upstream = pushableUpstream();
    const mux = new ScreencastMultiplex({ open: async () => upstream.stream });
    const a = fakeViewer();
    const b = fakeViewer();
    await mux.subscribe("s1", a);
    await mux.subscribe("s1", b);

    upstream.end();
    await settle();
    expect(a.ended).toBe(true);
    expect(b.ended).toBe(true);
    expect(mux.hasUpstream("s1")).toBe(false);
  });

  it("closeAllDropsEveryUpstreamSoServerShutdownDoesNotWaitOnAStreamThatNeverEnds", async () => {
    const signals: AbortSignal[] = [];
    const mux = new ScreencastMultiplex({
      open: async (_sid, signal) => {
        signals.push(signal);
        return pushableUpstream().stream;
      },
    });
    const a = fakeViewer();
    const b = fakeViewer();
    await mux.subscribe("s1", a);
    await mux.subscribe("s2", b);

    mux.closeAll();
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(a.ended).toBe(true);
    expect(b.ended).toBe(true);
    expect(mux.hasUpstream("s1")).toBe(false);
    expect(mux.hasUpstream("s2")).toBe(false);
  });
});

describe("the viewer wire text is what an EventSource dispatches on", () => {
  it("namesTheEventsTheSpaListensForAndKeepsEachFrameToOneDataLine", () => {
    // The SPA listens with `addEventListener("frame", ...)`, so a rename here is a
    // stream that connects and never paints.
    const text = screencastViewerEventText({ kind: "frame", frame: frame(3) });
    expect(text).toContain("event: frame\n");
    expect(text.endsWith("\n\n")).toBe(true);
    expect(text.split("\n").filter((l) => l.startsWith("data: "))).toHaveLength(1);
    const [, payload] = /data: (.*)\n\n$/.exec(text) as RegExpExecArray;
    expect(JSON.parse(payload as string)).toEqual(frame(3));

    const dropped = screencastViewerEventText({ kind: "dropped", frames: 4 });
    expect(dropped).toContain("event: dropped\n");
    expect(dropped.endsWith("\n\n")).toBe(true);
    expect(dropped.split("\n").filter((l) => l.startsWith("data: "))).toHaveLength(1);
    const [, droppedPayload] = /data: (.*)\n\n$/.exec(dropped) as RegExpExecArray;
    expect(JSON.parse(droppedPayload as string)).toEqual({ frames: 4 });
  });
});
