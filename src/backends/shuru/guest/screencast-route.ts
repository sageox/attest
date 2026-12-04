/**
 * `GET /screencast`: held open, one SSE event per CDP frame. It lives outside
 * `daemon-entry.ts` because that file runs `main()` on import, so nothing in it
 * can be imported by a test.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { screencastFrameEvent } from "../protocol.js";
import type { ScreencastManager } from "./screencast.js";

export interface ScreencastRouteOptions {
  manager: ScreencastManager;
  /**
   * Whether this session can ever produce a frame: a real browser launched and
   * its CDP session is attached to the manager. When false the route answers
   * 410, because a subscription to a manager with nothing attached is silent
   * and the viewer would wait forever.
   */
  available: boolean;
}

/**
 * Answers one viewer. Subscribing starts `Page.startScreencast` (0 -> 1
 * viewers) and unsubscribing stops it (N -> 0).
 *
 * `setNoDelay`: Nagle would hold a small frame back for up to ~40 ms.
 *
 * Under congestion frames are dropped, not buffered. `res.write` always
 * accepts, so a host that stopped reading would turn every later frame into
 * resident memory in the microVM's daemon. The gap shows as a jump in `seq`.
 */
export function handleScreencastRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ScreencastRouteOptions,
): void {
  if (!opts.available) {
    const body = JSON.stringify({
      error: "this session has no browser, so it has no live view to stream",
    });
    res.writeHead(410, { "content-type": "application/json" });
    res.end(body);
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  // Headers now, not on the first frame: a page that is not repainting can be
  // seconds away from its next frame, and until then the host cannot tell a
  // live stream from a daemon that never answered.
  res.flushHeaders();
  req.socket.setNoDelay(true);
  // Set from the write that filled the socket buffer until Node reports it
  // drained. Frames are dropped meanwhile, so at most one frame beyond the
  // stream's high-water mark is resident here.
  let congested = false;
  const subscription = opts.manager.subscribe((frame) => {
    if (congested) return;
    try {
      // `false` means the write went to memory rather than to the wire.
      if (!res.write(screencastFrameEvent(frame))) congested = true;
    } catch {
      // The socket died before its close event; `close` below releases the
      // subscription. The throw must not reach the frame fan-out.
    }
  });
  res.on("drain", () => {
    congested = false;
  });
  const release = (): void => subscription.unsubscribe();
  res.on("close", release);
  res.on("error", release);
}
