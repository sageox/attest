import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// `write(2)` on a regular file may accept fewer bytes than asked and still
// return successfully. Capping every accepted write at `maxBytes` reproduces
// that.
const shortWrite = vi.hoisted(() => ({ maxBytes: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeSync: typeof actual.writeSync = ((
    fd: number,
    buffer: NodeJS.ArrayBufferView | string,
    ...rest: unknown[]
  ) => {
    const cap = shortWrite.maxBytes;
    if (cap !== undefined) {
      // The string form is capped too, so a single `writeSync(fd, string)` with no
      // loop also sees the short write.
      if (typeof buffer === "string") {
        return actual.writeSync(fd, Buffer.from(buffer, "utf8").subarray(0, cap));
      }
      const [offset, length] = rest as [number | undefined, number | undefined];
      if (typeof length === "number") {
        return actual.writeSync(fd, buffer, offset ?? 0, Math.min(length, cap));
      }
    }
    return (actual.writeSync as (...a: unknown[]) => number)(fd, buffer, ...rest);
  }) as typeof actual.writeSync;
  return { ...actual, default: { ...actual, writeSync }, writeSync };
});

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import type { RunEvent } from "../../src/contracts/index.js";
import {
  FoldError,
  JournalExistsError,
  JournalReadError,
  RunEventEmitter,
  RunJournalWriter,
  foldRunEvents,
  readRunJournal,
  readRunJournalTolerant,
  runEventsPath,
} from "../../src/events/index.js";

const NETWORK = { allowHosts: [], enforced: true, unrestricted: false };

function sampleEvents(): RunEvent[] {
  const emitter = new RunEventEmitter({ clock: { now: () => Date.UTC(2026, 7, 24) } });
  emitter.emit({ kind: "run-started", runId: "run_j1", features: [], network: NETWORK });
  emitter.emit({
    kind: "scenario-started",
    scenarioInstanceId: "s-i0",
    feature: "features/a.feature",
    scenario: "A",
    rule: null,
    personas: ["solo"],
  });
  emitter.emit({ kind: "run-finished", finalizeStatus: "passed", durationMs: 1 });
  return [...emitter.events];
}

describe("run journal (events.jsonl)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    shortWrite.maxBytes = undefined;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function tempJournalPath(): string {
    const root = mkdtempSync(join(tmpdir(), "attest-journal-"));
    tmpDirs.push(root);
    return runEventsPath(root, "run_j1");
  }

  it("appendsOneJsonEventPerLineAndReadsThemBackStrictParsed", () => {
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    const events = sampleEvents();
    for (const event of events) writer.append(event);
    writer.close();

    const lines = readFileSync(path, "utf8").split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines).toHaveLength(events.length + 1);

    expect(readRunJournal(path)).toEqual(events);
  });

  it("dropsATruncatedFinalLine: the machine-crash tail shape folds as the surviving prefix (R5)", () => {
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    const events = sampleEvents();
    for (const event of events) writer.append(event);
    writer.close();
    appendFileSync(path, '{"seq":4,"ts":"2026-08-24T00:00:00.000Z","kind":"run-fin');

    expect(readRunJournal(path)).toEqual(events);
  });

  it("reportsTheTornTailItDiscarded: a half-written record is a fact about the crash, not noise", () => {
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    const events = sampleEvents();
    for (const event of events) writer.append(event);
    writer.close();
    const torn = '{"seq":4,"ts":"2026-08-24T00:00:00.000Z","kind":"run-fin';
    appendFileSync(path, torn);

    const read = readRunJournalTolerant(path);
    expect(read.events).toEqual(events);
    expect(read.truncatedTail).toEqual({ line: events.length + 1, bytes: torn.length });
  });

  it("saysNothingWasDiscardedWhenTheJournalEndsOnAWholeRecord", () => {
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    for (const event of sampleEvents()) writer.append(event);
    writer.close();

    expect(readRunJournalTolerant(path).truncatedTail).toBeUndefined();
  });

  it("refusesANewlineTerminatedMalformedFinalLine: a complete corrupt record is not a torn tail", () => {
    // append() writes `JSON + "\n"` in order, so a torn write never persists its
    // trailing newline. A final line that ends in `\n` but does not parse is
    // corruption, not truncation.
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    for (const event of sampleEvents()) writer.append(event);
    writer.close();
    appendFileSync(path, '{"seq":4, nope}\n');

    expect(() => readRunJournalTolerant(path)).toThrow(JournalReadError);
    expect(() => readRunJournalTolerant(path)).toThrow(/line 4/);
  });

  it("refusesACorruptMidFileLine: a bad line before the tail is corruption, not truncation", () => {
    const path = tempJournalPath();
    const events = sampleEvents();
    const lines = events.map((e) => JSON.stringify(e));
    lines[1] = '{"seq":2,"ts":"2026-08-24T00:00';
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${lines.join("\n")}\n`);

    expect(() => readRunJournal(path)).toThrow(JournalReadError);
    expect(() => readRunJournal(path)).toThrow(/line 2/);
  });

  it("refusesAnEventThatFailsTheStrictSchema: journal bytes are a trust boundary", () => {
    const path = tempJournalPath();
    const events = sampleEvents();
    const rows = events.map((e) => JSON.stringify(e));
    rows[1] = JSON.stringify({ seq: 2, ts: "2026-08-24T00:00:00.000Z", kind: "mystery-event" });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${rows.join("\n")}\n`);

    expect(() => readRunJournal(path)).toThrow(JournalReadError);
  });

  it("aShortWriteStillLeavesWholeLines: the append loops on the returned byte count (R5)", () => {
    // A malformed line before the tail is corruption, so one unchecked short
    // write makes `readRunJournal` refuse the whole file.
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    const events = sampleEvents();
    shortWrite.maxBytes = 7;
    for (const event of events) writer.append(event);
    writer.close();

    expect(readRunJournal(path)).toEqual(events);
    const lines = readFileSync(path, "utf8").split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines).toHaveLength(events.length + 1);
  });

  it("refusesARunIdThatIsNotAPathSegment: no journal is ever opened outside the runs root", () => {
    // `RunJournalWriter`'s constructor creates and opens its path immediately,
    // so `runEventsPath` is the last place that can refuse a runId that escapes
    // `runsRoot`.
    const root = mkdtempSync(join(tmpdir(), "attest-journal-"));
    tmpDirs.push(root);
    for (const badId of ["../outside", "a/b", "..", ".", "/abs", "C:evil", ""]) {
      expect(() => runEventsPath(root, badId)).toThrow(/not a path segment/);
    }
    expect(runEventsPath(root, "run_abc123")).toBe(join(root, "run_abc123", "events.jsonl"));
  });

  it("refusesToOpenAJournalThatAlreadyExists: a reused runId cannot splice a second seq-1 stream", () => {
    // `Orchestrator.createRun` is an overridable embedder seam, so a runId can
    // repeat. A second run appended onto the first journal would make it
    // unfoldable, so freshness is enforced at the open.
    const path = tempJournalPath();
    const first = new RunJournalWriter(path);
    // A complete run, so the fold assertions below fail only for the reason
    // under test.
    const emitter = new RunEventEmitter({ clock: { now: () => Date.UTC(2026, 7, 24) } });
    emitter.emit({ kind: "run-started", runId: "run_j1", features: [], network: NETWORK });
    emitter.emit({ kind: "run-finished", finalizeStatus: "passed", durationMs: 1 });
    const events = [...emitter.events];
    for (const event of events) first.append(event);
    first.close();

    expect(() => new RunJournalWriter(path)).toThrow(JournalExistsError);
    expect(() => new RunJournalWriter(path)).toThrow(/already exists/);
    expect(readRunJournal(path)).toEqual(events);
    expect(foldRunEvents(readRunJournal(path)).lastSeq).toBe(events.length);

    appendFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    expect(() => foldRunEvents(readRunJournal(path))).toThrow(FoldError);
  });

  it("closedWriterRefusesFurtherAppendsAndCloseIsIdempotent", () => {
    const path = tempJournalPath();
    const writer = new RunJournalWriter(path);
    const [first] = sampleEvents();
    if (first === undefined) throw new Error("no sample event");
    writer.append(first);
    writer.close();
    writer.close();
    expect(() => writer.append(first)).toThrow(/closed/);
  });
});
