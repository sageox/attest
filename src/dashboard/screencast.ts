// One upstream frame stream per session, fanned out to its viewers. The first
// viewer opens the upstream and the last one leaving aborts it. The fan-out is
// separate from the RunEvent channel because that channel replays its whole
// history to every new subscriber, which is the wrong shape for video.
import type { ScreencastFrame } from "../runtime/daemon.js";

export type { ScreencastFrame };

/**
 * Per-viewer backlog cap: 60 frames at ~15 fps is ~4s of video. Beyond that the
 * oldest are dropped so one congested tab cannot grow this process's memory.
 */
const MAX_QUEUED_FRAMES = 60;

export type ScreencastViewerEvent =
  | { kind: "frame"; frame: ScreencastFrame }
  | { kind: "dropped"; frames: number };

/** SSE `event:` names. The SPA listens for the same literals, so a rename
 *  leaves a stream that connects and never paints. */
export const VIEWER_FRAME_EVENT = "frame";
export const VIEWER_DROPPED_EVENT = "dropped";

/** `JSON.stringify` cannot emit a raw newline inside a string, so the single
 *  `data:` line is always well-formed SSE. */
export function screencastViewerEventText(event: ScreencastViewerEvent): string {
  return event.kind === "frame"
    ? `event: ${VIEWER_FRAME_EVENT}\ndata: ${JSON.stringify(event.frame)}\n\n`
    : `event: ${VIEWER_DROPPED_EVENT}\ndata: ${JSON.stringify({ frames: event.frames })}\n\n`;
}

export interface ScreencastViewer {
  /**
   * The transport must accept the event, or throw if it cannot. The boolean
   * means "can you take more right now?", as with `res.write`: `false` is
   * backpressure over an event already taken, and the multiplexer stops
   * draining until {@link ScreencastViewerHandle.resume}. A transport that
   * returns `false` for a refused event makes the multiplexer drop it.
   */
  deliver(event: ScreencastViewerEvent): boolean;
  /** The upstream is gone. */
  end(): void;
}

export interface ScreencastViewerHandle {
  resume(): void;
  /** Idempotent. The last detach on a session stops the upstream. */
  close(): void;
}

/** Resolves `null` when the session has no live stream. */
export type OpenScreencastUpstream = (
  sessionId: string,
  signal: AbortSignal,
) => Promise<AsyncIterable<ScreencastFrame> | null>;

export interface ScreencastMultiplexOptions {
  open: OpenScreencastUpstream;
  maxQueuedFrames?: number;
}

interface ViewerState {
  viewer: ScreencastViewer;
  queue: ScreencastFrame[];
  /** Frames the cap discarded since the viewer was last told about them. */
  dropped: number;
  congested: boolean;
  closed: boolean;
}

interface SessionState {
  viewers: Set<ViewerState>;
  abort: AbortController;
  /** The first open, shared so two viewers arriving together produce one
   *  upstream. */
  opening: Promise<boolean>;
}

export class ScreencastMultiplex {
  private readonly sessions = new Map<string, SessionState>();
  private readonly open: OpenScreencastUpstream;
  private readonly maxQueuedFrames: number;

  constructor(options: ScreencastMultiplexOptions) {
    this.open = options.open;
    this.maxQueuedFrames = options.maxQueuedFrames ?? MAX_QUEUED_FRAMES;
  }

  /**
   * Resolves `null` when the session has no live stream, so the caller can
   * answer with a status code before any SSE headers are sent.
   *
   * `abandoned` is the only way to detach while the first open is pending: the
   * handle does not exist yet, and without it a client that hangs up during a
   * stalled open leaves a viewer that keeps the upstream open forever.
   */
  async subscribe(
    sessionId: string,
    viewer: ScreencastViewer,
    abandoned?: AbortSignal,
  ): Promise<ScreencastViewerHandle | null> {
    if (abandoned?.aborted === true) return null;
    const session = this.sessions.get(sessionId) ?? this.startSession(sessionId);
    const state: ViewerState = {
      viewer,
      queue: [],
      dropped: 0,
      congested: false,
      closed: false,
    };
    // Registered before the await so a frame arriving during the open is queued
    // for this viewer.
    session.viewers.add(state);
    let onAbandon: (() => void) | undefined;
    const opened = await (abandoned === undefined
      ? session.opening
      : // Raced, not only listened to: `session.opening` may never settle.
        Promise.race([
          session.opening,
          new Promise<false>((resolve) => {
            onAbandon = () => {
              this.detach(sessionId, state);
              resolve(false);
            };
            abandoned.addEventListener("abort", onAbandon, { once: true });
          }),
        ]));
    if (onAbandon !== undefined) abandoned?.removeEventListener("abort", onAbandon);
    if (!opened) {
      state.closed = true;
      session.viewers.delete(state);
      return null;
    }
    if (state.closed) return null;
    return {
      resume: () => {
        if (state.closed) return;
        state.congested = false;
        this.flush(state);
      },
      close: () => this.detach(sessionId, state),
    };
  }

  /** Test introspection. */
  viewerCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.viewers.size ?? 0;
  }

  /** Test introspection. */
  hasUpstream(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  closeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) this.endSession(sessionId);
  }

  private startSession(sessionId: string): SessionState {
    const abort = new AbortController();
    const session: SessionState = {
      viewers: new Set(),
      abort,
      // Placeholder: `consume` needs the record, and the record needs its promise.
      opening: Promise.resolve(false),
    };
    this.sessions.set(sessionId, session);
    session.opening = this.consume(sessionId, session);
    return session;
  }

  /** Resolves true once the stream is open (the pump keeps running in the
   *  background) and false when there was nothing to open. */
  private async consume(sessionId: string, session: SessionState): Promise<boolean> {
    let stream: AsyncIterable<ScreencastFrame> | null;
    try {
      stream = await this.open(sessionId, session.abort.signal);
    } catch {
      // An adapter that throws has no stream.
      stream = null;
    }
    if (stream === null || session.abort.signal.aborted) {
      this.endOwnSession(sessionId, session);
      return false;
    }
    void (async () => {
      try {
        for await (const frame of stream) {
          if (session.abort.signal.aborted) break;
          this.publish(session, frame);
        }
      } catch {
        // An aborted or dropped upstream: no more frames.
      } finally {
        // Identity-checked: an aborted pump can settle after a reconnect has
        // installed a new session under the same key.
        this.endOwnSession(sessionId, session);
      }
    })();
    return true;
  }

  private publish(session: SessionState, frame: ScreencastFrame): void {
    for (const state of [...session.viewers]) {
      if (state.closed) continue;
      state.queue.push(frame);
      // Drop the oldest: on a live view the newest frame is the one that matters.
      while (state.queue.length > this.maxQueuedFrames) {
        state.queue.shift();
        state.dropped += 1;
      }
      this.flush(state);
    }
  }

  private flush(state: ViewerState): void {
    if (state.closed || state.congested) return;
    // The marker goes before the frames that followed the gap.
    if (state.dropped > 0) {
      const dropped = state.dropped;
      // Cleared before the delivery: a transport that congests on this write
      // still took the marker.
      state.dropped = 0;
      const outcome = this.deliver(state, { kind: "dropped", frames: dropped });
      if (outcome === "failed") {
        // The marker never went out, so restore the count for a later flush.
        state.dropped += dropped;
        return;
      }
      if (outcome === "congested") return;
    }
    while (state.queue.length > 0) {
      // Shifted only once the transport has taken it. A `false` answer means it
      // was taken, so the frame leaves the queue. Only a throw keeps it at the
      // head, to be retried on resume or aged out by the cap and counted.
      const frame = state.queue[0] as ScreencastFrame;
      const outcome = this.deliver(state, { kind: "frame", frame });
      if (outcome === "failed") return;
      state.queue.shift();
      if (outcome === "congested") return;
    }
  }

  /** `ready`: taken, keep draining. `congested`: taken, stop until resume.
   *  `failed`: the transport threw, so the event did not go out. */
  private deliver(
    state: ViewerState,
    event: ScreencastViewerEvent,
  ): "ready" | "congested" | "failed" {
    let ready: boolean;
    try {
      ready = state.viewer.deliver(event);
    } catch {
      // Stop feeding it; its own close handler detaches it.
      state.congested = true;
      return "failed";
    }
    if (!ready) {
      state.congested = true;
      return "congested";
    }
    return "ready";
  }

  private detach(sessionId: string, state: ViewerState): void {
    if (state.closed) return;
    state.closed = true;
    state.queue.length = 0;
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    session.viewers.delete(state);
    // Aborting the upstream closes the connection the guest ref-counts, which
    // makes its Page.stopScreencast fire.
    if (session.viewers.size === 0) this.endSession(sessionId);
  }

  private endSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    this.sessions.delete(sessionId);
    this.endSessionState(session);
  }

  /**
   * Removes the key only while this record still owns it. A retired pump must
   * never delete or abort its successor: that would close the SSE response of
   * a viewer that just reconnected.
   */
  private endOwnSession(sessionId: string, session: SessionState): void {
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    this.endSessionState(session);
  }

  private endSessionState(session: SessionState): void {
    session.abort.abort();
    for (const state of [...session.viewers]) {
      session.viewers.delete(state);
      if (state.closed) continue;
      state.closed = true;
      state.queue.length = 0;
      try {
        state.viewer.end();
      } catch {
        // Nothing left to clean up.
      }
    }
  }
}
