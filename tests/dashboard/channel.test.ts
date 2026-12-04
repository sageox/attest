import { describe, expect, it } from "vitest";

import type { RunEvent } from "../../src/contracts/events.js";
import { parseRunEvent } from "../../src/contracts/events.js";
import { createRunEventChannel } from "../../src/dashboard/index.js";

function event(seq: number, body: Record<string, unknown>): RunEvent {
  return parseRunEvent({
    seq,
    ts: new Date(Date.UTC(2026, 7, 25, 12, 0, seq)).toISOString(),
    ...body,
  });
}

const started = (seq: number): RunEvent =>
  event(seq, {
    kind: "run-started",
    runId: "run-abc",
    features: [],
    network: { allowHosts: [], enforced: true, unrestricted: false },
  });

const step = (seq: number): RunEvent =>
  event(seq, {
    kind: "step-finished",
    scenarioInstanceId: "checkout-i0",
    status: "passed",
    durationMs: 3,
  });

const finished = (seq: number): RunEvent =>
  event(seq, { kind: "run-finished", finalizeStatus: "passed", durationMs: 9 });

describe("the replay→live handoff", () => {
  it("deliversEveryEventAfterTheCursorExactlyOnce", () => {
    const { channel, publish } = createRunEventChannel();
    publish(started(1));
    publish(step(2));
    publish(step(3));

    const seen: number[] = [];
    channel.subscribeFrom(1, (e) => seen.push(e.seq));
    expect(seen).toEqual([2, 3]);
    publish(step(4));
    expect(seen).toEqual([2, 3, 4]);
  });

  it("aCursorOfZeroIsTheFullHistory", () => {
    const { channel, publish } = createRunEventChannel();
    publish(started(1));
    publish(step(2));
    const seen: number[] = [];
    channel.subscribeFrom(0, (e) => seen.push(e.seq));
    expect(seen).toEqual([1, 2]);
  });

  it("aCursorAtOrBeyondTheHeadReplaysNothingAndStillGoesLive", () => {
    const { channel, publish } = createRunEventChannel();
    publish(started(1));
    const seen: number[] = [];
    channel.subscribeFrom(99, (e) => seen.push(e.seq));
    expect(seen).toEqual([]);
    publish(step(2));
    expect(seen).toEqual([2]);
  });

  it("unsubscribingStopsDeliveryAndIsIdempotent", () => {
    const { channel, publish } = createRunEventChannel();
    const seen: number[] = [];
    const off = channel.subscribeFrom(0, (e) => seen.push(e.seq));
    publish(started(1));
    off();
    off();
    publish(step(2));
    expect(seen).toEqual([1]);
  });

  it("theTerminalEventFlipsTerminatedSoALateConnectKnowsToClose", () => {
    const { channel, publish } = createRunEventChannel();
    publish(started(1));
    expect(channel.terminated).toBe(false);
    publish(finished(2));
    expect(channel.terminated).toBe(true);
    const seen: number[] = [];
    channel.subscribeFrom(0, (e) => seen.push(e.seq));
    expect(seen).toEqual([1, 2]);
  });
});

describe("the channel cannot leak back into the run", () => {
  it("theReadHandleExposesNoWayToPublish", () => {
    const { channel } = createRunEventChannel();
    // Checked at runtime, not only in the type, so a cast gives a route
    // handler no way to append.
    expect((channel as unknown as { publish?: unknown }).publish).toBeUndefined();
    expect(Object.isFrozen(channel)).toBe(true);
    expect(
      (channel as unknown as { subscribeFrom: unknown; history: unknown }).history,
    ).toBeDefined();
  });

  it("aListenerThatThrowsCostsItselfNothingElse", () => {
    const { channel, publish } = createRunEventChannel();
    const survivor: number[] = [];
    channel.subscribeFrom(0, () => {
      throw new Error("this subscriber's socket died mid-write");
    });
    channel.subscribeFrom(0, (e) => survivor.push(e.seq));
    expect(() => publish(started(1))).not.toThrow();
    expect(survivor).toEqual([1]);
    expect(channel.history.map((e) => e.seq)).toEqual([1]);
  });

  it("aNonAdvancingSeqIsDroppedRatherThanCorruptingEveryCursor", () => {
    const { channel, publish } = createRunEventChannel();
    publish(started(1));
    publish(step(2));
    // A live SSE client's Last-Event-ID is the last seq it was handed, so the
    // duplicate must be refused for listeners as well as for history.
    const delivered: number[] = [];
    channel.subscribeFrom(0, (e) => delivered.push(e.seq));
    expect(delivered).toEqual([1, 2]);
    publish(step(2));
    publish(step(1));
    expect(delivered).toEqual([1, 2]);
    expect(channel.history.map((e) => e.seq)).toEqual([1, 2]);
  });
});
