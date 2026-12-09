import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type CorpusArtifact, scenarioInstanceIdFor } from "../compiler/index.js";
import { type ScenarioOutcome, scenarioOutcomeSchema } from "../contracts/report.js";
import { RUN_REPORT_FILENAME } from "../events/index.js";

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
      report: z.object({ scenario: z.string().min(1), outcome: scenarioOutcomeSchema }),
    }),
  ),
});

export interface RerunTarget {
  scenarioInstanceId: string;
  feature: string;
  name: string;
  outcome: ScenarioOutcome;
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
      })),
  };
}

/**
 * The stable identity a rerun matches on. The instance id already embeds the
 * feature; carrying the feature too means a hash collision across features
 * could never select the wrong one.
 */
export function instanceKey(scenario: { feature: string; scenarioInstanceId: string }): string {
  return `${scenario.feature}\u0000${scenario.scenarioInstanceId}`;
}

/**
 * Every runnable scenario instance in the compiled corpus, keyed as
 * {@link instanceKey}. Minted the way expansion mints them, without projecting
 * any plan, so an unrelated feature's projection fault cannot fail a rerun.
 */
export function compiledInstanceKeys(corpus: readonly CorpusArtifact[]): Set<string> {
  const keys = new Set<string>();
  for (const { artifact } of corpus) {
    for (const scenario of artifact.scenarios) {
      const rows = scenario.rows === null ? [null] : scenario.rows.map((_, index) => index);
      for (const row of rows) {
        keys.add(
          instanceKey({
            feature: artifact.feature,
            scenarioInstanceId: scenarioInstanceIdFor(artifact.feature, scenario, row),
          }),
        );
      }
    }
  }
  return keys;
}
