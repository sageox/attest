import { describe, expect, it } from "vitest";

import type { RunEvent, RunEventBody } from "../../src/contracts/events.js";
import { RunEventEmitter } from "../../src/events/emitter.js";

// ADR-007 prefix invariant: the sink runs before the event is recorded, and an
// event it returns becomes the event of record.
describe("RunEventEmitter durability stage (ADR-007 prefix invariant)", () => {
  const clock = { now: () => Date.UTC(2026, 7, 24, 12, 0, 0) };

  it("aSinkAmendmentBecomesTheEventOfRecordForEveryLaterConsumer", () => {
    const emitter = new RunEventEmitter({
      clock,
      sink: (event) => {
        if (event.kind !== "run-finished") return undefined;
        return {
          ...event,
          diagnostics: [
            {
              severity: "warning",
              code: "attest.runner.journal-write-failed",
              message: "terminal append died",
            },
          ],
        } as RunEvent;
      },
    });
    const returned = emitter.emit({
      kind: "run-finished",
      finalizeStatus: "passed",
      durationMs: 0,
    });
    expect(emitter.events).toHaveLength(1);
    expect(emitter.events[0]).toBe(returned);
    expect((returned as Extract<RunEvent, { kind: "run-finished" }>).diagnostics?.[0]?.code).toBe(
      "attest.runner.journal-write-failed",
    );
  });

  it("anAmendmentCannotMoveTheEnvelopeTheStreamIsOrderedBy", () => {
    // A sink must not be able to re-stamp seq/ts: the original envelope is pinned.
    const emitter = new RunEventEmitter({
      clock,
      sink: (event) => ({ ...event, seq: 999, ts: "1999-01-01T00:00:00.000Z" }) as RunEvent,
    });
    const first = emitter.emit({
      kind: "run-started",
      runId: "run-1",
      features: [],
      network: { allowHosts: [], enforced: true, unrestricted: false },
    });
    expect(first.seq).toBe(1);
    expect(first.ts).toBe(new Date(clock.now()).toISOString());
  });

  it("aSinkThatReturnsUndefinedRecordsTheStampedEventUnchanged", () => {
    const seen: number[] = [];
    const emitter = new RunEventEmitter({
      clock,
      sink: (event) => {
        seen.push(event.seq);
        return undefined;
      },
    });
    const event = emitter.emit({
      kind: "run-started",
      runId: "run-1",
      features: [],
      network: { allowHosts: [], enforced: true, unrestricted: false },
    });
    expect(seen).toEqual([1]);
    expect(emitter.events[0]).toBe(event);
    expect(event.seq).toBe(1);
  });
});

// The observer runs after the event is recorded, its return is discarded and
// its failure is contained, so a run behaves the same whether or not it is
// watched.
describe("RunEventEmitter observer stage (the live tap is a witness only)", () => {
  const clock = { now: () => Date.UTC(2026, 7, 24, 12, 0, 0) };

  const runStarted: RunEventBody = {
    kind: "run-started",
    runId: "run-1",
    features: [],
    network: { allowHosts: [], enforced: true, unrestricted: false },
  };

  it("theObserverSeesTheEventOfRecordIncludingTheSinksAmendment", () => {
    const seen: RunEvent[] = [];
    const emitter = new RunEventEmitter({
      clock,
      sink: (event) =>
        event.kind === "run-finished"
          ? ({
              ...event,
              diagnostics: [
                { severity: "warning", code: "attest.runner.journal-write-failed", message: "x" },
              ],
            } as RunEvent)
          : undefined,
      observer: (event) => seen.push(event),
    });
    const recorded = emitter.emit({
      kind: "run-finished",
      finalizeStatus: "passed",
      durationMs: 0,
    });
    // Not the pre-sink event: a live view would then disagree with the report
    // about the same seq.
    expect(seen).toEqual([recorded]);
    expect(seen[0]).toBe(emitter.events[0]);
  });

  it("whatTheObserverReturnsIsDiscarded", () => {
    const emitter = new RunEventEmitter({
      clock,
      // A `void`-typed callback can still return a value; the emitter must ignore it.
      observer: ((event: RunEvent) => ({ ...event, runId: "hijacked" })) as (e: RunEvent) => void,
    });
    const recorded = emitter.emit(runStarted);
    expect((recorded as Extract<RunEvent, { kind: "run-started" }>).runId).toBe("run-1");
    expect(emitter.events[0]).toBe(recorded);
  });

  it("anObserverThatThrowsNeitherStopsTheEmitNorLosesTheEvent", () => {
    let calls = 0;
    const emitter = new RunEventEmitter({
      clock,
      observer: () => {
        calls += 1;
        throw new Error("the dashboard's socket died");
      },
    });
    expect(() => emitter.emit(runStarted)).not.toThrow();
    expect(() =>
      emitter.emit({ kind: "run-finished", finalizeStatus: "passed", durationMs: 0 }),
    ).not.toThrow();
    expect(calls).toBe(2);
    expect(emitter.events.map((e) => e.seq)).toEqual([1, 2]);
  });
});
