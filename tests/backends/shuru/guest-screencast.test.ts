import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createScreencastManager } from "../../../src/backends/shuru/guest/screencast.js";
import type { GuestCdpSession } from "../../../src/backends/shuru/guest/stagehand-launch.js";
import type { ScreencastFrame } from "../../../src/runtime/daemon.js";
import { cdpFrame, fakeCdpSession } from "./fake-cdp.js";

// The manager logs one JSON line per lifecycle event on stdout.
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Let the manager's `void`-ed async lifecycle work settle. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("the guest screencast manager ref-counts CDP against its viewers", () => {
  it("startsOnTheFirstSubscriberAndStopsOnlyWhenTheLastOneLeaves", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    expect(cdp.sent).toEqual([]);
    expect(manager.isStreaming).toBe(false);

    const first = manager.subscribe(() => {});
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);
    expect(manager.isStreaming).toBe(true);
    expect(manager.subscriberCount).toBe(1);
    // JPEG: the dashboard renders `data:image/jpeg;base64,…` straight into an `<img>`.
    expect(cdp.lastParams.get("Page.startScreencast")).toMatchObject({ format: "jpeg" });

    const second = manager.subscribe(() => {});
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);
    expect(manager.subscriberCount).toBe(2);

    first.unsubscribe();
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);
    expect(manager.isStreaming).toBe(true);

    second.unsubscribe();
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.stopScreencast"]);
    expect(manager.isStreaming).toBe(false);
    expect(manager.subscriberCount).toBe(0);
  });

  it("viewerChurnNeverDoubleStartsAndLeavesNoListenerBehind", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    for (let i = 0; i < 3; i++) {
      const sub = manager.subscribe(() => {});
      await settle();
      sub.unsubscribe();
      await settle();
    }
    expect(cdp.sent).toEqual([
      "Page.startScreencast",
      "Page.stopScreencast",
      "Page.startScreencast",
      "Page.stopScreencast",
      "Page.startScreencast",
      "Page.stopScreencast",
    ]);
    expect(cdp.listenerCount()).toBe(0);

    // Overlapping churn: the count never reaches zero, so CDP must not cycle.
    const a = manager.subscribe(() => {});
    await settle();
    const b = manager.subscribe(() => {});
    await settle();
    a.unsubscribe();
    await settle();
    expect(cdp.sent.slice(6)).toEqual(["Page.startScreencast"]);
    b.unsubscribe();
    await settle();
    expect(cdp.sent.slice(6)).toEqual(["Page.startScreencast", "Page.stopScreencast"]);
  });

  it("unsubscribeIsIdempotentSoADoubleCloseCannotStopAnotherViewersStream", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const first = manager.subscribe(() => {});
    const second = manager.subscribe(() => {});
    await settle();

    // A transport that fires both `close` and `error` releases twice.
    first.unsubscribe();
    first.unsubscribe();
    await settle();
    expect(manager.subscriberCount).toBe(1);
    expect(manager.isStreaming).toBe(true);
    expect(cdp.sent).toEqual(["Page.startScreencast"]);

    second.unsubscribe();
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.stopScreencast"]);
  });

  it("acksEveryFrameBeforeFanningItOutToEverySubscriber", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const seen: ScreencastFrame[] = [];
    // Recorded from inside the fan-out: CDP stops sending when an ack is overdue,
    // so the ack must be issued before any subscriber is touched.
    let sentAtFirstDelivery: string[] = [];
    manager.subscribe((frame) => {
      if (sentAtFirstDelivery.length === 0) sentAtFirstDelivery = [...cdp.sent];
      seen.push(frame);
    });
    const otherSeen: ScreencastFrame[] = [];
    manager.subscribe((frame) => otherSeen.push(frame));
    await settle();

    cdp.emit(cdpFrame("Zm9v"));
    expect(sentAtFirstDelivery).toContain("Page.screencastFrameAck");

    expect(seen).toHaveLength(1);
    expect(otherSeen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ data: "Zm9v", seq: 0, width: 800, height: 600 });
    expect(typeof seen[0]?.ts).toBe("string");

    cdp.emit(cdpFrame("YmFy"));
    expect(seen.map((f) => f.seq)).toEqual([0, 1]);
    expect(seen[1]?.data).toBe("YmFy");
  });

  it("dropsAMalformedCdpEventWithoutStoppingTheAckPump", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);
    const seen: ScreencastFrame[] = [];
    manager.subscribe((frame) => seen.push(frame));
    await settle();

    // Throwing on any of these would take down the ack pump, and CDP goes silent
    // after a missing ack.
    cdp.emit(undefined);
    cdp.emit({});
    cdp.emit({ data: "AQID" }); // no sessionId — nothing to ack
    cdp.emit({ sessionId: 1 }); // no data — nothing to render
    expect(seen).toEqual([]);

    cdp.emit(cdpFrame());
    expect(seen).toHaveLength(1);
    expect(seen[0]?.seq).toBe(0);
  });

  it("aThrowingSubscriberCostsOnlyItselfTheFrame", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    manager.subscribe(() => {
      throw new Error("socket closed");
    });
    const healthy: ScreencastFrame[] = [];
    manager.subscribe((frame) => healthy.push(frame));
    await settle();

    expect(() => cdp.emit(cdpFrame())).not.toThrow();
    expect(healthy).toHaveLength(1);
  });

  it("aStoppedStreamsFrameNeverReachesAViewerEvenWithNoOffToUnhookWith", async () => {
    // `GuestCdpSession.off` is optional, so the handler stays registered after the stop.
    const cdp = fakeCdpSession({ off: false });
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const seen: ScreencastFrame[] = [];
    const sub = manager.subscribe((frame) => seen.push(frame));
    await settle();
    cdp.emit(cdpFrame());
    expect(seen).toHaveLength(1);

    sub.unsubscribe();
    await settle();
    expect(cdp.sent).toContain("Page.stopScreencast");
    expect(cdp.listenerCount()).toBe(1);
    cdp.emit(cdpFrame("bGF0ZQ=="));
    expect(seen).toHaveLength(1);

    const next: ScreencastFrame[] = [];
    manager.subscribe((frame) => next.push(frame));
    await settle();
    cdp.emit(cdpFrame("bmV4dA=="));
    expect(next.map((f) => f.data)).toEqual(["bmV4dA=="]);
  });

  it("aFailedStartRollsBackSoTheNextViewerRetriesInsteadOfWaitingForever", async () => {
    const cdp = fakeCdpSession({ failStart: true });
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const sub = manager.subscribe(() => {});
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);
    expect(manager.isStreaming).toBe(false);
    expect(cdp.listenerCount()).toBe(0);
    expect(manager.subscriberCount).toBe(1);
    sub.unsubscribe();
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);

    manager.subscribe(() => {});
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.startScreencast"]);
  });

  it("aSecondViewerRetriesAFailedStartEvenThoughTheFirstNeverLeft", async () => {
    // A failed start leaves its subscriber in the set, so the count never returns
    // to 0 and a gate on "the set was empty" would never retry.
    const cdp = fakeCdpSession({ failStart: true });
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const stuck = manager.subscribe(() => {});
    await settle();
    expect(manager.isStreaming).toBe(false);
    expect(manager.subscriberCount).toBe(1);

    cdp.failStart = false;
    const seen: ScreencastFrame[] = [];
    manager.subscribe((frame) => seen.push(frame));
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.startScreencast"]);
    expect(manager.isStreaming).toBe(true);

    manager.subscribe(() => {});
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.startScreencast"]);
    expect(cdp.listenerCount()).toBe(1);

    cdp.emit(cdpFrame("cmVjb3ZlcmVk"));
    expect(seen.map((f) => f.data)).toEqual(["cmVjb3ZlcmVk"]);
    stuck.unsubscribe();
  });

  it("logsTheMalformedFrameDropOnceSoTheWedgeIsVisibleWithoutFloodingStdout", async () => {
    // The drop returns before the ack and CDP sends nothing after an unacked
    // frame, so the daemon log is the only place the wedge shows.
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);
    manager.subscribe(() => {});
    await settle();

    const write = process.stdout.write as unknown as ReturnType<typeof vi.fn>;
    const dropLines = (): unknown[] =>
      write.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((line: string) => line.includes("screencast_frame_dropped"))
        .map((line: string) => JSON.parse(line) as unknown);

    expect(dropLines()).toHaveLength(0);
    cdp.emit({ data: "AQID" }); // no sessionId — cannot be acked
    expect(dropLines()).toHaveLength(1);
    expect(dropLines()[0]).toMatchObject({
      event: "screencast_frame_dropped",
      reason: "malformed frame event",
      sessionIdType: "undefined",
    });

    for (let i = 0; i < 100; i++) cdp.emit({});
    expect(dropLines()).toHaveLength(1);
  });

  it("aSupersededStartsFailureNeverGoesBackAndKillsTheStreamItsSuccessorStarted", async () => {
    // CDP may settle the first start after the second has succeeded. The failure
    // of a superseded start must not roll back the live handler.
    const cdp = fakeCdpSession({ deferStarts: true });
    const manager = createScreencastManager();
    manager.attach(cdp.session);

    const leaving = manager.subscribe(() => {});
    await settle();
    expect(cdp.starts).toHaveLength(1);

    leaving.unsubscribe();
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast", "Page.stopScreencast"]);

    const seen: ScreencastFrame[] = [];
    manager.subscribe((frame) => seen.push(frame));
    await settle();
    expect(cdp.starts).toHaveLength(2);

    // CDP answers oldest last.
    cdp.starts[1]?.resolve();
    cdp.starts[0]?.reject(new Error("Target closed"));
    await settle();

    expect(manager.isStreaming).toBe(true);
    expect(manager.subscriberCount).toBe(1);
    expect(cdp.listenerCount()).toBe(1);
    cdp.emit(cdpFrame("bGl2ZQ=="));
    expect(seen.map((f) => f.data)).toEqual(["bGl2ZQ=="]);
    expect(cdp.sent).toContain("Page.screencastFrameAck");
  });

  it("subscribingBeforeAttachStartsTheStreamTheMomentTheBrowserArrives", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();

    const seen: ScreencastFrame[] = [];
    manager.subscribe((frame) => seen.push(frame));
    await settle();
    expect(cdp.sent).toEqual([]);
    expect(manager.isStreaming).toBe(false);

    manager.attach(cdp.session);
    await settle();
    expect(cdp.sent).toEqual(["Page.startScreencast"]);
    cdp.emit(cdpFrame());
    expect(seen).toHaveLength(1);
  });

  it("detachStopsTheStreamAndResetsTheSequenceForTheNextBrowser", async () => {
    const cdp = fakeCdpSession();
    const manager = createScreencastManager();
    manager.attach(cdp.session);
    const seen: ScreencastFrame[] = [];
    manager.subscribe((frame) => seen.push(frame));
    await settle();
    cdp.emit(cdpFrame());
    expect(seen[0]?.seq).toBe(0);

    await manager.detach();
    expect(cdp.sent).toContain("Page.stopScreencast");
    expect(manager.isStreaming).toBe(false);
    expect(cdp.listenerCount()).toBe(0);

    await expect(manager.detach()).resolves.toBeUndefined();
  });

  it("survivesASessionThatCannotSendAtAll", async () => {
    // `send` is optional on GuestCdpSession.
    const listeners = new Set<(p: unknown) => void>();
    const sendless = {
      on(event: string, handler: (params: never) => void): void {
        if (event === "Page.screencastFrame") listeners.add(handler as (p: unknown) => void);
      },
    } as unknown as GuestCdpSession;
    const manager = createScreencastManager();
    manager.attach(sendless);
    const sub = manager.subscribe(() => {});
    await settle();
    expect(manager.isStreaming).toBe(true);
    sub.unsubscribe();
    await expect(manager.detach()).resolves.toBeUndefined();
  });
});
