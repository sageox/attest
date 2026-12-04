import { StringDecoder } from "node:string_decoder";
import type { ProcessMatch, ProcessRange, ProcessWait } from "./process-types.js";
import { CSI_OPENING, plainSpellings, stripCsiSequences, writtenSpellings } from "./redaction.js";

// The same per-stream budget as legacy run, also bounding unfinished prompts.
export const PROCESS_STREAM_BYTES = 2 * 1024 * 1024;
export class ProcessFault extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const ESC = String.fromCharCode(0x1b);
// As much text as is read again with the next chunk while a sequence may be
// running into a known secret. Past it the sequence is left as written.
const MAX_UNDECIDED_SEQUENCE = 4096;

/** Append/evict only incoming bytes; flatten the retained window on demand. */
class BoundedText {
  private chunks: Array<{ bytes: Buffer; units: number } | undefined> = [];
  private head = 0;
  private bytes = 0;
  private cached: string | null = "";
  length = 0;

  // The last evicted byte determines whether the retained head starts a line.
  append(text: string): boolean | null {
    if (!text) return null;
    this.cached = null;
    const bytes = Buffer.from(text);
    this.chunks.push({ bytes, units: text.length });
    this.bytes += bytes.length;
    this.length += text.length;
    let removedNewline: boolean | null = null;
    while (this.bytes > PROCESS_STREAM_BYTES) {
      const first = this.chunks[this.head];
      if (!first) break;
      let cut = Math.min(first.bytes.length, this.bytes - PROCESS_STREAM_BYTES);
      // Decoded chunks contain complete code points; eviction must too, or
      // cursor offsets and the visible UTF-8 tail would disagree.
      while (cut < first.bytes.length && ((first.bytes[cut] ?? 0) & 0xc0) === 0x80) cut++;
      removedNewline = first.bytes[cut - 1] === 0x0a;
      this.bytes -= cut;
      if (cut === first.bytes.length) {
        this.length -= first.units;
        this.chunks[this.head++] = undefined;
      } else {
        const units = first.bytes.subarray(0, cut).toString("utf8").length;
        this.length -= units;
        const tail = first.bytes.subarray(cut);
        this.chunks[this.head] = {
          // A single oversized write must not pin its entire backing allocation.
          bytes: first.bytes.length > PROCESS_STREAM_BYTES ? Buffer.from(tail) : tail,
          units: first.units - units,
        };
      }
    }
    // Reclaim deque slots geometrically, without shifting every retained chunk
    // on every append after the stream reaches its cap.
    if (this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
    return removedNewline;
  }

  text(): string {
    if (this.cached === null) {
      const chunks: Buffer[] = [];
      for (let i = this.head; i < this.chunks.length; i++) {
        const chunk = this.chunks[i];
        if (chunk) chunks.push(chunk.bytes);
      }
      this.cached = Buffer.concat(chunks, this.bytes).toString("utf8");
    }
    return this.cached;
  }
}

// Whether `text`, which ends a line, ends with the opening of a known secret
// that runs on past it. An opening of line breaks alone does not count.
// The comparisons are budgeted by the characters they read: a secret of
// thousands of repeated lines would otherwise cost its length squared, and it
// can be a value a server chose. Past the budget the answer is yes.
function endsInsideSecret(text: string, secrets: readonly string[]): boolean {
  let work = 0;
  for (const secret of secrets) {
    const longest = Math.min(secret.length - 1, text.length);
    for (
      let end = secret.lastIndexOf("\n", longest - 1);
      end >= 0;
      end = secret.lastIndexOf("\n", end - 1)
    ) {
      work += end + 1;
      if (work > OMITTED_MATCH_WORK_PER_CHAR * text.length + OMITTED_MATCH_WORK_BASE) return true;
      if (!text.endsWith(secret.slice(0, end + 1))) continue;
      if (/[^\r\n]/.test(secret.slice(0, end + 1))) return true;
      break;
    }
  }
  return false;
}
// A real multi-line secret (a PEM key) has tens of lines: tens of comparisons
// of at most the kept text. 64 kept-texts of reading covers that many times over.
const OMITTED_MATCH_WORK_PER_CHAR = 64;
const OMITTED_MATCH_WORK_BASE = 65_536;

/** How much dropped output is kept to tell what it ended inside: the longest secret. */
function omittedReach(secrets: readonly string[]): number {
  return secrets.reduce((most, secret) => Math.max(most, secret.length), WRAPPED_LINE_END_REACH);
}

// The line end the redactor joins across; see `WRAPPED_BASE64_BREAK` there.
const WRAPPED_BASE64_LINE_END = /[A-Za-z0-9+/_-]{60}\r?\n$/;
// 60 characters and a CRLF.
const WRAPPED_LINE_END_REACH = 62;
// RFC 5322's line limit; wrapped base64 is 64 or 76 columns in practice.
const MAX_WRAPPED_LINE = 1000;
// The lines that open and close a PEM private key, as the redactor's rule reads them.
const PRIVATE_KEY_LINE = /-----(BEGIN|END) (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;

/**
 * The spellings of each secret a colour code is left in for when it runs into
 * one: as registered, trimmed, and without CSI sequences.
 */
export function withTrimmed(secrets: readonly string[]): readonly string[] {
  return writtenSpellings(secrets).filter(Boolean);
}

/** Positions count decoded UTF-16 units, so RegExp offsets and cursors agree. */
export class ProcessOutputHistory {
  private raw = new BoundedText();
  start = 0;
  end = 0;
  ended = false;
  private partialHead = false;
  private decoder = new StringDecoder("utf8");
  private evidence = new BoundedText();
  private pending = "";
  private pendingBytes = 0;
  private pendingHasLine = false;
  private omittingLine = false;
  // The end of what was last omitted, to tell whether the omitted line was one
  // of a wrapped base64 block.
  private omittedTail = "";
  // Whether the last complete line pending is a line of wrapped base64. Tracked
  // per chunk so a long held block is not rescanned on every append.
  private holdingWrapped = false;
  // Whether a PEM private key block is open in what is pending. The redactor
  // masks a block from its BEGIN line on, so a BEGIN line published ahead of
  // its body would leave the body with nothing to match it by.
  private holdingPrivateKey = false;
  private pendingTail = "";
  private omittedLineLength = 0;
  private omitted = false;
  // The opening of a CSI sequence the last chunk ended inside.
  private cutSequence = "";
  constructor(
    private readonly redact: (s: string) => string,
    /** Every known secret value, or a live reader of them: a value learned
     *  while the process runs must frame its later output too. */
    secrets: readonly string[] | (() => readonly string[]),
    private readonly captureEvidence = true,
  ) {
    if (typeof secrets === "function") {
      this.knownSecrets = () => plainSpellings(secrets()).filter(Boolean);
      this.writtenSecrets = () => withTrimmed(secrets());
    } else {
      const fixed = plainSpellings(secrets).filter(Boolean);
      const written = withTrimmed(secrets);
      this.knownSecrets = () => fixed;
      this.writtenSecrets = () => written;
    }
  }
  // Every spelling the redactor matches: what a line is held back for.
  private readonly knownSecrets: () => readonly string[];
  // The spellings a colour code is left in for; see `stripCsiSequences`.
  private readonly writtenSecrets: () => readonly string[];
  get text(): string {
    return this.raw.text();
  }
  append(chunk: Buffer): void {
    this.add(this.decoder.write(chunk));
  }
  finish(): void {
    if (this.ended) return;
    this.add(this.decoder.end(), true);
    this.ended = true;
    if (this.captureEvidence) this.flushEvidence(true);
  }
  private add(text: string, last = false): void {
    const removedNewline = this.raw.append(text);
    this.end += text.length;
    this.start = this.end - this.raw.length;
    if (removedNewline !== null) this.partialHead = !removedNewline;
    // Legacy logs redact once at finalization; disabled snapshots need neither
    // a second buffer nor per-chunk secret scanning.
    if (!this.captureEvidence) return;
    // Evidence is framed and masked on the text without CSI sequences: read
    // with them, a colour code inside a known multi-line secret or a private
    // key's BEGIN line would hide what must be held back whole. Matching
    // above keeps the bytes as written.
    let evidenceText = `${this.cutSequence}${text}`;
    this.cutSequence = "";
    const cut = CSI_OPENING.exec(evidenceText);
    if (cut) {
      // At the end of the stream it is not output: left in, it would stand
      // between a secret cut short and the end the fragment check reads.
      if (!last) this.cutSequence = cut[0];
      evidenceText = evidenceText.slice(0, cut.index);
    }
    if (evidenceText.includes(ESC)) {
      const stripped = stripCsiSequences(
        evidenceText,
        this.writtenSecrets(),
        last ? 0 : MAX_UNDECIDED_SEQUENCE,
      );
      if (stripped.heldFrom >= 0)
        this.cutSequence = `${evidenceText.slice(stripped.heldFrom)}${this.cutSequence}`;
      evidenceText = stripped.text;
    }
    // Evidence has its own framing: never persist a tail of an evicted secret.
    if (this.omittingLine) {
      // Omission ends with the line, unless more of what was dropped follows:
      // the rest of the wrapped base64 block the line belongs to (its later
      // lines can hold the encoded rest of a secret whose opening is gone), or
      // the rest of a known multi-line secret the omitted text ends inside.
      // Either would be published with nothing left to match it by.
      const secrets = this.knownSecrets();
      const reach = omittedReach(secrets);
      for (;;) {
        const newline = evidenceText.indexOf("\n");
        if (newline < 0) {
          this.omittedTail = `${this.omittedTail}${evidenceText}`.slice(-reach);
          this.omittedLineLength += evidenceText.length;
          return;
        }
        const omitted = `${this.omittedTail}${evidenceText.slice(0, newline + 1)}`;
        const length = this.omittedLineLength + newline + 1;
        this.omittedLineLength = 0;
        evidenceText = evidenceText.slice(newline + 1);
        // One oversized line of letters is not a wrapped block: only a line a
        // mail or PEM writer could have produced continues the omission.
        const wrapped =
          length <= MAX_WRAPPED_LINE &&
          WRAPPED_BASE64_LINE_END.test(omitted.slice(-WRAPPED_LINE_END_REACH));
        // A private key block open when the buffer overflowed is omitted to
        // its END line: its header lines (`Proc-Type`, `DEK-Info`) and short
        // last line are not wrapped base64, and would end the omission early.
        for (const line of omitted.matchAll(PRIVATE_KEY_LINE))
          this.holdingPrivateKey = line[1] === "BEGIN";
        if (!this.holdingPrivateKey && !wrapped && !endsInsideSecret(omitted, secrets)) break;
        this.omittedTail = omitted.slice(-reach);
      }
      this.omittedTail = "";
      this.omittingLine = false;
    }
    this.pending += evidenceText;
    const lineEnd = evidenceText.lastIndexOf("\n") + 1;
    if (lineEnd > 0)
      this.holdingWrapped = WRAPPED_BASE64_LINE_END.test(
        `${this.pendingTail}${evidenceText.slice(0, lineEnd)}`.slice(-WRAPPED_LINE_END_REACH),
      );
    // The kept tail is longer than either line, so one split across chunks is seen.
    for (const line of `${this.pendingTail}${evidenceText}`.matchAll(PRIVATE_KEY_LINE))
      this.holdingPrivateKey = line[1] === "BEGIN";
    this.pendingTail = `${this.pendingTail}${evidenceText}`.slice(-WRAPPED_LINE_END_REACH);
    this.pendingBytes += Buffer.byteLength(evidenceText);
    this.pendingHasLine ||= evidenceText.includes("\n");
    // No complete line can be published yet. Avoid rescanning a growing prompt
    // (including all known secrets) on every chunk until a newline or EOF.
    // Wrapped base64 (`base64`, `openssl`, MIME) is masked as one joined block:
    // published line by line, a secret split by a line break is never matched.
    // Nothing is published while the last complete line is such a line; the
    // block's short last line, any other line, or EOF releases it. An open
    // private key block is held the same way, until its END line or EOF.
    if (this.pendingHasLine && !this.holdingWrapped && !this.holdingPrivateKey)
      this.flushEvidence(false);
    if (this.pendingBytes > PROCESS_STREAM_BYTES) {
      this.omittedTail = this.pending.slice(-omittedReach(this.knownSecrets()));
      this.omittedLineLength = this.pending.length - (this.pending.lastIndexOf("\n") + 1);
      this.holdingWrapped = false;
      this.pendingTail = "";
      this.pending = "";
      this.pendingBytes = 0;
      this.pendingHasLine = false;
      this.omittingLine = true;
      this.omitted = true;
    }
  }
  private flushEvidence(eof: boolean): void {
    if (eof) {
      // A killed writer can end halfway through a known secret. Exact-value
      // redaction alone would publish that prefix when flushing the final line,
      // so the tail is withheld. Both checks read the ORIGINAL bytes: masking
      // first would rewrite a truncated secret that contains another one, and
      // withholding first would cut a complete value whose last characters
      // start another secret. A complete value running into the withheld tail
      // is withheld whole instead.
      const secrets = this.knownSecrets();
      const pending = this.pending;
      let fragment = 0;
      for (const secret of secrets) {
        for (let size = Math.min(secret.length - 1, pending.length); size > fragment; size--) {
          if (pending.endsWith(secret.slice(0, size))) {
            fragment = size;
            break;
          }
        }
      }
      let cut = pending.length - fragment;
      for (let moved = fragment > 0; moved; ) {
        moved = false;
        for (const secret of secrets) {
          for (
            let at = pending.indexOf(secret);
            at >= 0 && at < cut;
            at = pending.indexOf(secret, at + 1)
          ) {
            if (at + secret.length > cut) {
              cut = at;
              moved = true;
            }
          }
        }
      }
      const text = `${this.redact(pending.slice(0, cut))}${cut < pending.length ? "<redacted-fragment>" : ""}`;
      if (text && this.evidence.append(text) !== null) this.omitted = true;
      this.pending = "";
      this.pendingBytes = 0;
      this.pendingHasLine = false;
      return;
    }
    let boundary = this.pending.lastIndexOf("\n") + 1;
    const secrets = this.knownSecrets();
    // A known secret can span lines. Keep any unfinished prefix and its line
    // until the next bytes disambiguate it, rather than publishing a fragment.
    for (const secret of secrets) {
      for (let size = Math.min(secret.length - 1, this.pending.length); size > 0; size--) {
        if (this.pending.endsWith(secret.slice(0, size))) {
          const prefixStart = this.pending.length - size;
          boundary = Math.min(boundary, this.pending.lastIndexOf("\n", prefixStart - 1) + 1);
          break;
        }
      }
    }
    // Lowering the boundary can bisect a secret examined earlier; repeat
    // until every known secret lies entirely on one side of the boundary.
    // A boundary lowered into a wrapped base64 block goes on to the block's
    // start: the lines before it would be published without the rest of the
    // encoding that masks them.
    let previous = -1;
    while (boundary !== previous && boundary > 0) {
      previous = boundary;
      while (
        boundary > 0 &&
        WRAPPED_BASE64_LINE_END.test(
          this.pending.slice(Math.max(0, boundary - WRAPPED_LINE_END_REACH), boundary),
        )
      )
        boundary = this.pending.lastIndexOf("\n", boundary - 2) + 1;
      // Nor may it fall inside a private key block: the part after it would be
      // published without the BEGIN line the redactor masks the block from.
      let open = -1;
      for (const line of this.pending.slice(0, boundary).matchAll(PRIVATE_KEY_LINE))
        open = line[1] === "BEGIN" ? line.index : -1;
      if (open >= 0) boundary = this.pending.lastIndexOf("\n", open) + 1;
      for (const secret of secrets) {
        let at = this.pending.indexOf(secret);
        while (at >= 0) {
          if (at < boundary && at + secret.length > boundary)
            boundary = this.pending.lastIndexOf("\n", at - 1) + 1;
          at = this.pending.indexOf(secret, at + Math.max(1, secret.length));
        }
      }
    }
    if (boundary > 0) {
      if (this.evidence.append(this.redact(this.pending.slice(0, boundary))) !== null)
        this.omitted = true;
      this.pending = this.pending.slice(boundary);
      this.pendingBytes = Buffer.byteLength(this.pending);
      this.pendingHasLine = this.pending.includes("\n");
    }
  }
  evidenceText(): string {
    return `${this.omitted ? "[earlier output omitted]\n" : ""}${this.evidence.text()}${this.pending || this.omittingLine ? "\n[incomplete line withheld]" : ""}`;
  }
  range(): ProcessRange {
    return { start: this.start, end: this.end, truncated: this.start > 0 };
  }
  match(handle: string, wait: ProcessWait, regex: RegExp): ProcessMatch | null {
    const stream = wait.stream ?? "stdout";
    let position = 0;
    if (wait.after !== undefined) {
      try {
        const cursor: unknown = JSON.parse(Buffer.from(wait.after, "base64url").toString("utf8"));
        if (
          !Array.isArray(cursor) ||
          cursor.length !== 3 ||
          cursor[0] !== handle ||
          cursor[1] !== stream ||
          !Number.isSafeInteger(cursor[2]) ||
          cursor[2] < 0 ||
          cursor[2] > this.end
        )
          throw new Error();
        position = cursor[2];
      } catch {
        throw new ProcessFault(
          "invalid-cursor",
          "Cursor does not belong to this process and stream",
        );
      }
    }
    if (position < this.start)
      throw new ProcessFault(
        "cursor-expired",
        `Output position ${position} expired; available range is ${this.start}..${this.end}`,
      );
    const offset = position - this.start;
    const check = (text: string, base: number): ProcessMatch | null => {
      const found = regex.exec(text);
      if (!found) return null;
      if (found[0].length === 0)
        throw new ProcessFault(
          "empty-match",
          "Output patterns must consume at least one character",
        );
      return {
        text: found[0],
        groups: found.slice(1).map((x) => x ?? null),
        namedGroups: Object.fromEntries(
          Object.entries(found.groups ?? {}).map(([k, v]) => [k, v ?? null]),
        ),
        stream,
        cursor: Buffer.from(
          JSON.stringify([handle, stream, base + found.index + found[0].length]),
        ).toString("base64url"),
      };
    };
    if (wait.mode === "text") return check(this.text.slice(offset), position);
    let lineStart = 0;
    // A retained tail is not a complete line even when it ends in LF later.
    if (this.partialHead) {
      const lf = this.text.indexOf("\n");
      if (lf < 0) return null;
      lineStart = lf + 1;
    }
    while (lineStart < this.text.length) {
      const lf = this.text.indexOf("\n", lineStart);
      if (lf < 0 && !this.ended) break;
      const end = lf < 0 ? this.text.length : lf;
      if (end >= offset) {
        const from = Math.max(lineStart, offset);
        const line = this.text.slice(from, end).replace(/\r$/, "");
        const match = check(line, this.start + from);
        if (match) return match;
      }
      if (lf < 0) break;
      lineStart = lf + 1;
    }
    return null;
  }
}
export function compileProcessPattern(wait: ProcessWait): RegExp {
  try {
    if (!/^[imsu]*$/.test(wait.pattern.flags ?? ""))
      throw new Error("only i, m, s, u flags are supported");
    const regex = new RegExp(wait.pattern.source, wait.pattern.flags);
    if (regex.test("")) throw new Error("pattern matches empty output");
    return regex;
  } catch (error) {
    throw new ProcessFault("invalid-pattern", `Invalid output pattern: ${String(error)}`);
  }
}
