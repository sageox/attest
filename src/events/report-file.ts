/**
 * Writes `<runsRoot>/<runId>/run-report.json` (ADR-007). The file's presence
 * is the run's finality marker, so it is published atomically: a truncated
 * report would look like a completed run.
 */

import { join } from "node:path";

import type { RunReport } from "../contracts/report.js";
import { serializeRecordJson } from "./record-json.js";
import { assertRunIdSegment } from "./run-dir.js";
import { writeRunFileAtomic } from "./run-file.js";

export const RUN_REPORT_FILENAME = "run-report.json";

/** Throws when `runId` is not a path segment ({@link assertRunIdSegment}). */
export function runReportPath(runsRoot: string, runId: string): string {
  return join(runsRoot, assertRunIdSegment(runId), RUN_REPORT_FILENAME);
}

// Deep enough to open scenarios, steps and `operations`, so each operation,
// the unit that carries bulk (bodies, diagnostics), is one line.
const REPORT_OUTLINE_DEPTH = 7;

export function serializeRunReport(report: RunReport): string {
  return serializeRecordJson(report, REPORT_OUTLINE_DEPTH);
}

/** Returns the path written. A throw means the marker was not published. */
export function writeRunReportFile(
  runsRoot: string,
  report: RunReport,
  /** @internal Injectable ONLY so a test can pin the `wx` refusal; callers
   *  never pass it. */
  entropy?: string,
): string {
  // Exported, so `report` may be an unparsed cast: gate the segment before
  // the path is created.
  const dir = join(runsRoot, assertRunIdSegment(report.runId));
  return writeRunFileAtomic(
    dir,
    RUN_REPORT_FILENAME,
    Buffer.from(serializeRunReport(report), "utf8"),
    entropy,
  );
}
