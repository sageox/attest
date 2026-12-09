import { z } from "zod";
import type { RunEvent } from "../contracts/events.js";
import {
  type RunReport,
  type RunScenarioResult,
  type ScenarioOutcome,
  runFinalizeStatusSchema,
  scenarioOutcomeSchema,
} from "../contracts/report.js";

/**
 * The one JSON document `attest exec --json` prints to stdout when a run ends.
 * Strict, because this package writes it. Within a version, fields are only
 * ever added, so a reader that parses with a non-strict object keeps working.
 */
export const execSummarySchema = z.strictObject({
  version: z.literal(1),
  runId: z.string().min(1),
  finalizeStatus: runFinalizeStatusSchema,
  /** Absolute path of the run's `run-report.json`, the durable record. */
  reportPath: z.string().min(1),
  /** The process exit code exec returns with this document. */
  exitCode: z.union([z.literal(0), z.literal(2), z.literal(4)]),
  counts: z.strictObject({
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  /** Every scenario the run recorded, in report order. */
  scenarios: z.array(
    z.strictObject({
      scenarioInstanceId: z.string().min(1),
      feature: z.string().min(1),
      name: z.string().min(1),
      outcome: scenarioOutcomeSchema,
      /** The first error the scenario recorded, clipped to one line. */
      reason: z.string().min(1).optional(),
    }),
  ),
});

export type ExecSummary = z.infer<typeof execSummarySchema>;

/**
 * Long enough for a typical assertion or boot failure, short enough that a
 * summary line still reads as one line in a CI log. The full text stays in
 * the run report.
 */
const REASON_MAX_CHARS = 160;

/** First line of `text`, capped by code point (never splitting a surrogate pair). */
export function clipToOneLine(text: string, max = REASON_MAX_CHARS): string {
  const whole = text.trim();
  const [firstLine = ""] = whole.split("\n", 1);
  // A bounded prefix before the spread: one line of a stack or a quoted body
  // can be megabytes.
  const head = [...firstLine.slice(0, max * 2)];
  // The prefix is cut in UTF-16 units, so it can hold max code points or
  // fewer while the line still runs on: that is truncation too.
  const more = head.length > max || firstLine.length > max * 2 || firstLine.length < whole.length;
  return `${head.slice(0, max).join("").trimEnd()}${more ? "…" : ""}`;
}

/** The same rule publication uses: the scenario's first error diagnostic. */
function scenarioReason(scenario: RunScenarioResult): string | undefined {
  const first = scenario.report.diagnostics.find((d) => d.severity === "error");
  if (first === undefined) return undefined;
  const clipped = clipToOneLine(first.message);
  return clipped === "" ? undefined : clipped;
}

export function buildExecSummary(input: {
  report: RunReport;
  reportPath: string;
  exitCode: 0 | 2 | 4;
}): ExecSummary {
  const counts = { passed: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const scenario of input.report.scenarios) counts[scenario.report.outcome] += 1;
  return execSummarySchema.parse({
    version: 1,
    runId: input.report.runId,
    finalizeStatus: input.report.finalizeStatus,
    reportPath: input.reportPath,
    exitCode: input.exitCode,
    counts,
    scenarios: input.report.scenarios.map((scenario) => {
      const reason = scenarioReason(scenario);
      return {
        scenarioInstanceId: scenario.scenarioInstanceId,
        feature: scenario.feature,
        name: scenario.report.scenario,
        outcome: scenario.report.outcome,
        ...(reason !== undefined ? { reason } : {}),
      };
    }),
  });
}

/** `failed   `, `unknown  `: one column wide enough for every outcome. */
function outcomeColumn(outcome: ScenarioOutcome): string {
  return `${outcome.padEnd(8)} `;
}

/** Failed first, then unknown, then skipped: the order a reader acts on them. */
const NON_PASSING_ORDER: readonly ScenarioOutcome[] = ["failed", "unknown", "skipped"];

/** The human end-of-run block: one count line, then one line per non-passing scenario. */
export function summaryLines(summary: ExecSummary): string[] {
  const { passed, failed, unknown, skipped } = summary.counts;
  const lines = [
    `scenarios: ${passed} passed, ${failed} failed, ${unknown} unknown, ${skipped} skipped`,
  ];
  for (const outcome of NON_PASSING_ORDER) {
    for (const scenario of summary.scenarios) {
      if (scenario.outcome !== outcome) continue;
      const reason = scenario.reason !== undefined ? ` — ${scenario.reason}` : "";
      lines.push(`${outcomeColumn(outcome)}${scenario.feature} › ${scenario.name}${reason}`);
    }
  }
  return lines;
}

/**
 * One line per scenario as it finishes: `[3/12] failed   <feature> › <name>  4.2s`.
 * The duration is derived from the two events' timestamps, the way the report
 * derives it, so the line and the report never disagree.
 */
export function createProgressObserver(opts: {
  total: number;
  write: (line: string) => void;
}): (event: RunEvent) => void {
  const started = new Map<string, { feature: string; scenario: string; ts: string }>();
  let finished = 0;
  return (event) => {
    if (event.kind === "scenario-started") {
      started.set(event.scenarioInstanceId, {
        feature: event.feature,
        scenario: event.scenario,
        ts: event.ts,
      });
      return;
    }
    if (event.kind !== "scenario-finished") return;
    finished += 1;
    const start = started.get(event.scenarioInstanceId);
    // A scenario that finished without starting is a runner defect; its
    // instance id still names it.
    const label =
      start !== undefined ? `${start.feature} › ${start.scenario}` : event.scenarioInstanceId;
    const elapsedMs =
      start !== undefined ? Date.parse(event.ts) - Date.parse(start.ts) : Number.NaN;
    const duration = Number.isFinite(elapsedMs)
      ? `  ${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`
      : "";
    opts.write(`[${finished}/${opts.total}] ${outcomeColumn(event.outcome)}${label}${duration}\n`);
  };
}
