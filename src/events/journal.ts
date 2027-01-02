/**
 * The run journal (ADR-007): append-only, one JSON event per line, plain
 * appends with no per-event fsync. A process crash loses no completed append
 * (one it interrupts may leave a torn final line, which readers drop); only a
 * machine crash can lose more of the tail. The durable record of a completed
 * run is `run-report.json`.
 *
 * Node-only: the SPA bundle must never import this file.
 */
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { type RunEvent, parseRunEvent } from "../contracts/events.js";
import { encodeJournalLine } from "../contracts/journal-line.js";
import { assertRunIdSegment } from "./run-dir.js";

export const RUN_EVENTS_FILENAME = "events.jsonl";

/** Throws when `runId` is not a path segment: the journal writer mkdirs and
 *  opens this path immediately. */
export function runEventsPath(runsRoot: string, runId: string): string {
  return join(runsRoot, assertRunIdSegment(runId), RUN_EVENTS_FILENAME);
}

/** A bad line before the tail, or a newline-terminated malformed final line. */
export class JournalReadError extends Error {
  constructor(path: string, line: number, detail: string) {
    super(`run journal ${path} is corrupt at line ${line}: ${detail}`);
    this.name = "JournalReadError";
  }
}

export class JournalExistsError extends Error {
  constructor(path: string) {
    super(
      `run journal ${path} already exists — a run writes a FRESH directory: appending a second event stream would restart seq at 1 mid-file, which no reader can fold, and the run-report.json published at the end would describe only the new stream`,
    );
    this.name = "JournalExistsError";
  }
}

/**
 * Exclusive create, never a bare append: reopening an existing `events.jsonl`
 * would splice a second seq-1 stream onto the first, which no fold accepts,
 * while the report would describe only the new stream. Run ids can collide
 * because `Orchestrator.createRun` is overridable. `O_EXCL` also refuses a
 * symlink planted at the path.
 */
export class RunJournalWriter {
  readonly path: string;
  private fd: number | undefined;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    try {
      this.fd = openSync(path, "ax");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new JournalExistsError(path);
      throw err;
    }
    this.path = path;
  }

  append(event: RunEvent): void {
    if (this.fd === undefined) {
      throw new Error(`run journal ${this.path} is closed — cannot append ${event.kind}`);
    }
    // write(2) may write fewer bytes than asked and report success. A half-line
    // in the middle of the journal is corruption, not the tolerated torn tail,
    // and readRunJournal would refuse the whole file.
    const bytes = Buffer.from(encodeJournalLine(event), "utf8");
    let written = 0;
    while (written < bytes.length) {
      const n = writeSync(this.fd, bytes, written, bytes.length - written);
      if (n <= 0) {
        // write(2) returns 0 only for a zero-length request; fail rather than spin.
        throw new Error(
          `run journal ${this.path} accepted no bytes appending ${event.kind} (${written}/${bytes.length} written)`,
        );
      }
      written += n;
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      closeSync(this.fd);
      this.fd = undefined;
    }
  }
}

export interface JournalRead {
  events: RunEvent[];
  /**
   * The final, non-newline-terminated line that was not parseable JSON: a
   * write torn mid-record. Absent when the journal ended on a whole record.
   * Reported so a reader can tell a process that stopped between records from
   * a write that was interrupted.
   */
  truncatedTail?: { line: number; bytes: number };
}

/**
 * Parses each line through the strict {@link parseRunEvent}. A final line
 * without a newline that is not parseable JSON is dropped as a torn tail. A
 * malformed line anywhere earlier, or a malformed final line that ends in
 * `\n`, throws {@link JournalReadError}.
 */
export function readRunJournalTolerant(path: string): JournalRead {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  // A well-formed journal ends in "\n", so the final split element is "".
  const endedOnNewline = lines.at(-1) === "";
  if (endedOnNewline) lines.pop();
  const events: RunEvent[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      // Only a final line missing its newline is a torn write: append() writes
      // the newline last. A newline-terminated line that won't parse is
      // corruption and must not be reported as a crash.
      if (i === lines.length - 1 && !endedOnNewline) {
        return { events, truncatedTail: { line: i + 1, bytes: Buffer.byteLength(line, "utf8") } };
      }
      throw new JournalReadError(path, i + 1, `not parseable JSON (${(err as Error).message})`);
    }
    try {
      events.push(parseRunEvent(parsed));
    } catch (err) {
      throw new JournalReadError(path, i + 1, (err as Error).message);
    }
  }
  return { events };
}

export function readRunJournal(path: string): RunEvent[] {
  return readRunJournalTolerant(path).events;
}
