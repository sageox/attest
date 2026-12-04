/**
 * The in-process live event channel between the run (the single writer,
 * ADR-007) and the exec-hosted dashboard server.
 *
 * The server only ever receives the {@link RunEventChannel}, whose type has no
 * way to append an event, so a run behaves identically whether or not anyone
 * is serving it.
 *
 * Replay reads memory, not `events.jsonl`: backlog handoff and listener
 * registration are one synchronous step, so no event falls into a gap between
 * a journal read and the subscribe, and none is delivered twice.
 */

import type { RunEvent } from "../contracts/events.js";

/** Called synchronously, in `seq` order. */
export type RunEventListener = (event: RunEvent) => void;

/** Idempotent. */
export type Unsubscribe = () => void;

/** The read side of the live stream, the only handle the dashboard server receives. */
export interface RunEventChannel {
  /** In `seq` order. */
  readonly history: readonly RunEvent[];
  /** True once the terminal `run-finished` event has been published. */
  readonly terminated: boolean;
  /**
   * Replays every buffered event with `seq > sinceSeq`, then delivers the live
   * stream. Replay and registration are one synchronous step, so the handoff
   * has no gap and no duplicate.
   */
  subscribeFrom(sinceSeq: number, listener: RunEventListener): Unsubscribe;
}

/** The write side, handed only to the run's emitter observer. */
export type RunEventPublisher = (event: RunEvent) => void;

class LiveRunEventChannel implements RunEventChannel {
  private readonly events: RunEvent[] = [];
  private readonly listeners = new Set<RunEventListener>();
  private terminatedFlag = false;

  get history(): readonly RunEvent[] {
    return this.events;
  }

  get terminated(): boolean {
    return this.terminatedFlag;
  }

  subscribeFrom(sinceSeq: number, listener: RunEventListener): Unsubscribe {
    // Registered first so a listener that tears down its own subscription
    // during replay ends up unregistered. No await sits between registration
    // and replay, so nothing can publish in the interval.
    this.listeners.add(listener);
    for (const event of this.events) {
      if (event.seq > sinceSeq) listener(event);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: RunEvent): void {
    // The emitter is the only writer and stamps 1, 2, 3, …; a non-advancing
    // seq would corrupt every subscriber's replay cursor, so drop it.
    const last = this.events.at(-1);
    if (last !== undefined && event.seq <= last.seq) return;
    this.events.push(event);
    if (event.kind === "run-finished") this.terminatedFlag = true;
    // A listener that throws must not stop delivery to its siblings, and must
    // never reach the runner: publish is invoked from the run's emit path.
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A closed SSE socket; its own `close` handler unsubscribes.
      }
    }
  }
}

/**
 * The caller wires `publish` into the run (`runPlans({ onEvent })`) and hands
 * `channel` to the server.
 */
export function createRunEventChannel(): {
  channel: RunEventChannel;
  publish: RunEventPublisher;
} {
  const impl = new LiveRunEventChannel();
  // A facade, not the instance: `impl` would only type-hide `publish`, so one
  // cast in a route handler would put the server back on the data path.
  const channel: RunEventChannel = Object.freeze({
    get history(): readonly RunEvent[] {
      return impl.history;
    },
    get terminated(): boolean {
      return impl.terminated;
    },
    subscribeFrom: (sinceSeq: number, listener: RunEventListener): Unsubscribe =>
      impl.subscribeFrom(sinceSeq, listener),
  });
  return { channel, publish: (event) => impl.publish(event) };
}
