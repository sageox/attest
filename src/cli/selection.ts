import type { DevicePlan } from "../compiler/index.js";
import {
  type CorpusArtifact,
  type ExpandedRunPlan,
  type PlanArtifact,
  type PlanArtifactScenario,
  filterScenariosByName,
  filterScenariosByTags,
  projectScenario,
  scenarioInstanceIdFor,
} from "../compiler/index.js";

/**
 * One runnable scenario instance: a plain scenario, or one Examples row of an
 * Outline. `exec` narrows a list of these with every selector and projects
 * only the final list into RunPlans. Projection is where a value the RunPlan
 * contract cannot carry fails, so a scenario no selector kept can never block
 * the run.
 */
export interface ScenarioInstance {
  feature: string;
  scenarioInstanceId: string;
  artifact: PlanArtifact;
  scenario: PlanArtifactScenario;
  /** Global Examples row index; null for a plain scenario. */
  row: number | null;
}

export interface InstanceFilter {
  /** OR over normalized tags. Empty or absent keeps every scenario. */
  tags?: readonly string[] | undefined;
  /** OR over exact names; ANDs with `tags`. Empty or absent keeps every scenario. */
  scenarios?: readonly string[] | undefined;
}

/**
 * Every instance the filter admits, in dispatch order (artifacts, scenarios,
 * then Examples rows), minted the way expansion mints them. Nothing is
 * projected. An Outline with no Examples rows yields no instance, as it yields
 * no plan.
 */
export function scenarioInstances(
  corpus: readonly CorpusArtifact[],
  filter: InstanceFilter = {},
): ScenarioInstance[] {
  const instances: ScenarioInstance[] = [];
  for (const { artifact } of corpus) {
    const matched = filterScenariosByName(
      filterScenariosByTags(artifact.scenarios, filter.tags),
      filter.scenarios,
    );
    for (const scenario of matched) {
      const rows = scenario.rows === null ? [null] : scenario.rows.map((_, index) => index);
      for (const row of rows) {
        instances.push({
          feature: artifact.feature,
          scenarioInstanceId: scenarioInstanceIdFor(artifact.feature, scenario, row),
          artifact,
          scenario,
          row,
        });
      }
    }
  }
  return instances;
}

/**
 * The stable identity a selection matches on. The instance id already embeds
 * the feature; carrying the feature too means a hash collision across features
 * could never select the wrong one.
 */
export function instanceKey(scenario: { feature: string; scenarioInstanceId: string }): string {
  return `${scenario.feature}\u0000${scenario.scenarioInstanceId}`;
}

/** The RunPlans of exactly these instances, in their order. Throws ExpandError on a projection fault. */
export function projectInstances(
  instances: readonly ScenarioInstance[],
  vars: Record<string, string> | undefined,
  devices?: DevicePlan,
): ExpandedRunPlan[] {
  return instances.flatMap(({ artifact, scenario, row }) =>
    projectScenario(scenario, artifact, {
      // `row` narrows an Outline to the selected row; a plain scenario has none.
      ...(row !== null ? { row } : {}),
      ...(vars !== undefined ? { vars } : {}),
      ...(devices !== undefined ? { devices } : {}),
    }),
  );
}
