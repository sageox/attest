/**
 * The sink runs before the event is recorded so the on-disk journal stays a
 * strict prefix of the in-memory stream (ADR-007). When the append fails, the
 * sink returns an amended event carrying the diagnostic, and that becomes the
 * event of record before any consumer sees it.
 *
 * Isomorphic: no `node:*` imports here.
 */
import type { RunEvent, RunEventBody } from "../contracts/events.js";

export interface RunEventClock {
  now(): number;
}

/**
 * Receives every event synchronously before it is recorded. A returned event
 * replaces the stamped one as the event of record, keeping the original
 * `seq`/`ts`; `undefined` records it unchanged.
 */
export type RunEventSink = (event: RunEvent) => RunEvent | undefined;

/**
 * Called after the event is recorded and cannot influence the run: a run must
 * behave identically whether or not a dashboard is attached. Implementors must
 * not throw or mutate the event.
 */
export type RunEventObserver = (event: RunEvent) => void;

export interface RunEventEmitterOptions {
  clock: RunEventClock;
  sink?: RunEventSink;
  observer?: RunEventObserver;
}

export class RunEventEmitter {
  private seq = 0;
  private readonly all: RunEvent[] = [];
  private readonly clock: RunEventClock;
  private readonly sink: RunEventSink | undefined;
  private readonly observer: RunEventObserver | undefined;

  constructor(opts: RunEventEmitterOptions) {
    this.clock = opts.clock;
    this.sink = opts.sink;
    this.observer = opts.observer;
  }

  emit(body: RunEventBody): RunEvent {
    // RunEventBody is each variant minus the envelope, so adding {seq, ts}
    // yields that variant; TypeScript cannot prove it over the spread.
    const event = {
      ...body,
      seq: ++this.seq,
      ts: new Date(this.clock.now()).toISOString(),
    } as RunEvent;
    const amended = this.sink?.(event);
    // An amendment that moved `seq`/`ts` would let the sink reorder the stream
    // the journal is supposed to be a prefix of.
    const recorded =
      amended === undefined ? event : ({ ...amended, seq: event.seq, ts: event.ts } as RunEvent);
    this.all.push(recorded);
    if (this.observer !== undefined) {
      try {
        this.observer(recorded);
      } catch {
        // Swallowed: an observer failure must never cost the run its walk or
        // its report.
      }
    }
    return recorded;
  }

  get events(): readonly RunEvent[] {
    return this.all;
  }
}
