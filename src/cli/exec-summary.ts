import { z } from "zod";
import {
  type RunEvent,
  type RunReport,
  type RunScenarioResult,
  type ScenarioOutcome,
  runFinalizeStatusSchema,
  scenarioOutcomeSchema,
} from "../contracts/index.js";
import { CHROME_PAGE, DEVICE_PROFILE_NAMES, GATE_NOT_JUDGED_REASONS } from "../devices/index.js";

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
  /**
   * What the run says about its devices (ADR-009 D6, D7); present only for a
   * `browser.runOn` run. Counts only: the per-step differences stay in the
   * report.
   */
  devices: z
    .strictObject({
      names: z.array(z.enum(DEVICE_PROFILE_NAMES)),
      uniform: z.number().int().nonnegative(),
      splits: z.number().int().nonnegative(),
      incomparable: z.number().int().nonnegative(),
      gate: z
        .strictObject({
          status: z.enum(["passed", "failed", "not-judged"]),
          reason: z.enum(GATE_NOT_JUDGED_REASONS).optional(),
          /** Gaps not in the baseline. */
          uncovered: z.number().int().nonnegative(),
          baselined: z.number().int().nonnegative(),
          stale: z.number().int().nonnegative(),
        })
        .optional(),
    })
    .optional(),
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

function devicesSummary(report: RunReport): ExecSummary["devices"] {
  const devices = report.devices;
  if (devices === undefined) return undefined;
  const names = new Set<(typeof DEVICE_PROFILE_NAMES)[number]>();
  const verdicts = { uniform: 0, splits: 0, incomparable: 0 };
  for (const comparison of devices.comparisons) {
    verdicts[comparison.verdict] += 1;
    for (const device of comparison.devices) names.add(device);
  }
  const gate = devices.gate;
  return {
    names: DEVICE_PROFILE_NAMES.filter((name) => names.has(name)),
    ...verdicts,
    ...(gate !== undefined
      ? {
          gate: {
            status: gate.status,
            ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
            uncovered: gate.uncovered.filter((u) => !u.baselined).length,
            baselined: gate.uncovered.filter((u) => u.baselined).length,
            stale: gate.stale.length,
          },
        }
      : {}),
  };
}

export function buildExecSummary(input: {
  report: RunReport;
  reportPath: string;
  exitCode: 0 | 2 | 4;
}): ExecSummary {
  const counts = { passed: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const scenario of input.report.scenarios) counts[scenario.report.outcome] += 1;
  const devices = devicesSummary(input.report);
  return execSummarySchema.parse({
    version: 1,
    runId: input.report.runId,
    finalizeStatus: input.report.finalizeStatus,
    reportPath: input.reportPath,
    exitCode: input.exitCode,
    counts,
    ...(devices !== undefined ? { devices } : {}),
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

/** Scenarios whose split is spelled out, and gaps listed: a CI log is not the report. */
const SPLITS_SHOWN = 5;
const GAPS_SHOWN = 10;

type ComparisonStep = NonNullable<RunReport["devices"]>["comparisons"][number]["steps"][number];

function controlWords(control: { role: string; name: string; container: string }): string {
  return `${control.role} "${control.name}"${control.container === "" ? "" : ` (${control.container})`}`;
}

function onlyOn(on: readonly string[]): string {
  return `${on.join(" + ")} only`;
}

function stepDifferenceLines(step: ComparisonStep): string[] {
  const lines: string[] = [];
  for (const diff of step.controls) {
    lines.push(`  ${onlyOn(diff.on)}: ${controlWords(diff.control)}`);
  }
  for (const diff of step.chrome ?? []) {
    lines.push(`  chrome, ${onlyOn(diff.on)}: ${controlWords(diff.control)}`);
  }
  for (const diff of step.fields ?? []) {
    const facts = Object.entries(diff.byDevice)
      .map(([device, f]) => `${device} ${f.type}${f.required ? " required" : ""}`)
      .join(", ");
    lines.push(`  field differs: ${controlWords(diff.control)}: ${facts}`);
  }
  for (const diff of step.sent) {
    const request = `${diff.sent.method} ${diff.sent.path}`;
    lines.push(
      diff.lacking.length > 0
        ? `  request ${request}: ${onlyOn(diff.on)}`
        : `  request ${request}: different keys per device`,
    );
  }
  return lines;
}

/**
 * The devices block that follows the scenario summary: one line of verdict
 * counts, each split spelled out, then the uncovered-control gate. Empty for a
 * run without `browser.runOn`.
 */
export function deviceLines(report: RunReport): string[] {
  const devices = report.devices;
  const summary = devicesSummary(report);
  if (devices === undefined || summary === undefined) return [];
  const lines = [
    `devices ${summary.names.join(", ")} · ${summary.uniform} uniform · ${summary.splits} split · ${summary.incomparable} incomparable`,
  ];
  const split = devices.comparisons.filter((c) => c.verdict === "splits");
  for (const comparison of split.slice(0, SPLITS_SHOWN)) {
    const at = comparison.steps.find((s) => s.stepOrdinal === comparison.splitAt);
    lines.push(
      `${comparison.feature} › ${comparison.scenario}: splits at step ${(comparison.splitAt ?? 0) + 1} "${at?.stepText ?? ""}"`,
    );
    if (at !== undefined) lines.push(...stepDifferenceLines(at));
  }
  if (split.length > SPLITS_SHOWN) {
    lines.push(
      `and ${split.length - SPLITS_SHOWN} more split scenarios; the report lists them all`,
    );
  }

  const gate = devices.gate;
  if (gate === undefined) return lines;
  const open = gate.uncovered.filter((u) => !u.baselined);
  lines.push(
    gate.status === "not-judged"
      ? `device gate: not judged (${gate.reason ?? "partial run"}) · ${open.length} uncovered, as warnings`
      : `device gate: ${gate.status} · ${open.length} uncovered · ${gate.stale.length} stale`,
  );
  for (const gap of open.slice(0, GAPS_SHOWN)) {
    const where = gap.page === CHROME_PAGE ? "every page" : gap.page;
    lines.push(
      `  ${gap.device} shows ${controlWords(gap)} on ${where}; ${gap.lackingOn.join(" + ")} lacks it`,
    );
  }
  if (open.length > GAPS_SHOWN) lines.push(`  and ${open.length - GAPS_SHOWN} more`);
  for (const entry of gate.stale.slice(0, GAPS_SHOWN)) {
    lines.push(`  stale: ${entry.device} ${controlWords(entry)}; run attest baseline`);
  }
  if (gate.status === "failed" && open.length > 0) {
    lines.push(
      "  cover each with a step on the device that shows it, or record it: attest baseline",
    );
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
