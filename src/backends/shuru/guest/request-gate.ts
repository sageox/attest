/**
 * Who may drive the session daemon. The daemon's port is reachable from more
 * places than the host adapter: any page loaded in the guest browser can send
 * requests to `127.0.0.1:<port>`, and the forwarded port sits on the
 * developer's own loopback. A form post or `fetch(..., {mode: "no-cors"})` from
 * such a page needs no CORS preflight. Without this gate it would run verbs or
 * end the session.
 *
 * Every request must carry the descriptor's per-session token in a custom
 * header. A cross-origin page cannot add one without a preflight, which this
 * daemon never grants, and no page can learn its value.
 */

import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import { ROUTE, SESSION_TOKEN_HEADER } from "../protocol.js";

/** Routes that change session state are POST-only, so a plain link or image
 *  load can never reach them, token or not. */
const POST_ONLY: ReadonlySet<string> = new Set([
  ROUTE.invoke,
  ROUTE.prepareForCollection,
  ROUTE.shutdown,
  ROUTE.rearm,
]);

export interface GateRefusal {
  status: 401 | 405;
  error: string;
}

/** `null` when the request may proceed; otherwise the answer to send instead. */
export function gateRequest(
  req: { method?: string | undefined; headers: IncomingHttpHeaders },
  pathname: string,
  requestToken: string,
): GateRefusal | null {
  if (!tokenMatches(req.headers[SESSION_TOKEN_HEADER], requestToken)) {
    return { status: 401, error: "missing or wrong session token" };
  }
  if (POST_ONLY.has(pathname) && req.method !== "POST") {
    return { status: 405, error: "POST required" };
  }
  return null;
}

function tokenMatches(presented: string | string[] | undefined, expected: string): boolean {
  // An empty expected token would make an empty header a match.
  if (typeof presented !== "string" || expected.length === 0) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
