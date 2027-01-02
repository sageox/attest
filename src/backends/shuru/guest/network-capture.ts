/**
 * Ambient browser network capture for the whole browser session.
 *
 * The CDP events for one `requestId` merge into one record, so the JSONL has
 * exactly one line per request and counts reconcile by counting lines.
 * Request and response bodies are never captured: a body is the richest PII
 * carrier the browser touches.
 *
 * Loss is always stated in the file: evictions prepend a `truncated` record,
 * and a listener that never attached writes an `unavailable` record instead of
 * an empty log.
 *
 * The recorder is a pure event sink. `stagehand-launch.ts` feeds it events from
 * the main-frame session Stagehand already owns; nothing here opens a CDP
 * connection.
 */

import { createHash } from "node:crypto";

/**
 * Distinct requests retained for the session. A single real step has fired 168
 * requests, so 2000 fits a real storm whole.
 *
 * The bound is on requests, not events: an event-level ring can separate a
 * request from its own response and make the totals impossible to reconcile.
 */
export const NETWORK_SPAN_CAP = 2000;

/**
 * A request still unanswered after this long no longer holds
 * {@link NetworkRecorder.quietMs} at zero. Otherwise one request whose answer
 * never arrives (a long poll, a detached child target) would pin every later
 * screenshot to its full settle cap. Ten seconds is past any fetch a screen is
 * still waiting to paint from.
 *
 * It applies only when the caller names no span. A caller that asks about the
 * requests since a given moment has already bounded how old one can be, and
 * answers for all of them: a step that follows a 12 s wait must not skip,
 * unreported, a save that began during it.
 */
export const IN_FLIGHT_HORIZON_MS = 10_000;

/** Past this many pending requests, those older than the horizon are dropped. */
const HOLDING_PRUNE_ABOVE = 512;

/** Replaced documents remembered, so a late request of theirs is known for what it is. */
const REPLACED_LOADERS_KEPT = 32;

/**
 * A request that repeats itself this many times within one action, each sent
 * after the one before it was answered, is a poll. From then until the page
 * navigates it no longer holds or resets {@link NetworkRecorder.quietMs}: an
 * app polling every 200 ms is never quiet, so every screenshot would
 * otherwise wait out its full settle cap.
 *
 * Counted within one action because that is what tells a poll from a refetch.
 * A poll repeats by itself; a list refetched after each of four clicks is
 * sent once per action, and every one of those must be waited for.
 *
 * Identical means method, full URL and body. Anything looser would ignore real
 * work: an app that sends every call to one URL (GraphQL, tRPC, JSON-RPC)
 * differs only in the body. A poll whose query or body changes each time (a
 * cursor, a timestamp) therefore still counts, and still costs the wait.
 */
export const REPEAT_REQUEST_ANSWERS = 3;

/** Streams stay open for the life of the page; nothing on screen waits on them. */
const STREAM_RESOURCE_TYPES = new Set(["EventSource", "WebSocket"]);

/** Bound on the requests counted per document; past it, new ones just never read as polls. */
const REPEAT_COUNT_CAP = 512;

/**
 * One completed leg of a followed redirect chain. Chromium reports a followed
 * redirect by re-firing `requestWillBeSent` for the same `requestId` with a
 * `redirectResponse` for the leg that just answered; no `responseReceived`
 * carries that 3xx. Chromium fails a request after ~20 hops, so the chain needs
 * no cap here.
 */
export interface NetworkRedirectHop {
  method?: string;
  /** Byte length of this leg's request body. */
  postDataLength?: number;
  url: string;
  status?: number;
  statusText?: string;
  /** The `Location` that named the next leg, redacted. */
  location?: string;
}

/** One merged record per network request, keyed by CDP `requestId` within the
 *  target that issued it (see {@link NetworkSpanRecord.target}). */
export interface NetworkSpanRecord {
  /** Wall-clock time the request was first observed. */
  ts: string;
  requestId: string;
  /** The out-of-process child target (cross-origin iframe) that issued this
   *  request; absent for the page's own main-frame session. Two targets can
   *  reuse the same `requestId`. */
  target?: string;
  method?: string;
  url: string;
  resourceType?: string;
  /** Byte length of the request body. */
  postDataLength?: number;
  status?: number;
  statusText?: string;
  fromCache?: boolean;
  durationMs?: number;
  /** `Location` of a 3xx the browser did not follow (a `redirect: "manual"`
   *  fetch, or a 3xx delivered as the final response). Followed redirects land
   *  in {@link NetworkSpanRecord.redirects}. */
  redirectLocation?: string;
  /** Prior legs of a followed redirect chain, oldest first. */
  redirects?: NetworkRedirectHop[];
  failed?: boolean;
  errorText?: string;
  /** A request whose response never arrived stays `pending`. */
  outcome: "pending" | "complete" | "failed";
}

/** Prepended when the cap evicted requests. */
export interface NetworkTruncationRecord {
  kind: "truncated";
  dropped: number;
  cap: number;
  note: string;
}

/** Prepended when the listener never attached, so an empty log is not read as
 *  "the page made no requests". */
export interface NetworkUnavailableRecord {
  kind: "unavailable";
  note: string;
}

/**
 * The log's scope statement: observed facts about which browsing contexts
 * these lines can speak for, never an inference.
 *
 * A cross-origin iframe is an out-of-process target with its own CDP session,
 * so a log fed only by the main-frame session misses its traffic, and an
 * absence in this file is read as "the app did not make that request".
 *
 * The `note` claims only what a fact proves:
 *
 *  - an untagged span proves main-frame events arrived, whatever the redundant
 *    `Network.enable` answered;
 *  - a refused enable proves only its own refusal;
 *  - zero announced child targets proves nothing about frames that were never
 *    announced.
 *
 * Emitted whenever any fact departs from the null state, including a child
 * target announced with zero captured spans.
 */
export interface NetworkCoverageRecord {
  kind: "coverage";
  /**
   * What the main session's `Network.enable` send answered: `confirmed` (it
   * resolved), `refused` (it rejected), `unknown` (no `send`, or it never
   * settled). The enable is redundant on the real path (understudy pre-enables
   * the domain), so a refusal does not prove events are missing.
   */
  mainEnable: "confirmed" | "refused" | "unknown";
  /** Whether a span with no `target` tag was ever recorded. Monotone: it stays
   *  true even if the cap later evicted every such span. */
  mainSpansPresent: boolean;
  /** Out-of-process child targets announced via `Target.attachedToTarget`. */
  childTargetsSeen: number;
  /** Of those, how many had their Network domain confirmed on and their events
   *  subscribed. The gap to `childTargetsSeen` is traffic this log is blind to,
   *  except for targets counted in {@link childTargetsWithSpans}. */
  childTargetsSubscribed: number;
  /** Of the announced targets, how many have spans in this log. */
  childTargetsWithSpans: number;
  /** Human-readable restatement of the facts above. */
  note: string;
}

export type NetworkRecord =
  | NetworkSpanRecord
  | NetworkTruncationRecord
  | NetworkUnavailableRecord
  | NetworkCoverageRecord;

export interface NetworkRecorder {
  /**
   * CDP `Network.requestWillBeSent` sink. Never throws. `source` names the
   * child target the event arrived from (absent for the main-frame session).
   * Requests are merged per source because a `requestId` is unique only within
   * its target.
   */
  requestWillBeSent(params: unknown, source?: string): void;
  /** CDP `Network.responseReceived` sink. Never throws. */
  responseReceived(params: unknown, source?: string): void;
  /** CDP `Network.loadingFailed` sink. Never throws. */
  loadingFailed(params: unknown, source?: string): void;
  /**
   * CDP `Network.loadingFinished` sink. Never throws. A request holds
   * {@link quietMs} until its body has arrived, not just its headers: a page
   * that gets its headers at once and draws after `response.json()` is still
   * loading in between.
   */
  loadingFinished(params: unknown, source?: string): void;
  /** CDP `Network.dataReceived` sink. Never throws. Only byte counts are read, never the data. */
  dataReceived(params: unknown, source?: string): void;
  /**
   * Records why capture of the page's own session could not be wired. The first
   * reason wins. A child target's failure is not reported here; it shows as the
   * `childTargetsSeen`/`childTargetsSubscribed` gap.
   */
  markUnavailable(note: string): void;
  /** Records the outcome of the main session's `Network.enable` send. The first outcome wins. */
  markMainEnable(outcome: "confirmed" | "refused"): void;
  /** Records that a child target's Network domain is confirmed on and its
   *  events subscribed. Idempotent per target. */
  markChildSubscribed(targetId: string): void;
  /** Records that the page announced an out-of-process child target, whether or
   *  not its session could be subscribed. */
  markChildTargetSeen(targetId: string): void;
  /**
   * CDP `Page.frameNavigated` sink. Never throws. A page restored from the
   * back/forward cache sends no document request, so this is the only notice
   * that the main frame now shows another document.
   */
  frameNavigated(params: unknown): void;
  /**
   * Marks the start of an action: repeats are counted per action, see
   * {@link REPEAT_REQUEST_ANSWERS}.
   */
  actionBegan(): void;
  /**
   * How long, in ms, no request has been awaiting its response: 0 while one
   * is, `Infinity` before the first request. The web executor waits on it
   * before an evidence screenshot so a capture does not land mid-fetch.
   *
   * Streams and polls ({@link REPEAT_REQUEST_ANSWERS}) never count. With
   * `since` (a timestamp on the recorder's clock), a request that started
   * before it does not hold the clock at zero: it was in flight before the
   * action began, so the action's screenshot does not depend on it.
   */
  quietMs(since?: number): number;
  /**
   * The count of document, XHR and fetch requests seen so far. Never reset, so
   * two reads bracket the requests one action caused ({@link requestsSince}).
   */
  requestCursor(): number;
  /**
   * The requests seen since `cursor`, oldest first, from memory only: nothing
   * here reaches the log or the disk. `lost` says the ring evicted some.
   */
  requestsSince(cursor: number): { requests: SentRequest[]; lost: boolean };
  /** A snapshot, not a drain: markers first, then requests oldest first. */
  records(): NetworkRecord[];
  /**
   * The snapshot as JSONL, one record per line with a trailing newline. An
   * empty string when there is nothing to say (no span, eviction, unavailable
   * reason, announced child target or refused main enable): the evidence sink
   * treats a zero-byte artifact as a failed pull, so the writer skips the file
   * and an absent file means "attached, saw no requests".
   */
  toJsonl(): string;
}

/**
 * Hard bound on any URL written to the log. The log is pulled to the host as
 * evidence, and a string the page controls must not decide its size.
 */
export const CAPTURED_URL_MAX = 2048;

/** Media-type head kept from a `data:` URL, never the payload. */
const DATA_URL_MEDIA_TYPE_MAX = 120;

function bounded(url: string): string {
  return url.length <= CAPTURED_URL_MAX ? url : `${url.slice(0, CAPTURED_URL_MAX)}…<truncated>`;
}

/**
 * Redacts a URL with no `//` authority (`data:`, `blob:`, `about:`,
 * `javascript:`). The `protocol//host+pathname` recomposition used for
 * hierarchical URLs would fabricate a URL and keep a `data:` payload verbatim,
 * and that payload is a request body inlined into the URL.
 */
function redactOpaqueUrl(protocol: string, raw: string): string {
  const body = raw.slice(protocol.length);
  if (protocol === "data:") {
    // Everything after the first comma is the payload; the media type before it
    // carries no user data.
    const comma = body.indexOf(",");
    // Without a comma there is no media-type boundary to trust, so nothing is kept.
    if (comma === -1) return "data:<redacted>";
    return `data:${body.slice(0, Math.min(comma, DATA_URL_MEDIA_TYPE_MAX))},<redacted>`;
  }
  if (protocol === "blob:") {
    // `blob:<origin>/<uuid>`: the tail is a hierarchical URL.
    return `blob:${redactCapturedUrl(body)}`;
  }
  // `about:blank` / `about:srcdoc` carry no payload.
  if (protocol === "about:") return raw;
  // Anything else (`javascript:`, `filesystem:`, a custom scheme): the rest is
  // opaque and could be a script body or a token.
  return `${protocol}<redacted>`;
}

/**
 * Parsing `//host:443` under a synthetic `https:` drops the explicit port as
 * the default; from an http page that names a different port, so keep it.
 */
function keepExplicitPort(raw: string, host: string): string {
  const authority = /^\/\/(?:[^/?#]*@)?([^/?#]*)/.exec(raw)?.[1] ?? "";
  return authority.endsWith(":443") && !host.endsWith(":443") ? `${host}:443` : host;
}

/**
 * Redacts a URL for the captured log: origin and path are kept, query and
 * fragment are replaced with a visible marker, and basic-auth userinfo is
 * dropped. Query and fragment are where apps put tokens, invite codes and OAuth
 * callback state.
 *
 * Unlike the executor's `sanitizeSettledUrl` (executors/web.ts), the marker is
 * visible: silent removal would misrepresent the URL the browser requested.
 */
export function redactCapturedUrl(raw: string): string {
  if (raw === "") return raw;
  // A protocol-relative Location still has an authority (and possibly userinfo).
  const protocolRelative = raw.startsWith("//");
  try {
    const url = new URL(protocolRelative ? `https:${raw}` : raw);
    // Only a URL with an authority can be recomposed from its parsed parts.
    if (!url.href.slice(url.protocol.length).startsWith("//")) {
      return bounded(redactOpaqueUrl(url.protocol, raw));
    }
    const search = url.search === "" ? "" : "?<redacted>";
    const hash = url.hash === "" ? "" : "#<redacted>";
    url.username = "";
    url.password = "";
    return bounded(
      `${protocolRelative ? "" : url.protocol}//${protocolRelative ? keepExplicitPort(raw, url.host) : url.host}${url.pathname}${search}${hash}`,
    );
  } catch {
    // Never keep an unparsed authority that may contain credentials.
    if (protocolRelative) return "//<redacted>";
    // Unparseable (a relative Location header, a malformed URL): cut at `?` and
    // `#` by hand so a token-bearing tail is still scrubbed.
    const hashIdx = raw.indexOf("#");
    const tail = hashIdx === -1 ? "" : "#<redacted>";
    const head = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
    const qIdx = head.indexOf("?");
    return bounded(qIdx === -1 ? `${head}${tail}` : `${head.slice(0, qIdx)}?<redacted>${tail}`);
  }
}

function locationHeaderOf(headers: unknown): string | undefined {
  if (typeof headers !== "object" || headers === null) return undefined;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === "location" && typeof v === "string") return redactCapturedUrl(v);
  }
  return undefined;
}

/**
 * Byte length, not `String.length`: UTF-16 code units undercount non-ASCII
 * bodies. The string itself is never retained.
 */
function postDataByteLength(postData: string): number {
  return Buffer.byteLength(postData, "utf8");
}

/**
 * What one action's requests said they sent: the verb, where, and the NAMES of
 * the body's top-level fields (D5). Never a value, and never a query string,
 * which is where apps park tokens.
 */
export interface SentRequest {
  method: string;
  /** Scheme, host and path: no query, fragment or userinfo. */
  url: string;
  keys: string[];
}

/** Request kinds that carry something the app sent (not images, scripts or styles). */
const SENT_RESOURCE_TYPES: ReadonlySet<string> = new Set(["Document", "XHR", "Fetch"]);

/**
 * Bound on the in-memory request ring. Between two reads sit one action's
 * requests, which is tens; this only has to outlast a chatty page.
 */
export const SENT_RING_CAPACITY = 512;
const MAX_BODY_KEYS = 64;
const MAX_BODY_KEY_CHARS = 64;
/** A body past this is not parsed: its keys are not worth an unbounded parse. */
const MAX_BODY_PARSE_BYTES = 256 * 1024;

/**
 * The top-level field names of a request body, by its declared type: JSON
 * object keys, urlencoded names, multipart part names. Values are never read
 * out of the parse. Absent, unparseable and oversized bodies name nothing.
 */
export function bodyKeysOf(postData: string, contentType: string | undefined): string[] {
  if (postData === "" || postData.length > MAX_BODY_PARSE_BYTES) return [];
  const type = (contentType ?? "").toLowerCase();
  const keys: string[] = [];
  try {
    if (type.includes("multipart/form-data")) {
      for (const m of postData.matchAll(
        /content-disposition:\s*form-data;[^\r\n]*?\bname="([^"]*)"/gi,
      ))
        keys.push(m[1] ?? "");
    } else if (type.includes("json") || (type === "" && postData.trimStart().startsWith("{"))) {
      const parsed: unknown = JSON.parse(postData);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
        keys.push(...Object.keys(parsed));
    } else if (type.includes("x-www-form-urlencoded") || (type === "" && postData.includes("="))) {
      for (const name of new URLSearchParams(postData).keys()) keys.push(name);
    }
  } catch {
    return [];
  }
  return [...new Set(keys.filter((k) => k !== "").map((k) => k.slice(0, MAX_BODY_KEY_CHARS)))]
    .sort()
    .slice(0, MAX_BODY_KEYS);
}

function headerOf(headers: unknown, name: string): string | undefined {
  if (typeof headers !== "object" || headers === null) return undefined;
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name && typeof value === "string") return value;
  return undefined;
}

export interface NetworkRecorderOptions {
  cap?: number;
  /** Clock seam for tests. */
  now?: () => number;
  /**
   * Keep the sent-request ring (body-key parsing, 512 entries). Only the
   * control inventory reads it, so a suite without `browser.runOn` leaves it off.
   */
  trackSent?: boolean;
  /**
   * The page's current main frame, so the recorder can tell a navigation of
   * the page from an iframe's. Without it no request reads as one.
   */
  mainFrameId?: () => string | undefined;
}

/** Builds the session's network recorder. Pure: no I/O, no CDP, no listeners. */
export function createNetworkRecorder(opts: NetworkRecorderOptions = {}): NetworkRecorder {
  const cap = opts.cap ?? NETWORK_SPAN_CAP;
  const now = opts.now ?? Date.now;
  // Insertion order is request order, so the oldest key is the eviction victim.
  const spans = new Map<string, NetworkSpanRecord>();
  // Start times, for durationMs. An entry is deleted when its span is evicted
  // or resolves.
  const startedMs = new Map<string, number>();
  /** When a request last started or settled; the quiet clock counts from it. */
  let lastActivityMs = Number.NEGATIVE_INFINITY;
  /** In-flight requests that count for the quiet clock: key → start and identity. */
  const holding = new Map<
    string,
    {
      started: number;
      identity: string | undefined;
      /** Set at the headers: the declared body size, what has arrived, and which count to trust. */
      body?: { declared: number; arrived: number; encoded: boolean };
      method: string | undefined;
      /** The document that sent it; what a commit keeps is decided by it. */
      loader: string | undefined;
      /** Sent by the main frame itself, not by a frame or worker inside it. */
      main: boolean;
    }
  >();
  /** Identities in flight, to tell a repeat sent after its predecessor answered from a duplicate sent beside it. */
  const inFlight = new Set<string>();
  /** Identities that proved to be polls in the current main document. */
  const polls = new Set<string>();
  /**
   * The loader (document) the main frame shows, and the one it has asked for
   * but not yet committed, with that navigation's document request.
   *
   * Nothing of the shown page is forgotten until the new one commits. A
   * navigation can end without the page leaving (a download, a 204, a
   * cancel), and the page then still waits on everything it waited on before.
   */
  let shownLoader: string | undefined;
  /**
   * Documents the main frame showed and then left. Only a request from one of
   * these is known to be stale. A loader nothing announced is not presumed
   * so: a commit can go unheard, and that request may be the page on screen.
   */
  const replaced = new Set<string>();
  let navigation: { loader: string; key: string } | undefined;
  /** Answers per request identity in the current main document; see REPEAT_REQUEST_ANSWERS. */
  const answers = new Map<string, number>();
  /**
   * A digest, so neither a token-bearing URL nor a body outlives its event in
   * memory, and neither is ever logged. `undefined` when the event did not
   * carry the body it says the request has (Chromium omits a large one): such
   * a request cannot be told from a different one, so it is never a poll.
   */
  const identityOf = (
    method: string | undefined,
    request: { url?: unknown; postData?: unknown; hasPostData?: unknown },
  ): string | undefined => {
    if (typeof request.url !== "string") return undefined;
    const body = typeof request.postData === "string" ? request.postData : undefined;
    if (body === undefined && request.hasPostData === true) return undefined;
    return createHash("sha256")
      .update(`${method ?? "GET"}\n${request.url}\n`)
      .update(body ?? "")
      .digest("base64");
  };
  /**
   * The main frame now shows `loader`. What the page before it awaited will
   * never be drawn, and Chromium reports neither an answer nor a failure for
   * most of it, so it would hold the new page for the whole in-flight horizon.
   */
  const commit = (loader: string): void => {
    const left = new Set<string>();
    if (shownLoader !== undefined && shownLoader !== loader) left.add(shownLoader);
    // Also what the main frame was still waiting on: proof of a document
    // shown before this one even when its own commit was never heard.
    for (const held of holding.values())
      if (held.main && held.loader !== undefined && held.loader !== loader) left.add(held.loader);
    for (const gone of left) {
      replaced.add(gone);
      if (replaced.size > REPLACED_LOADERS_KEPT)
        replaced.delete(replaced.values().next().value as string);
    }
    // A page restored from the back/forward cache is shown again.
    replaced.delete(loader);
    shownLoader = loader;
    if (navigation?.loader === loader) navigation = undefined;
    for (const [key, held] of holding) if (held.loader !== loader) holding.delete(key);
    inFlight.clear();
    answers.clear();
    polls.clear();
    droppedStartMs = Number.NEGATIVE_INFINITY;
  };
  /**
   * When the newest pending request dropped to bound memory began. Whether it
   * ever finished is unknown, so a caller asking about that time is never told
   * the page is quiet.
   */
  let droppedStartMs = Number.NEGATIVE_INFINITY;
  /** Ends a counted request and moves the quiet clock. No-op for one that never counted. */
  const settleHeld = (key: string, at: number): void => {
    const held = holding.get(key);
    if (held === undefined) return;
    holding.delete(key);
    lastActivityMs = at;
    if (held.identity === undefined) return;
    inFlight.delete(held.identity);
    const seen = answers.get(held.identity);
    if (seen === undefined && answers.size >= REPEAT_COUNT_CAP) return;
    const count = (seen ?? 0) + 1;
    answers.set(held.identity, count);
    if (count >= REPEAT_REQUEST_ANSWERS && polls.size < REPEAT_COUNT_CAP) polls.add(held.identity);
  };
  /**
   * Tombstones for requests the cap already evicted. Re-admitting one from its
   * own later response would evict a live span to make room and count that too,
   * so `dropped` would overstate the loss and the survivors would be
   * response-only ghosts. Bounded like `spans`: a tombstone only has to outlive
   * the in-flight response of the request it names.
   */
  const evicted = new Set<string>();
  let dropped = 0;
  let unavailable: string | undefined;
  let mainEnable: "confirmed" | "refused" | "unknown" = "unknown";
  let mainSpansPresent = false;
  const childrenSubscribed = new Set<string>();
  const childrenWithSpans = new Set<string>();
  const childrenSeen = new Set<string>();
  const sentRing: SentRequest[] = [];
  let sentTotal = 0;

  const noteSent = (
    method: string | undefined,
    rawUrl: string,
    type: unknown,
    request: unknown,
  ) => {
    if (opts.trackSent !== true) return;
    if (typeof type !== "string" || !SENT_RESOURCE_TYPES.has(type) || method === undefined) return;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    const r = request as { postData?: unknown; headers?: unknown };
    const keys =
      typeof r.postData === "string"
        ? bodyKeysOf(r.postData, headerOf(r.headers, "content-type"))
        : [];
    sentRing.push({ method: method.toUpperCase(), url: `${url.origin}${url.pathname}`, keys });
    sentTotal++;
    if (sentRing.length > SENT_RING_CAPACITY) sentRing.shift();
  };

  /** Called only after the span landed, so a handler that threw mid-parse
   *  cannot leave a "spans present" fact with no span. */
  const noteSpanSource = (source: string | undefined): void => {
    if (source === undefined) mainSpansPresent = true;
    else childrenWithSpans.add(source);
  };

  const iso = (): string => new Date(now()).toISOString();

  /**
   * A CDP `requestId` is unique only within the target that issued it, so the
   * key includes the target. NUL cannot appear in either CDP identifier.
   */
  const keyOf = (source: string | undefined, requestId: string): string =>
    source === undefined ? requestId : `${source}\u0000${requestId}`;

  const rememberEvicted = (key: string): void => {
    evicted.add(key);
    if (evicted.size > cap) {
      const oldest = evicted.values().next().value;
      if (oldest !== undefined) evicted.delete(oldest);
    }
  };

  const addSpan = (key: string, span: NetworkSpanRecord): void => {
    if (spans.size >= cap && !spans.has(key)) {
      const oldest = spans.keys().next().value;
      if (oldest !== undefined) {
        spans.delete(oldest);
        startedMs.delete(oldest);
        // Not dropped from `holding`: the page may still be waiting on it,
        // however many requests have pushed it out of the log since.
        rememberEvicted(oldest);
        dropped += 1;
      }
    }
    spans.set(key, span);
  };

  /**
   * A response or failure can arrive for a request whose `requestWillBeSent`
   * was missed; synthesize the span so it is not dropped. An already evicted
   * request returns `undefined` and must not come back (see `evicted`).
   */
  const ensureSpan = (
    key: string,
    requestId: string,
    url: string,
    source: string | undefined,
  ): NetworkSpanRecord | undefined => {
    const existing = spans.get(key);
    if (existing !== undefined) return existing;
    if (evicted.has(key)) return undefined;
    const span: NetworkSpanRecord = { ts: iso(), requestId, url, outcome: "pending" };
    if (source !== undefined) span.target = source;
    addSpan(key, span);
    return span;
  };

  /**
   * Appends the leg that just answered with a 3xx, before the span advances to
   * the next hop. The leg's request side is passed in because
   * `redirectResponse` describes the response only, and when capture attached
   * mid-chain that request side was never observed.
   */
  const recordRedirectHop = (
    span: NetworkSpanRecord,
    redirectResponse: unknown,
    leg: { method?: string; postDataLength?: number },
  ): void => {
    if (typeof redirectResponse !== "object" || redirectResponse === null) return;
    const r = redirectResponse as {
      url?: unknown;
      status?: unknown;
      statusText?: unknown;
      headers?: unknown;
    };
    const hop: NetworkRedirectHop = {
      url: typeof r.url === "string" ? redactCapturedUrl(r.url) : span.url,
    };
    if (leg.method !== undefined) hop.method = leg.method;
    if (leg.postDataLength !== undefined) hop.postDataLength = leg.postDataLength;
    if (typeof r.status === "number") hop.status = r.status;
    if (typeof r.statusText === "string" && r.statusText !== "") hop.statusText = r.statusText;
    const location = locationHeaderOf(r.headers);
    if (location !== undefined) hop.location = location;
    span.redirects = [...(span.redirects ?? []), hop];
  };

  /**
   * Each clause of the note restates a fact (see {@link NetworkCoverageRecord}).
   * A refused enable with no untagged span cannot tell a quiet page from a lost
   * stream, so the note says the page's requests "may be missing".
   */
  const coverage = (): NetworkCoverageRecord => {
    const seen = childrenSeen.size;
    const subscribed = childrenSubscribed.size;
    const withSpans = childrenWithSpans.size;
    const mainClause = mainSpansPresent
      ? mainEnable === "confirmed"
        ? "main-frame Network events reached this log (Network.enable confirmed)"
        : mainEnable === "refused"
          ? "main-frame Network events reached this log even though the redundant Network.enable was refused (see the unavailable record)"
          : "main-frame Network events reached this log (the Network.enable outcome is unknown)"
      : mainEnable === "confirmed"
        ? "no main-frame request was recorded (Network.enable confirmed)"
        : mainEnable === "refused"
          ? "the main session's Network.enable was refused and no main-frame request was recorded — the refusal proves only its own refusal (the enable is redundant), so the page's own requests may be missing from this log (see the unavailable record)"
          : "the main session's Network.enable outcome is unknown and no main-frame request was recorded, so the page's own requests may be missing from this log";
    const missed = seen - subscribed;
    // An unsubscribed target can still have spans here: listeners are attached
    // before its `Network.enable` is attempted, so its events land when the
    // domain was already on. Blindness is the unsubscribed targets with no
    // spans. `Math.max` because a caller may tag a span with a source that was
    // never announced.
    const unconfirmedWithSpans = [...childrenWithSpans].filter(
      (id) => !childrenSubscribed.has(id),
    ).length;
    const blind = Math.max(0, missed - unconfirmedWithSpans);
    const childClause =
      seen === 0
        ? "no out-of-process child target (cross-origin iframe) was announced; nothing is claimed about frames that were never announced"
        : `${seen} out-of-process child target(s) (cross-origin iframes) announced, ${subscribed} subscribed, ${withSpans} with requests in this log${
            blind > 0
              ? `; requests made by the ${blind} unsubscribed target(s) are NOT in this log`
              : ""
          }${
            unconfirmedWithSpans > 0
              ? `; ${unconfirmedWithSpans} target(s) whose subscription was never confirmed have requests in this log anyway, so this log may still be missing some of theirs`
              : ""
          }; a child's requests made before its session became reachable are not in this log`;
    return {
      kind: "coverage",
      mainEnable,
      mainSpansPresent,
      childTargetsSeen: seen,
      childTargetsSubscribed: subscribed,
      childTargetsWithSpans: withSpans,
      note: `${mainClause}; ${childClause}`,
    };
  };

  const snapshot = (): NetworkRecord[] => {
    const out: NetworkRecord[] = [];
    if (unavailable !== undefined) {
      out.push({ kind: "unavailable", note: unavailable });
    }
    // No marker in two states: nothing observed with a confirmed or unknown
    // enable (the absent-file contract of toJsonl), and an unavailable-only
    // log, which already carries its reason.
    if (
      mainSpansPresent ||
      mainEnable === "refused" ||
      childrenSeen.size > 0 ||
      childrenSubscribed.size > 0 ||
      childrenWithSpans.size > 0 ||
      spans.size > 0
    ) {
      out.push(coverage());
    }
    if (dropped > 0) {
      out.push({
        kind: "truncated",
        dropped,
        cap,
        note: `${dropped} earlier request(s) evicted; the session network buffer cap (${cap}) was reached`,
      });
    }
    // Copies, including the nested redirect chain, so a consumer cannot mutate
    // live state.
    for (const span of spans.values()) {
      out.push(
        span.redirects === undefined
          ? { ...span }
          : { ...span, redirects: span.redirects.map((hop) => ({ ...hop })) },
      );
    }
    return out;
  };

  return {
    requestWillBeSent(params, source) {
      try {
        const p = params as {
          requestId?: unknown;
          request?: {
            method?: unknown;
            url?: unknown;
            postData?: unknown;
            hasPostData?: unknown;
            headers?: unknown;
          };
          type?: unknown;
          frameId?: unknown;
          loaderId?: unknown;
          redirectResponse?: unknown;
        };
        const requestId = p?.requestId;
        const request = p?.request;
        if (typeof requestId !== "string" || requestId === "" || request === undefined) return;
        const key = keyOf(source, requestId);
        if (evicted.has(key)) return;
        const method = typeof request.method === "string" ? request.method : undefined;
        if (typeof request.url === "string") noteSent(method, request.url, p.type, request);
        const url = typeof request.url === "string" ? redactCapturedUrl(request.url) : "";
        const startedAt = now();
        startedMs.set(key, startedAt);
        const inMainFrame =
          source === undefined &&
          typeof p.frameId === "string" &&
          p.frameId === opts.mainFrameId?.();
        const loaderId = typeof p.loaderId === "string" ? p.loaderId : undefined;
        if (inMainFrame && loaderId !== undefined) {
          // A redirect hop is the same loader again, not another navigation.
          if (p.type === "Document") {
            if (loaderId !== shownLoader) navigation = { loader: loaderId, key };
          } else if (loaderId === navigation?.loader) {
            // The new document is asking for its own resources, so it has
            // committed, whether or not `frameNavigated` was heard.
            commit(loaderId);
          }
        }
        const identity = identityOf(method, request);
        const stream = typeof p.type === "string" && STREAM_RESOURCE_TYPES.has(p.type);
        const poll = identity !== undefined && polls.has(identity);
        // A late request from a document already replaced, whose event was
        // still on its way here when the page changed.
        const outgoing = inMainFrame && loaderId !== undefined && replaced.has(loaderId);
        if (stream || poll || outgoing) holding.delete(key);
        else {
          // A duplicate sent while its twin is still in flight (three
          // components fetching one list) is not a repeat: it answers without
          // adding to the count.
          const twin = identity !== undefined && inFlight.has(identity);
          if (holding.size >= HOLDING_PRUNE_ABOVE) {
            for (const [heldKey, held] of holding)
              if (startedAt - held.started >= IN_FLIGHT_HORIZON_MS) {
                holding.delete(heldKey);
                droppedStartMs = Math.max(droppedStartMs, held.started);
              }
          }
          holding.set(key, {
            started: startedAt,
            identity: twin ? undefined : identity,
            method,
            loader: loaderId,
            main: inMainFrame,
          });
          if (identity !== undefined && !twin) inFlight.add(identity);
          lastActivityMs = startedAt;
        }
        const existing = spans.get(key);
        if (existing !== undefined) {
          // The same requestId fires again on a redirect hop. Record the leg that
          // just answered, then advance method/url and clear the previous leg's
          // response state. Without the reset the span could serialize as
          // `complete` with the prior hop's status while this leg is in flight.
          recordRedirectHop(existing, p.redirectResponse, {
            ...(existing.method !== undefined ? { method: existing.method } : {}),
            ...(existing.postDataLength !== undefined
              ? { postDataLength: existing.postDataLength }
              : {}),
          });
          existing.method = method;
          existing.url = url;
          // The body belongs to the leg: a 302 turns a POST into a bodyless GET.
          // The prior leg's length is on its hop.
          existing.postDataLength =
            typeof request.postData === "string" ? postDataByteLength(request.postData) : undefined;
          existing.status = undefined;
          existing.statusText = undefined;
          existing.fromCache = undefined;
          existing.durationMs = undefined;
          existing.redirectLocation = undefined;
          existing.failed = undefined;
          existing.errorText = undefined;
          existing.outcome = "pending";
          noteSpanSource(source);
          return;
        }
        const span: NetworkSpanRecord = { ts: iso(), requestId, url, outcome: "pending" };
        if (source !== undefined) span.target = source;
        if (method !== undefined) span.method = method;
        if (typeof p.type === "string") span.resourceType = p.type;
        if (typeof request.postData === "string")
          span.postDataLength = postDataByteLength(request.postData);
        addSpan(key, span);
        noteSpanSource(source);
        // Capture attached mid-chain: the request side of the earlier leg was
        // never observed.
        recordRedirectHop(span, p.redirectResponse, {});
      } catch {
        // A malformed CDP event must not break the session it describes.
      }
    },

    responseReceived(params, source) {
      try {
        const p = params as {
          requestId?: unknown;
          response?: {
            url?: unknown;
            status?: unknown;
            statusText?: unknown;
            fromDiskCache?: unknown;
            fromServiceWorker?: unknown;
            headers?: unknown;
            mimeType?: unknown;
          };
        };
        const requestId = p?.requestId;
        const response = p?.response;
        if (typeof requestId !== "string" || requestId === "" || response === undefined) return;
        const key = keyOf(source, requestId);
        const url = typeof response.url === "string" ? redactCapturedUrl(response.url) : "";
        const span = ensureSpan(key, requestId, url, source);
        if (span === undefined) return;
        noteSpanSource(source);
        if (span.url === "") span.url = url;
        if (typeof response.status === "number") span.status = response.status;
        if (typeof response.statusText === "string" && response.statusText !== "") {
          span.statusText = response.statusText;
        }
        if (response.fromDiskCache === true || response.fromServiceWorker === true) {
          span.fromCache = true;
        }
        const started = startedMs.get(key);
        const answeredAt = now();
        // The body is still to come, and the request holds until it has
        // arrived. `loadingFinished` alone cannot say so: Chromium never
        // sends it for a `fetch` whose body the page does not read (one that
        // only checks `response.ok`). So a body also counts as arrived once
        // its declared length is in, and one that cannot have a body ends
        // here. An event stream read with `fetch` declares that it has no
        // end. Any other body left open is waited for up to the caps and
        // reported: an endless download and a slow one look the same.
        const held = holding.get(key);
        if (held !== undefined) {
          const declared = Number(headerOf(response.headers, "content-length") ?? Number.NaN);
          const bodiless =
            held.method === "HEAD" || span.status === 204 || span.status === 304 || declared === 0;
          if (response.mimeType === "text/event-stream") {
            holding.delete(key);
            if (held.identity !== undefined) inFlight.delete(held.identity);
          } else if (bodiless) settleHeld(key, answeredAt);
          else if (Number.isFinite(declared))
            held.body = {
              declared,
              arrived: 0,
              // The declared length counts compressed bytes; unpacked ones
              // would reach it long before the body is in.
              encoded: headerOf(response.headers, "content-encoding") !== undefined,
            };
        }
        if (started !== undefined) {
          span.durationMs = answeredAt - started;
          startedMs.delete(key);
        }
        const status = span.status;
        // A 3xx delivered here is one the browser did not follow; a followed
        // redirect arrives on the next `requestWillBeSent` instead.
        if (status !== undefined && status >= 300 && status < 400) {
          const location = locationHeaderOf(response.headers);
          if (location !== undefined) span.redirectLocation = location;
        }
        // A later response must not turn an already failed request back to
        // `complete`.
        span.outcome = span.failed === true ? "failed" : "complete";
      } catch {
        // Best-effort, as above.
      }
    },

    loadingFailed(params, source) {
      try {
        const p = params as { requestId?: unknown; errorText?: unknown };
        const requestId = p?.requestId;
        if (typeof requestId !== "string" || requestId === "") return;
        const key = keyOf(source, requestId);
        // Before the log is consulted: a request pushed out of it still holds.
        settleHeld(key, now());
        if (navigation?.key === key) navigation = undefined;
        // `loadingFailed` carries no URL; the span has one unless the request
        // itself was never seen.
        const span = ensureSpan(key, requestId, "", source);
        if (span === undefined) return;
        noteSpanSource(source);
        startedMs.delete(key);
        span.failed = true;
        span.errorText = typeof p.errorText === "string" ? p.errorText : "unknown";
        span.outcome = "failed";
      } catch {
        // Best-effort, as above.
      }
    },

    markUnavailable(note) {
      // Touches no coverage fact: untagged spans prove whether main-frame events
      // arrived, not the wiring step that failed.
      if (unavailable === undefined) unavailable = note;
    },

    markMainEnable(outcome) {
      if (mainEnable === "unknown") mainEnable = outcome;
    },

    markChildSubscribed(targetId) {
      childrenSubscribed.add(targetId);
    },

    markChildTargetSeen(targetId) {
      childrenSeen.add(targetId);
    },

    dataReceived(params, source) {
      try {
        const p = params as {
          requestId?: unknown;
          dataLength?: unknown;
          encodedDataLength?: unknown;
        };
        if (typeof p?.requestId !== "string") return;
        const key = keyOf(source, p.requestId);
        const body = holding.get(key)?.body;
        if (body === undefined) return;
        const bytes = body.encoded ? p.encodedDataLength : p.dataLength;
        if (typeof bytes === "number" && bytes > 0) body.arrived += bytes;
        if (body.arrived >= body.declared) settleHeld(key, now());
      } catch {
        // Best-effort, as above.
      }
    },

    loadingFinished(params, source) {
      try {
        const requestId = (params as { requestId?: unknown })?.requestId;
        if (typeof requestId !== "string" || requestId === "") return;
        const key = keyOf(source, requestId);
        settleHeld(key, now());
        // A document commits before its body is in, so one that finished
        // without committing (a 204) was never going to replace the page.
        if (navigation?.key === key) navigation = undefined;
      } catch {
        // Best-effort, as above.
      }
    },

    frameNavigated(params) {
      try {
        const frame = (
          params as { frame?: { id?: unknown; parentId?: unknown; loaderId?: unknown } }
        )?.frame;
        if (frame === undefined || frame.parentId !== undefined) return;
        if (typeof frame.id !== "string" || frame.id !== opts.mainFrameId?.()) return;
        if (typeof frame.loaderId !== "string" || frame.loaderId === shownLoader) return;
        // Also how a page restored from the back/forward cache is noticed: it
        // commits with no document request of its own.
        commit(frame.loaderId);
      } catch {
        // Best-effort, as above.
      }
    },

    actionBegan() {
      answers.clear();
    },

    quietMs(since) {
      const at = now();
      if (since !== undefined && droppedStartMs >= since) return 0;
      for (const { started } of holding.values()) {
        if (since !== undefined) {
          if (started >= since) return 0;
        } else if (at - started < IN_FLIGHT_HORIZON_MS) return 0;
      }
      return Math.max(0, at - lastActivityMs);
    },

    requestCursor: () => sentTotal,

    requestsSince(cursor) {
      const oldest = sentTotal - sentRing.length;
      const from = Math.max(cursor, oldest);
      return {
        requests: sentRing.slice(from - oldest).map((r) => ({ ...r, keys: [...r.keys] })),
        lost: cursor < oldest,
      };
    },

    records: snapshot,

    toJsonl() {
      const records = snapshot();
      if (records.length === 0) return "";
      return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
    },
  };
}
