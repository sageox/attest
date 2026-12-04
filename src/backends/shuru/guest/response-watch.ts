/**
 * What answered the request a click caused. A cursor pins the first matching
 * request to start after it opened (`requestWillBeSent` order) and answers with
 * that request's outcome only. A request sent before the cursor opened never
 * counts, and a later matching request never decides the result, even when it
 * answers first.
 *
 * Matching happens once, when a request starts, on the raw method and URL
 * pathname; no raw URL is kept. Other requests are kept only to explain a miss,
 * redacted and capped.
 */

import { redactCapturedUrl } from "./network-capture.js";

/** What `awaitResponse` names: the request's method and its exact URL path. */
export interface ResponseMatch {
  method: string;
  urlPath: string;
  /** Top-level JSON fields of the pinned request's body to keep. */
  requestFields?: readonly string[];
}

/** A named request field holds a scalar, never an object. */
export type RequestFieldValue = string | number | boolean | null;

/** The pinned request's outcome: its status, or `failed` (status 0) when it
 *  never got a response (`Network.loadingFailed`). */
export interface MatchedResponse {
  matched: true;
  status: number;
  failed: boolean;
  /** Present when asked for: the named fields the request carried. */
  requestFields?: Record<string, RequestFieldValue>;
}

/** No outcome in time. `started`: a matching request did start (it is still
 *  unanswered); otherwise none did. `seen` lists the latest other requests,
 *  redacted, newest last. */
export interface UnmatchedResponse {
  matched: false;
  started: boolean;
  seen: { method: string; url: string; status: number | null }[];
}

export interface ResponseCursor {
  /** The outcome of the first matching request issued after the cursor
   *  opened. Resolves unmatched after `timeoutMs`; rejects only when `signal`
   *  aborts. */
  wait(timeoutMs: number, signal: AbortSignal): Promise<MatchedResponse | UnmatchedResponse>;
  /** Stop counting. Idempotent; a cursor holds no memory after close. */
  close(): void;
}

export interface ResponseWatch {
  requestWillBeSent(params: unknown, source?: string): void;
  responseReceived(params: unknown, source?: string): void;
  loadingFailed(params: unknown, source?: string): void;
  begin(match: ResponseMatch): ResponseCursor;
}

// Other requests in flight and settled, kept to explain a miss. URLs are
// redacted and bounded to CAPTURED_URL_MAX (network-capture.ts).
export const OTHER_IN_FLIGHT_CAP = 64;
export const SEEN_CAP = 20;

interface Seen {
  method: string;
  url: string;
  status: number | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function pathnameOf(url: string): string | undefined {
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

// A longer value is not the short identifier a field read is for, and it would all
// land in the run record. Left out, as a missing field is.
export const REQUEST_FIELD_VALUE_MAX = 1024;
// The page controls this body, and parsing runs on the daemon's event loop. A body
// carrying a short identifier fits well inside this; a larger one yields no fields.
export const REQUEST_BODY_MAX = 64 * 1024;

function requestBodyOf(request: Record<string, unknown>): string | undefined {
  if (typeof request.postData === "string")
    return Buffer.byteLength(request.postData, "utf8") > REQUEST_BODY_MAX
      ? undefined
      : request.postData;
  // Recent Chromium may report the body only as base64 entries.
  if (!Array.isArray(request.postDataEntries)) return undefined;
  const parts = request.postDataEntries.map((entry) => record(entry)?.bytes);
  if (!parts.every((part): part is string => typeof part === "string")) return undefined;
  // Measured before decoding: base64 is larger than its bytes, so this never undercounts.
  if (parts.reduce((total, part) => total + part.length, 0) > (REQUEST_BODY_MAX * 4) / 3 + 4)
    return undefined;
  return Buffer.concat(parts.map((part) => Buffer.from(part, "base64"))).toString("utf8");
}

/** Only the named fields leave this function: the parsed body is dropped here. A
 *  body that is absent or not a JSON object yields no fields rather than an error,
 *  since the press itself happened either way. */
function namedFields(
  request: Record<string, unknown>,
  names: readonly string[],
): Record<string, RequestFieldValue> {
  // Entries, not assignment: assigning a field named `__proto__` would set no field.
  const kept: [string, RequestFieldValue][] = [];
  let body: unknown;
  try {
    body = JSON.parse(requestBodyOf(request) ?? "");
  } catch {
    return {};
  }
  const fields = record(body);
  if (fields === undefined || Array.isArray(body)) return {};
  for (const name of names) {
    if (!Object.hasOwn(fields, name)) continue;
    const value = fields[name];
    if (typeof value === "string" && Buffer.byteLength(value, "utf8") > REQUEST_FIELD_VALUE_MAX)
      continue;
    // JSON.parse turns 1e400 into Infinity, which a JSON result would then report as null.
    if (
      value === null ||
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean"
    )
      kept.push([name, value]);
  }
  return Object.fromEntries(kept);
}

interface CursorState {
  match: ResponseMatch;
  requestFields: Record<string, RequestFieldValue> | undefined;
  pinned: string | undefined;
  answer: MatchedResponse | undefined;
  others: Map<string, Seen>;
  seen: Seen[];
  notify: (() => void) | undefined;
}

function remember(cursor: CursorState, seen: Seen): void {
  cursor.seen.push(seen);
  if (cursor.seen.length > SEEN_CAP) cursor.seen.shift();
}

export function createResponseWatch(): ResponseWatch {
  const cursors = new Set<CursorState>();
  const keyOf = (requestId: string, source?: string) => `${source ?? ""}\u0000${requestId}`;

  const settle = (key: string, outcome: MatchedResponse) => {
    for (const cursor of cursors) {
      if (cursor.answer === undefined && key === cursor.pinned) {
        cursor.answer = {
          ...outcome,
          ...(cursor.requestFields !== undefined ? { requestFields: cursor.requestFields } : {}),
        };
        cursor.notify?.();
        continue;
      }
      const other = cursor.others.get(key);
      if (other === undefined) continue;
      cursor.others.delete(key);
      other.status = outcome.status;
      remember(cursor, other);
    }
  };

  return {
    requestWillBeSent(params, source) {
      const p = record(params);
      const request = record(p?.request);
      if (typeof p?.requestId !== "string" || typeof request?.url !== "string") return;
      // A followed redirect re-fires for the same request, which started before
      // this event.
      if (p.redirectResponse !== undefined) return;
      const key = keyOf(p.requestId, source);
      const method = typeof request.method === "string" ? request.method : "GET";
      const path = pathnameOf(request.url);
      for (const cursor of cursors) {
        if (cursor.answer !== undefined) continue;
        if (
          cursor.pinned === undefined &&
          method.toUpperCase() === cursor.match.method.toUpperCase() &&
          path === cursor.match.urlPath
        ) {
          cursor.pinned = key;
          if (cursor.match.requestFields !== undefined)
            cursor.requestFields = namedFields(request, cursor.match.requestFields);
          continue;
        }
        // Anything else, a later matching request included, only explains a miss.
        cursor.others.set(key, { method, url: redactCapturedUrl(request.url), status: null });
        if (cursor.others.size > OTHER_IN_FLIGHT_CAP) {
          // Oldest in flight moves to the seen list unanswered: diagnostics only.
          const oldest = cursor.others.keys().next().value as string;
          const other = cursor.others.get(oldest) as Seen;
          cursor.others.delete(oldest);
          remember(cursor, other);
        }
      }
    },
    responseReceived(params, source) {
      const p = record(params);
      const response = record(p?.response);
      if (typeof p?.requestId !== "string" || typeof response?.status !== "number") return;
      settle(keyOf(p.requestId, source), { matched: true, status: response.status, failed: false });
    },
    loadingFailed(params, source) {
      const p = record(params);
      if (typeof p?.requestId !== "string") return;
      settle(keyOf(p.requestId, source), { matched: true, status: 0, failed: true });
    },
    begin(match) {
      const cursor: CursorState = {
        match,
        requestFields: undefined,
        pinned: undefined,
        answer: undefined,
        others: new Map(),
        seen: [],
        notify: undefined,
      };
      cursors.add(cursor);
      // Settled requests first, then those still open. At least half the list
      // goes to open ones when there are that many, so a flood of either kind
      // cannot hide the other.
      const unmatched = (): UnmatchedResponse => {
        const open = [...cursor.others.values()];
        const openShown = open.slice(-Math.max(SEEN_CAP - cursor.seen.length, SEEN_CAP / 2));
        const room = SEEN_CAP - openShown.length;
        const settledShown = room > 0 ? cursor.seen.slice(-room) : [];
        return {
          matched: false,
          started: cursor.pinned !== undefined,
          seen: [...settledShown, ...openShown].map((entry) => ({ ...entry })),
        };
      };
      return {
        wait(timeoutMs, signal) {
          signal.throwIfAborted();
          if (cursor.answer !== undefined) return Promise.resolve(cursor.answer);
          return new Promise((resolve, reject) => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              cursor.notify = undefined;
            };
            const onAbort = () => {
              finish();
              reject(signal.reason ?? new Error("response wait aborted"));
            };
            const timer = setTimeout(() => {
              finish();
              resolve(unmatched());
            }, timeoutMs);
            // Never hold the process open for a wait nobody needs.
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });
            cursor.notify = () => {
              finish();
              resolve(cursor.answer as MatchedResponse);
            };
          });
        },
        close() {
          cursors.delete(cursor);
          cursor.notify = undefined;
          cursor.others.clear();
          cursor.seen = [];
        },
      };
    },
  };
}
