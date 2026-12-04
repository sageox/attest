/**
 * Reads OSC 7501 (Program Status) and OSC 7577 (Program Resume) reports out of
 * a process's raw output, so evidence can show what a program said about
 * itself. It only observes: output is never modified, and a resume command is
 * never run.
 *
 * Wire formats, followed to the byte:
 * - https://www.superlogical.com/rex/docs/build/program-status (rev 0.4)
 * - https://www.superlogical.com/rex/docs/build/program-resume (rev 0.5)
 */
import { isUtf8 } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ProcessStream } from "./process-types.js";

export type ProgramState = "idle" | "working" | "done" | "blocked" | "error";
export type ProgramBlockedKind = "permission" | "question" | "auth";

/** One accepted OSC 7501 report, decoded. */
export interface ProgramStatusEvent {
  protocol: "program-status";
  stream: ProcessStream;
  /** Byte offset of the report's ESC in its stream, counting every byte fed. */
  offset: number;
  /** `options.now()` when the terminator arrived. */
  atMs: number;
  /**
   * 1-based number of this report among every report the reader accepted, set
   * when it is accepted. Stays with the report after the log evicts it, so a
   * live record always knows where it sits for an `after` wait.
   */
  seq: number;
  /** Record path; "" is the root record. */
  id: string;
  state: ProgramState | "clear";
  /** Only for `blocked`; otherwise null. */
  kind: ProgramBlockedKind | null;
  /** 0–100 for `working`/`blocked`; null is indeterminate (or not applicable). */
  progress: number | null;
  app: string | null;
  title: string | null;
  /** The decoded `msg`. */
  message: string | null;
  revision: "0.4";
}

/** One OSC 7577 declaration. Never executed by anything in Attest. */
export interface ProgramResumeEvent {
  protocol: "program-resume";
  stream: ProcessStream;
  offset: number;
  atMs: number;
  /** As for a status report: its number among all accepted reports. */
  seq: number;
  /** The mac matched `options.resumeToken`; false when no token was given. */
  verified: boolean;
  pid: number;
  time: number;
  /** Decoded; null for `clear`. */
  argv: string[] | null;
  cwd: string | null;
  clear: boolean;
  need: string[];
  revision: "0.5";
}

export type ProgramEvent = ProgramStatusEvent | ProgramResumeEvent;

export interface ProgramStatusReaderOptions {
  /** The OSC7577_TOKEN given to this process, if any. */
  resumeToken?: string;
  /** Monotonic clock in ms; tests inject it. Defaults to performance.now(). */
  now?: () => number;
  /** Cap on retained events; oldest dropped first, and `dropped` counts them. Default 256. */
  maxEvents?: number;
  /**
   * Called with each report as it is accepted, before the next byte is read.
   * A caller that must not miss a report (a wait for one after a given seq)
   * reads it here, because one chunk can hold more reports than the log keeps.
   */
  onAccept?: (event: ProgramEvent) => void;
}

const ESC = 0x1b;
const BEL = 0x07;
const OPEN_BRACKET = 0x5d; // "]": ESC ] opens an OSC
const BACKSLASH = 0x5c; // "\": ESC \ is ST

// OSC 7501 caps the whole sequence, ESC ] through ST, at 4096 bytes. OSC 7577
// requires accepting at least 2048 and allows more, so one cap serves both and
// bounds what a stream ever holds.
const MAX_SEQUENCE_BYTES = 4096;
const OPENER_BYTES = 2;
// The most body a sequence can carry and still fit with the one-byte BEL.
const MAX_BODY_BYTES = MAX_SEQUENCE_BYTES - OPENER_BYTES - 1;
const STATUS_PREFIX = Buffer.from("7501;", "latin1");
const RESUME_PREFIX = Buffer.from("7577;", "latin1");
const PREFIX_BYTES = STATUS_PREFIX.length;

// The spec's record ceiling, which is also why 256 events is the default.
const MAX_RECORDS = 256;
const DEFAULT_MAX_EVENTS = 256;

const KEY = /^[a-z]+$/;
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const APP = /^[A-Za-z0-9_.+-]{1,32}$/;
const ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const PROGRESS = /^[0-9]{1,3}$/;
const MAC = /^[0-9a-f]{64}$/;

const STATES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "done",
  "blocked",
  "error",
  "clear",
]);
const KINDS: ReadonlySet<string> = new Set(["permission", "question", "auth"]);
// A 7577 `need` naming any key outside this set must be rejected.
const RESUME_KEYS: ReadonlySet<string> = new Set([
  "pid",
  "time",
  "mac",
  "argv",
  "cwd",
  "clear",
  "need",
]);

// 7501 limits: each one breached discards the whole report.
const MAX_KEY_BYTES = 16;
const MAX_ID_BYTES = 128;
const MAX_ID_DEPTH = 8;
const MAX_ENCODED: Readonly<Record<string, number>> = { msg: 2732, title: 256, app: 32, id: 128 };
const MAX_MESSAGE_BYTES = 2048;
const MAX_TITLE_BYTES = 192;

type Phase = "text" | "escape" | "body" | "body-escape";

interface StreamParser {
  /** Bytes fed to this stream so far. */
  offset: number;
  phase: Phase;
  /** Where the latest ESC was seen; becomes `start` if an OSC follows it. */
  escapeAt: number;
  start: number;
  body: Buffer | null;
  length: number;
}

interface Arrival {
  stream: ProcessStream;
  offset: number;
  atMs: number;
}

const INVALID = Symbol("invalid");

export class ProgramStatusReader {
  private readonly token: string | null;
  private readonly now: () => number;
  private readonly maxEvents: number;
  private readonly onAccept: ((event: ProgramEvent) => void) | undefined;
  private readonly parsers = new Map<ProcessStream, StreamParser>();
  private readonly log: ProgramEvent[] = [];
  // Map order is update order: every update deletes then re-inserts, so the
  // first key is the least recently updated record the spec evicts at the cap.
  private readonly live = new Map<string, ProgramStatusEvent>();
  private latestStatus: ProgramStatusEvent | null = null;
  private latestResume: ProgramResumeEvent | null = null;
  private readonly counts = { accepted: 0, rejected: 0, dropped: 0, queries: 0 };

  constructor(options: ProgramStatusReaderOptions = {}) {
    // An empty token proves nothing (anyone can hash with it), so it means none.
    this.token = options.resumeToken ? options.resumeToken : null;
    this.now = options.now ?? (() => performance.now());
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1)
      throw new RangeError(`maxEvents must be a positive integer, got ${maxEvents}`);
    this.maxEvents = maxEvents;
    this.onAccept = options.onAccept;
  }

  /** Feed raw output bytes; chunks may split a sequence anywhere. */
  feed(stream: ProcessStream, chunk: Uint8Array | string): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const parser = this.parser(stream);
    const base = parser.offset;
    let at = 0;
    while (at < bytes.length) {
      if (parser.phase === "text") {
        // Plain output is most of what arrives; jump straight to the next ESC.
        const next = bytes.indexOf(ESC, at);
        if (next < 0) break;
        parser.escapeAt = base + next;
        parser.phase = "escape";
        at = next + 1;
        continue;
      }
      this.step(stream, parser, bytes[at], base + at);
      at += 1;
    }
    parser.offset = base + bytes.length;
  }

  /** The stream ended; an unterminated report is discarded and counted as rejected. */
  end(stream: ProcessStream): void {
    const parser = this.parsers.get(stream);
    if (!parser) return;
    if (parser.phase === "body" || parser.phase === "body-escape") this.abandon(parser);
    parser.phase = "text";
    parser.body = null;
  }

  /** Accepted events in arrival order (bounded by maxEvents). */
  events(): readonly ProgramEvent[] {
    return [...this.log];
  }

  /** Live records after replace/clear semantics, keyed by id. */
  records(): ReadonlyMap<string, ProgramStatusEvent> {
    return new Map(this.live);
  }

  /** The most recent accepted 7501 event that is not `clear`, or null. */
  current(): ProgramStatusEvent | null {
    return this.latestStatus;
  }

  /** Latest verified 7577 declaration; its owner's `clear` resets it to null. */
  resume(): ProgramResumeEvent | null {
    return this.latestResume;
  }

  /**
   * rejected: reports a terminal would discard (malformed, oversized, cut off,
   * control characters, a mac that does not match the token). dropped: events
   * evicted by maxEvents. queries: `OSC 7501 ; ?` feature detection.
   */
  stats(): { accepted: number; rejected: number; dropped: number; queries: number } {
    return { ...this.counts };
  }

  private parser(stream: ProcessStream): StreamParser {
    let parser = this.parsers.get(stream);
    if (!parser) {
      parser = { offset: 0, phase: "text", escapeAt: 0, start: 0, body: null, length: 0 };
      this.parsers.set(stream, parser);
    }
    return parser;
  }

  private step(stream: ProcessStream, parser: StreamParser, byte: number, at: number): void {
    if (parser.phase === "body-escape") {
      if (byte === BACKSLASH) {
        this.finish(stream, parser, 2);
        return;
      }
      // An ESC that is not ST cuts the report off, and may open the next one.
      this.abandon(parser);
      parser.phase = "escape";
    }
    if (parser.phase === "escape") {
      if (byte === OPEN_BRACKET) {
        parser.phase = "body";
        parser.start = parser.escapeAt;
        parser.length = 0;
        parser.body ??= Buffer.alloc(MAX_BODY_BYTES);
      } else if (byte === ESC) parser.escapeAt = at;
      else parser.phase = "text";
      return;
    }
    // Here the phase is "body": feed skips plain text without stepping.
    if (byte === BEL) this.finish(stream, parser, 1);
    else if (byte === ESC) {
      parser.escapeAt = at;
      parser.phase = "body-escape";
    } else if (parser.length === MAX_BODY_BYTES) {
      // Abandoned at the cap, not buffered to the end: memory stays bounded,
      // and the rest of the oversized body is scanned as plain output.
      this.abandon(parser);
    } else {
      (parser.body as Buffer)[parser.length] = byte;
      parser.length += 1;
      // Every other OSC (titles, hyperlinks, colors) is left alone.
      if (parser.length <= PREFIX_BYTES && !ownPrefix(parser)) parser.phase = "text";
    }
  }

  private abandon(parser: StreamParser): void {
    // A body still inside its prefix was never one of ours.
    if (parser.length >= PREFIX_BYTES) this.counts.rejected += 1;
    parser.phase = "text";
  }

  private finish(stream: ProcessStream, parser: StreamParser, terminatorBytes: number): void {
    parser.phase = "text";
    if (parser.length < PREFIX_BYTES) return;
    if (OPENER_BYTES + parser.length + terminatorBytes > MAX_SEQUENCE_BYTES) {
      this.counts.rejected += 1;
      return;
    }
    const body = parser.body as Buffer;
    // latin1 maps each byte to one character, so the 7577 mac is computed over
    // exactly the bytes received, and a non-ASCII byte simply fails the grammar.
    const text = body.toString("latin1", PREFIX_BYTES, parser.length);
    const arrival = { stream, offset: parser.start, atMs: this.now() };
    if (body[2] === STATUS_PREFIX[2]) this.status(text, arrival);
    else this.resumeReport(text, arrival);
  }

  private status(body: string, arrival: Arrival): void {
    if (body === "?") {
      this.counts.queries += 1;
      return;
    }
    const event = parseStatus(body, arrival);
    if (!event) {
      this.counts.rejected += 1;
      return;
    }
    this.record(event);
    if (event.state === "clear") {
      // The root record's subtree is every record.
      for (const id of [...this.live.keys()])
        if (event.id === "" || id === event.id || id.startsWith(`${event.id}/`))
          this.live.delete(id);
      return;
    }
    if (!this.live.delete(event.id) && this.live.size >= MAX_RECORDS) {
      const oldest = this.live.keys().next().value;
      if (oldest !== undefined) this.live.delete(oldest);
    }
    this.live.set(event.id, event);
    this.latestStatus = event;
  }

  private resumeReport(body: string, arrival: Arrival): void {
    if (body === "?") return; // reserved by the spec; ignored, not counted
    const macAt = body.lastIndexOf(":mac=");
    const mac = macAt < 0 ? "" : body.slice(macAt + 5);
    if (!MAC.test(mac)) {
      this.counts.rejected += 1;
      return;
    }
    const signed = body.slice(0, macAt);
    // Checked before anything is decoded, as the spec orders it. A mismatch is
    // dropped rather than kept as unverified: printed text (a cat'ed log, a
    // replayed recording) is exactly what the token exists to tell apart.
    if (this.token !== null && !macMatches(signed, mac, this.token)) {
      this.counts.rejected += 1;
      return;
    }
    const verified = this.token !== null;
    const parsed = parseResume(signed);
    if ("owner" in parsed) {
      this.counts.rejected += 1;
      // A verified report that fails validation still means the owner's
      // command changed, so the spec removes the owner's record.
      if (verified && parsed.owner !== null && this.latestResume?.pid === parsed.owner)
        this.latestResume = null;
      return;
    }
    const event: ProgramResumeEvent = {
      protocol: "program-resume",
      ...arrival,
      seq: 0, // numbered when accepted (record)
      verified,
      ...parsed,
      revision: "0.5",
    };
    this.record(event);
    if (!verified) return;
    if (!event.clear) this.latestResume = event;
    else if (this.latestResume?.pid === event.pid) this.latestResume = null;
  }

  private record(event: ProgramEvent): void {
    this.counts.accepted += 1;
    event.seq = this.counts.accepted;
    this.log.push(event);
    if (this.log.length > this.maxEvents) {
      this.log.shift();
      this.counts.dropped += 1;
    }
    this.onAccept?.(event);
  }
}

function ownPrefix(parser: StreamParser): boolean {
  const body = parser.body as Buffer;
  const matches = (prefix: Buffer): boolean => {
    for (let at = 0; at < parser.length; at += 1) if (body[at] !== prefix[at]) return false;
    return true;
  };
  return matches(STATUS_PREFIX) || matches(RESUME_PREFIX);
}

// The 7501 spec removes whitespace around keys and values; the value alphabet
// has none, so only the edges are trimmed.
function trimBlanks(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, "");
}

function parseStatus(body: string, arrival: Arrival): ProgramStatusEvent | null {
  const pairs = new Map<string, string>();
  for (const pair of body.split(":")) {
    const equals = pair.indexOf("=");
    if (equals < 0) continue;
    const key = trimBlanks(pair.slice(0, equals));
    const value = trimBlanks(pair.slice(equals + 1));
    // A malformed pair is skipped; the rest of the report still counts. Not
    // an id: without it the report would address the root record, and a
    // `clear` there removes every record. The spec ignores such a report.
    if (!KEY.test(key) || !VALUE.test(value)) {
      if (key === "id") return null;
      continue;
    }
    // A limit is checked on every pair, before any record is touched.
    if (key.length > MAX_KEY_BYTES || value.length > (MAX_ENCODED[key] ?? Number.POSITIVE_INFINITY))
      return null;
    pairs.set(key, value);
  }
  const state = pairs.get("state");
  // Unknown states are refused, so a state added later never reads as another.
  if (state === undefined || !STATES.has(state)) return null;
  const id = pairs.get("id") ?? "";
  // A bad id is refused rather than falling back to the root, which it would overwrite.
  if (pairs.has("id") && !isRecordId(id)) return null;
  const title = optionalText(pairs.get("title"), MAX_TITLE_BYTES);
  const message = optionalText(pairs.get("msg"), MAX_MESSAGE_BYTES);
  if (title === INVALID || message === INVALID) return null;
  // kind, progress and app are treated as absent when out of place or out of range.
  const kind = pairs.get("kind");
  const progress = pairs.get("progress");
  const app = pairs.get("app");
  const busy = state === "working" || state === "blocked";
  return {
    protocol: "program-status",
    ...arrival,
    seq: 0, // numbered when accepted (record)
    id,
    state: state as ProgramState | "clear",
    kind:
      state === "blocked" && kind !== undefined && KINDS.has(kind)
        ? (kind as ProgramBlockedKind)
        : null,
    progress:
      busy && progress !== undefined && PROGRESS.test(progress) && Number(progress) <= 100
        ? Number(progress)
        : null,
    app: app !== undefined && APP.test(app) ? app : null,
    title,
    message,
    revision: "0.4",
  };
}

function isRecordId(id: string): boolean {
  if (id.length > MAX_ID_BYTES) return false;
  const segments = id.split("/");
  return segments.length <= MAX_ID_DEPTH && segments.every((segment) => ID_SEGMENT.test(segment));
}

function optionalText(
  encoded: string | undefined,
  maxBytes: number,
): string | null | typeof INVALID {
  return encoded === undefined ? null : decodeText(encoded, maxBytes);
}

/**
 * Standard base64 (padding optional, but correct when present) of UTF-8 text
 * with no control characters. Both specs share this rule.
 */
function decodeText(encoded: string, maxBytes = Number.POSITIVE_INFINITY): string | typeof INVALID {
  if (!BASE64.test(encoded)) return INVALID;
  if (encoded.includes("=") ? encoded.length % 4 !== 0 : encoded.length % 4 === 1) return INVALID;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxBytes || !isUtf8(bytes)) return INVALID;
  const text = bytes.toString("utf8");
  return hasControlCharacter(text) ? INVALID : text;
}

// C0, DEL and C1: newline and tab included, since both values are one line.
function hasControlCharacter(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f)) return true;
  }
  return false;
}

function macMatches(signed: string, mac: string, token: string): boolean {
  const expected = createHash("sha256")
    .update(signed, "latin1")
    .update(`:${token}`, "utf8")
    .digest("hex");
  return timingSafeEqual(Buffer.from(expected, "latin1"), Buffer.from(mac, "latin1"));
}

type ResumeFields = Pick<ProgramResumeEvent, "pid" | "time" | "argv" | "cwd" | "clear" | "need">;

function positiveInteger(value: string | undefined): number | null {
  if (value === undefined || !POSITIVE_INTEGER.test(value)) return null;
  const number = Number(value);
  // Too large to represent is the same as absent: no owner, no usable time.
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * The 7577 body before `:mac=`, parsed strictly: any malformed or repeated
 * pair, or any value that does not fit its key, rejects the whole report.
 * A failure carries the owner pid when one is readable.
 */
function parseResume(signed: string): ResumeFields | { owner: number | null } {
  const pairs = new Map<string, string>();
  const repeated = new Set<string>();
  let malformed = false;
  for (const pair of signed.split(":")) {
    const equals = pair.indexOf("=");
    const key = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    if (equals < 0 || !KEY.test(key) || !VALUE.test(value)) {
      malformed = true;
      continue;
    }
    // `mac` may appear only once, as the final key.
    if (pairs.has(key) || key === "mac") repeated.add(key);
    pairs.set(key, value);
  }
  const pid = repeated.has("pid") ? null : positiveInteger(pairs.get("pid"));
  const time = repeated.has("time") ? null : positiveInteger(pairs.get("time"));
  // Without a usable time a terminal ignores the report, so it has no owner to clear.
  const failed = { owner: time === null ? null : pid };
  if (malformed || repeated.size > 0 || pid === null || time === null) return failed;

  const need = pairs.has("need") ? (pairs.get("need") as string).split(",") : [];
  if (!need.every((key) => KEY.test(key) && RESUME_KEYS.has(key))) return failed;

  const argvValue = pairs.get("argv");
  const clearValue = pairs.get("clear");
  if ((argvValue === undefined) === (clearValue === undefined)) return failed;
  if (clearValue !== undefined && clearValue !== "1") return failed;

  let argv: string[] | null = null;
  if (argvValue !== undefined) {
    const decoded = argvValue.split(",").map((element) => decodeText(element));
    if (!decoded.every((element): element is string => element !== INVALID)) return failed;
    if (!isCommand(decoded[0] as string)) return failed;
    argv = decoded;
  }

  let cwd: string | null = null;
  const cwdValue = pairs.get("cwd");
  if (cwdValue !== undefined) {
    const decoded = decodeText(cwdValue);
    if (decoded === INVALID || !decoded.startsWith("/")) return failed;
    cwd = decoded;
  }

  return { pid, time, argv, cwd, clear: clearValue !== undefined, need };
}

// A bare command name (looked up on PATH, never an option) or an absolute path;
// a relative path would resolve against whatever directory a resume starts in.
function isCommand(command: string): boolean {
  if (command.startsWith("/")) return true;
  return command !== "" && !command.includes("/") && !command.startsWith("-");
}

/** Reads output already in memory: all of stdout, then all of stderr. */
export function readProgramEvents(
  stdout: string,
  stderr: string,
  options?: ProgramStatusReaderOptions,
): ProgramStatusReader {
  const reader = new ProgramStatusReader(options);
  reader.feed("stdout", stdout);
  reader.end("stdout");
  reader.feed("stderr", stderr);
  reader.end("stderr");
  return reader;
}

/** A 7577 mac exactly as the spec defines it: SHA-256 of `<body before ":mac=">:<token>`, hex. */
export function programResumeMac(bodyBeforeMac: string, token: string): string {
  return createHash("sha256").update(`${bodyBeforeMac}:${token}`, "utf8").digest("hex");
}

/** A fresh token: 43 characters of [A-Za-z0-9_-] (256 random bits), inside the spec's 22–64. */
export function newProgramResumeToken(): string {
  return randomBytes(32).toString("base64url");
}
