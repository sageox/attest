// In-VM CDP screencast manager. Frames go to every subscriber synchronously,
// with no per-subscriber queue: a slow subscriber loses frames rather than
// growing memory or stalling the ack pump.
//
// CDP requires `Page.screencastFrameAck` after every frame or it stops sending.
//
// Frames are base64 JPEG inside JSON so the dashboard can render them into an
// `<img>` without a binary parser, at about 33% more bytes.

import type { ScreencastFrame } from "../protocol.js";
import type { GuestCdpSession } from "./stagehand-launch.js";

// Single-line JSON on stdout, the same shape as the daemon's `logEvent`.
function logEvent(event: string, details?: Record<string, unknown>): void {
  process.stdout.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...(details ?? {}),
    })}\n`,
  );
}

// At 60, text renders legibly and a colorful 1280x720 frame is ~30 KB. 80
// doubles the bytes for little gain; 40 starts ringing on UI text.
const FRAME_QUALITY = 60;

// Live-view frames cap near 720p: a bigger session viewport is downscaled, so
// a 1920-wide desktop costs a preview no more bandwidth than a 1280-wide one.
const FRAME_MAX_WIDTH = 1280;
const FRAME_MAX_HEIGHT = 720;

// 2+ would save bandwidth but can skip the single frame an idle page emits,
// leaving the dashboard "connecting" forever. CDP only sends on repaints anyway.
const FRAME_EVERY_NTH = 1;

export interface ScreencastSubscription {
  /** Idempotent. */
  unsubscribe(): void;
}

export interface ScreencastManager {
  /**
   * A subscribe starts Page.startScreencast unless it is already running, and
   * the last unsubscribe stops it. Without an attached CDP session the
   * subscription is recorded and frames flow once `attach(session)` runs.
   */
  subscribe(handler: (frame: ScreencastFrame) => void): ScreencastSubscription;
  /** Re-attaching the same session is a no-op; attaching a different one
   *  detaches the previous first. */
  attach(session: GuestCdpSession): void;
  /** Stops the screencast if running. Safe to call when never attached. */
  detach(): Promise<void>;
  readonly subscriberCount: number;
  /** Whether Page.startScreencast is active upstream. */
  readonly isStreaming: boolean;
}

interface SubscriberHandler {
  push(frame: ScreencastFrame): void;
}

interface ScreencastFrameEvent {
  data?: string;
  sessionId?: number;
  metadata?: { deviceWidth?: number; deviceHeight?: number };
}

class ScreencastManagerImpl implements ScreencastManager {
  private subscribers = new Set<SubscriberHandler>();
  private session: GuestCdpSession | null = null;
  private streaming = false;
  private seq = 0;
  // off() needs the same function reference that was passed to on().
  private frameHandler: ((params: ScreencastFrameEvent) => void) | null = null;
  // Incremented on every stop/detach. A handler captures the value it was
  // installed under and does nothing once it no longer matches, so a session
  // with no `off` cannot leak frames from a stopped stream.
  private generation = 0;

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get isStreaming(): boolean {
    return this.streaming;
  }

  attach(session: GuestCdpSession): void {
    if (this.session === session) return;
    if (this.session !== null) {
      // Not awaited: a stuck stop must not block the new attach.
      void this.detach();
    }
    this.session = session;
    // Subscribers may have arrived before attach.
    if (this.subscribers.size > 0) {
      void this.startStreamingIfPossible();
    }
  }

  async detach(): Promise<void> {
    const wasStreaming = this.streaming;
    const session = this.session;
    const handler = this.frameHandler;
    this.streaming = false;
    this.generation += 1;
    this.session = null;
    this.frameHandler = null;
    this.seq = 0;
    if (session !== null && handler !== null) {
      session.off?.("Page.screencastFrame", handler);
    }
    if (session !== null && wasStreaming) {
      // Best-effort: the send rejects if the page is already torn down.
      try {
        await session.send?.("Page.stopScreencast");
      } catch (e) {
        logEvent("screencast_stop_failed", {
          phase: "detach",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  subscribe(handler: (frame: ScreencastFrame) => void): ScreencastSubscription {
    const wasEmpty = this.subscribers.size === 0;
    const sub: SubscriberHandler = { push: handler };
    this.subscribers.add(sub);
    logEvent("screencast_subscribe", {
      subscriberCount: this.subscribers.size,
      wasEmpty,
      hasSession: this.session !== null,
      streaming: this.streaming,
    });
    // Not gated on `wasEmpty`: after one failed start the subscriber that
    // triggered it stays in the set, so the count never returns to 0 and no
    // later subscribe would retry. `startStreamingIfPossible` returns early
    // when a stream is already running.
    if (this.session !== null && !this.streaming) {
      void this.startStreamingIfPossible();
    }
    let unsubscribed = false;
    return {
      unsubscribe: (): void => {
        if (unsubscribed) return;
        unsubscribed = true;
        const removed = this.subscribers.delete(sub);
        logEvent("screencast_unsubscribe", {
          subscriberCount: this.subscribers.size,
          willStop: removed && this.subscribers.size === 0 && this.streaming,
        });
        if (removed && this.subscribers.size === 0 && this.streaming) {
          void this.stopStreaming();
        }
      },
    };
  }

  /**
   * Resolves even when the CDP session is unavailable, so a daemon running
   * without a real browser does not fail on subscribe.
   */
  private async startStreamingIfPossible(): Promise<void> {
    if (this.streaming) {
      logEvent("screencast_start_skipped", { reason: "already streaming" });
      return;
    }
    const session = this.session;
    if (session === null) {
      logEvent("screencast_start_skipped", { reason: "no CDP session attached" });
      return;
    }
    this.streaming = true;
    const generation = this.generation;
    let frameCount = 0;
    let loggedMalformedDrop = false;
    const handler = (params: ScreencastFrameEvent): void => {
      try {
        if (generation !== this.generation) return;
        const p = params;
        if (typeof p?.data !== "string" || typeof p?.sessionId !== "number") {
          // This return skips the ack, and CDP stops sending after one unacked
          // frame, so a single malformed event wedges the stream. Logged once per
          // start attempt so the wedge is diagnosable from the daemon log.
          if (!loggedMalformedDrop) {
            loggedMalformedDrop = true;
            logEvent("screencast_frame_dropped", {
              reason: "malformed frame event",
              dataType: typeof p?.data,
              sessionIdType: typeof p?.sessionId,
              frameCount,
              note: "unacked — CDP will send no further frames this attempt",
            });
          }
          return;
        }
        if (frameCount === 0) {
          logEvent("screencast_first_frame", {
            sessionId: p.sessionId,
            dataBytes: p.data.length,
            width: p.metadata?.deviceWidth,
            height: p.metadata?.deviceHeight,
            subscriberCount: this.subscribers.size,
          });
        } else if (frameCount % 50 === 0) {
          logEvent("screencast_frames_progress", { frameCount });
        }
        frameCount += 1;
        // Ack before fan-out so the next frame is already in flight. CDP stops
        // sending when an ack is overdue.
        session.send?.("Page.screencastFrameAck", { sessionId: p.sessionId })?.catch(() => {
          // Unrecoverable (page or session gone); the next stop resets state.
        });
        const frame: ScreencastFrame = {
          ts: new Date().toISOString(),
          seq: this.seq++,
          data: p.data,
          width: p.metadata?.deviceWidth ?? FRAME_MAX_WIDTH,
          height: p.metadata?.deviceHeight ?? FRAME_MAX_HEIGHT,
        };
        // Snapshot: a handler may unsubscribe from inside its own push.
        for (const sub of [...this.subscribers]) {
          try {
            sub.push(frame);
          } catch {
            // A subscriber error must not stop the fan-out; the SSE handler logs
            // at its own boundary.
          }
        }
      } catch {
        // A malformed CDP event must not kill the daemon.
      }
    };
    this.frameHandler = handler;
    session.on<ScreencastFrameEvent>("Page.screencastFrame", handler);
    logEvent("screencast_start_send");
    try {
      await session.send?.("Page.startScreencast", {
        format: "jpeg",
        quality: FRAME_QUALITY,
        maxWidth: FRAME_MAX_WIDTH,
        maxHeight: FRAME_MAX_HEIGHT,
        everyNthFrame: FRAME_EVERY_NTH,
      });
      logEvent("screencast_start_ok");
    } catch (e) {
      // This attempt may have been superseded while the send was in flight
      // (subscribe, unsubscribe, subscribe issues start, stop, start). Only the
      // latest attempt owns `streaming`, `generation` and `frameHandler`; a stale
      // failure that rolled them back would make the live successor's handler
      // inert and leave its viewer waiting forever.
      const superseded = generation !== this.generation;
      logEvent("screencast_start_failed", {
        message: e instanceof Error ? e.message : String(e),
        superseded,
      });
      // Safe when superseded too: this handler is never the successor's.
      session.off?.("Page.screencastFrame", handler);
      if (superseded) return;
      this.streaming = false;
      this.generation += 1;
      this.frameHandler = null;
    }
  }

  /**
   * Stops the upstream stream but stays attached, so the next subscribe
   * restarts it. The handler is removed so a delayed in-flight frame does not
   * fire after stop.
   */
  private async stopStreaming(): Promise<void> {
    if (!this.streaming) return;
    this.streaming = false;
    this.generation += 1;
    const session = this.session;
    const handler = this.frameHandler;
    this.frameHandler = null;
    if (session !== null && handler !== null) {
      session.off?.("Page.screencastFrame", handler);
    }
    if (session !== null) {
      try {
        await session.send?.("Page.stopScreencast");
      } catch (e) {
        logEvent("screencast_stop_failed", {
          phase: "drain",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }
}

/** The daemon owns one per session. */
export function createScreencastManager(): ScreencastManager {
  return new ScreencastManagerImpl();
}
