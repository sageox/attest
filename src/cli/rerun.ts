import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type CorpusArtifact,
  type PlanArtifactScenario,
  substituteHeaders,
} from "../compiler/index.js";
import { type ScenarioOutcome, scenarioOutcomeSchema } from "../contracts/index.js";
import { RUN_REPORT_FILENAME } from "../events/index.js";
import { type ScenarioInstance, instanceKey, scenarioInstances } from "./selection.js";

/** The outcomes `--outcome` may name, in the order every message lists them. */
export const RERUN_OUTCOMES = ["failed", "unknown", "skipped"] as const;
export type RerunOutcome = (typeof RERUN_OUTCOMES)[number];
export const DEFAULT_RERUN_OUTCOMES: readonly RerunOutcome[] = ["failed", "unknown"];

/**
 * `--outcome failed,unknown` → the set in canonical order, or an error message.
 * Strict: a typo must not silently rerun a different set.
 */
export function parseRerunOutcomes(raw: string): RerunOutcome[] | string {
  const parts = raw.split(",").map((part) => part.trim());
  const unknownParts = parts.filter(
    (part) => !(RERUN_OUTCOMES as readonly string[]).includes(part),
  );
  if (parts.length === 0 || unknownParts.length > 0) {
    return `--outcome "${raw}" must be a comma list of ${RERUN_OUTCOMES.join(", ")}`;
  }
  return RERUN_OUTCOMES.filter((outcome) => parts.includes(outcome));
}

/** `failed`, `failed or unknown`, `failed, unknown or skipped`. */
export function outcomeWords(outcomes: readonly RerunOutcome[]): string {
  if (outcomes.length <= 1) return outcomes.join("");
  return `${outcomes.slice(0, -1).join(", ")} or ${outcomes[outcomes.length - 1]}`;
}

/**
 * Only the fields a rerun reads. Deliberately not the strict, version-gated
 * report parse: the report usually comes from an earlier Attest, and a rerun
 * after an upgrade must still read it. A scenario that no longer matches the
 * current plans is refused by name later, so a drifted id cannot run the
 * wrong thing.
 */
const rerunReportSchema = z.object({
  runId: z.string().min(1),
  scenarios: z.array(
    z.object({
      scenarioInstanceId: z.string().min(1),
      feature: z.string().min(1),
      report: z.object({
        scenario: z.string().min(1),
        outcome: scenarioOutcomeSchema,
        // The runner records every step of a finished scenario, skipped ones
        // included, so these are the whole row as it read when it ran.
        steps: z.array(z.object({ stepText: z.string() })),
      }),
    }),
  ),
});

export interface RerunTarget {
  scenarioInstanceId: string;
  feature: string;
  /** Examples-row substituted, as the run reported it. */
  name: string;
  outcome: ScenarioOutcome;
  /** Each step's text, Examples-row substituted, in order. */
  steps: string[];
}

export interface RerunSource {
  runId: string;
  reportPath: string;
  targets: RerunTarget[];
}

/** Reads `<runDir>/run-report.json`, or throws an Error naming the path. */
export function readRerunSource(runDir: string, outcomes: readonly RerunOutcome[]): RerunSource {
  const reportPath = join(runDir, RUN_REPORT_FILENAME);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${reportPath}: ${(err as Error).message}`);
  }
  const parsed = rerunReportSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${reportPath} is not a run report: ${z.prettifyError(parsed.error)}`);
  }
  return {
    runId: parsed.data.runId,
    reportPath,
    targets: parsed.data.scenarios
      .filter((s) => (outcomes as readonly string[]).includes(s.report.outcome))
      .map((s) => ({
        scenarioInstanceId: s.scenarioInstanceId,
        feature: s.feature,
        name: s.report.scenario,
        outcome: s.report.outcome,
        steps: s.report.steps.map((step) => step.stepText),
      })),
  };
}

export interface RerunCheck {
  /** No longer in the compiled corpus: renamed, moved, deleted or excluded since the run. */
  gone: RerunTarget[];
  /** An Examples row that cannot be shown to be the example that ran. */
  changed: RerunTarget[];
}

/**
 * Matches each target to the current corpus by stable identity, then checks
 * that an Outline row is still the example that ran. The instance id carries
 * the row's position, not its values: after the Examples rows are reordered or
 * edited, the same id names a different example, and a rerun by id alone
 * would run it and could pass without retrying the one that failed.
 */
export function checkRerunTargets(
  corpus: readonly CorpusArtifact[],
  targets: readonly RerunTarget[],
): RerunCheck {
  const current = new Map(
    scenarioInstances(corpus).map((instance) => [instanceKey(instance), instance]),
  );
  const gone: RerunTarget[] = [];
  const changed: RerunTarget[] = [];
  for (const target of targets) {
    const instance = current.get(instanceKey(target));
    if (instance === undefined) gone.push(target);
    else if (!sameExample(target, instance)) changed.push(target);
  }
  return { gone, changed };
}

/**
 * The report keeps no Examples cells, so a row is recognized by what the run
 * printed from it: the substituted scenario name and step texts. The row at
 * the recorded position must read exactly so, and no other row may: a column
 * that only an operation body uses leaves two rows reading alike, and then
 * nothing on record says which of them ran.
 */
function sameExample(target: RerunTarget, instance: ScenarioInstance): boolean {
  const rows = instance.scenario.rows;
  // A plain scenario has no row to mistake; its id already names it.
  if (rows === null || instance.row === null) return true;
  const recordedAt = instance.row;
  return rows.every(
    (row, index) => readsAsRecorded(target, instance.scenario, row) === (index === recordedAt),
  );
}

function readsAsRecorded(
  target: RerunTarget,
  scenario: PlanArtifactScenario,
  row: Record<string, string>,
): boolean {
  return (
    substituteHeaders(scenario.name, row) === target.name &&
    scenario.steps.length === target.steps.length &&
    scenario.steps.every(
      (step, index) => substituteHeaders(step.stepText, row) === target.steps[index],
    )
  );
}
