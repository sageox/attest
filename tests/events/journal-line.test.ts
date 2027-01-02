import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Diagnostic } from "../../src/contracts/diagnostic.js";
import { type RunEvent, parseRunEvent } from "../../src/contracts/events.js";
import { encodeJournalLine, restoreJournalEvent } from "../../src/contracts/journal-line.js";
import { RunJournalWriter, readRunJournal } from "../../src/events/journal.js";

const ladder = (body: string): Diagnostic => ({
  severity: "info",
  code: "attest.rest.request-ladder",
  message: "GET /state → 200",
  detail: { entries: [{ body }] },
});
const stepFailed: Diagnostic = {
  severity: "error",
  code: "attest.runner.step-failed",
  message: "assertion failed",
};

/** One operation, its envelope and operation diagnostics chosen apart. */
function operationEvent(inEnvelope: Diagnostic[], onOperation: Diagnostic[]): RunEvent {
  return parseRunEvent({
    seq: 1,
    ts: "2026-08-24T00:00:00.000Z",
    kind: "operation-finished",
    scenarioInstanceId: "s-i0",
    operation: {
      call: { surface: "web", module: "tasks", verb: "get" },
      status: "passed",
      durationMs: 1,
      diagnostics: onOperation,
      evidence: [],
      envelope: {
        version: 1,
        status: "completed",
        data: null,
        diagnostics: inEnvelope,
        evidence: [],
        timing: { startedAt: "2026-08-24T00:00:00.000Z", durationMs: 1 },
      },
      checks: [],
    },
  });
}

describe("journal lines", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("writesAResponseBodyOnce_andReadsTheWholeEventBack", () => {
    const body = "only-once-".repeat(500);
    const list = [ladder(body)];
    for (const event of [operationEvent(list, list), operationEvent(list, [...list, stepFailed])]) {
      const root = mkdtempSync(join(tmpdir(), "attest-journal-line-"));
      roots.push(root);
      const path = join(root, "run", "events.jsonl");
      const writer = new RunJournalWriter(path);
      writer.append(event);
      writer.close();

      expect(Buffer.byteLength(readFileSync(path))).toBeLessThan(body.length * 1.5);
      expect(readRunJournal(path)).toEqual([event]);
    }
  });

  it("keepsBothListsWhenTheyDiffer", () => {
    const event = operationEvent([ladder("a")], [ladder("b")]);
    expect(JSON.parse(encodeJournalLine(event))).toEqual(JSON.parse(JSON.stringify(event)));
  });

  it("readsALineAnEarlierReleaseWrote", () => {
    const event = operationEvent([ladder("a")], [ladder("a")]);
    expect(parseRunEvent(restoreJournalEvent(JSON.parse(JSON.stringify(event))))).toEqual(event);
  });

  it("refusesAMarkerThatDoesNotFitItsList_ratherThanInventADiagnosticsList", () => {
    const line = JSON.parse(encodeJournalLine(operationEvent([ladder("a")], [ladder("a")])));
    for (const count of [2, -1, 0.5, "1"]) {
      line.operation.envelope.diagnosticsShared = count;
      expect(() => parseRunEvent(restoreJournalEvent(line))).toThrow();
    }
  });
});
