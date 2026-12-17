// Per-device expansion (ADR-009): a web scenario runs once on every device the
// suite declares. This module decides which devices a scenario runs on and
// names the resulting instances; expansion itself lives in expand.ts.

import {
  type DeviceLimit,
  type DeviceProfileName,
  deviceLimitSchema,
  deviceProfileNameSchema,
  deviceRunOnSchema,
} from "../contracts/device-profile.js";
import type { PlanArtifactScenario } from "./schema.js";

/** What the web executor's `browser` config says about devices, normalized. */
export interface DevicePlan {
  /** The devices every web scenario runs on. Empty when only `limits` is set. */
  runOn: readonly DeviceProfileName[];
  /** Keyed by tag with its leading `@`. */
  limits: ReadonlyMap<string, DeviceLimit>;
  /** Personas pinned to one device; they never expand. */
  pinned: Readonly<Record<string, DeviceProfileName>>;
}

const tagOf = (tag: string): string => (tag.startsWith("@") ? tag : `@${tag}`);

/**
 * Reads the web executor's raw manifest config. Undefined when it declares no
 * `runOn` and no `limits`, which leaves every scenario unexpanded and every
 * output exactly as it was before devices ran scenarios.
 *
 * Lenient on purpose: registration already refused a malformed block, and a
 * hand-edited manifest must degrade to "no expansion" rather than crash.
 */
export function devicePlanFromWebConfig(webConfig: unknown): DevicePlan | undefined {
  if (typeof webConfig !== "object" || webConfig === null) return undefined;
  const browser = (webConfig as { browser?: unknown }).browser;
  if (typeof browser !== "object" || browser === null || Array.isArray(browser)) return undefined;
  const { runOn, limits, devices } = browser as Record<string, unknown>;
  const parsedRunOn = deviceRunOnSchema.safeParse(runOn);
  const limitEntries =
    typeof limits === "object" && limits !== null && !Array.isArray(limits)
      ? Object.entries(limits).flatMap(([tag, value]) => {
          const parsed = deviceLimitSchema.safeParse(value);
          return parsed.success ? [[tagOf(tag), parsed.data] as const] : [];
        })
      : [];
  if (!parsedRunOn.success && limitEntries.length === 0) return undefined;
  const pinnedEntries =
    typeof devices === "object" && devices !== null && !Array.isArray(devices)
      ? Object.entries(devices).flatMap(([persona, name]) => {
          const parsed = deviceProfileNameSchema.safeParse(name);
          return parsed.success ? [[persona, parsed.data] as const] : [];
        })
      : [];
  return {
    runOn: parsedRunOn.success ? parsedRunOn.data : [],
    limits: new Map(limitEntries),
    pinned: Object.fromEntries(pinnedEntries),
  };
}

/**
 * True when some step that drives the web surface belongs to a persona the
 * config does not pin. A scenario whose web personas are all pinned would
 * expand into identical instances, so it stays one.
 */
export function scenarioExpandsAcrossDevices(
  plan: DevicePlan,
  scenario: Pick<PlanArtifactScenario, "steps">,
): boolean {
  return scenario.steps.some(
    (step) =>
      step.spec.operations.some((op) => op.call.surface === "web") &&
      !Object.hasOwn(plan.pinned, step.persona),
  );
}

/**
 * The devices a scenario runs on, in `runOn` order: the intersection of
 * `runOn` with every limit whose tag the scenario carries. Undefined when the
 * scenario does not expand. An empty array means the limits exclude every
 * device, which the callers report.
 */
export function devicesForScenario(
  plan: DevicePlan,
  scenario: Pick<PlanArtifactScenario, "tags" | "steps">,
): DeviceProfileName[] | undefined {
  if (!scenarioExpandsAcrossDevices(plan, scenario)) return undefined;
  const limits = scenario.tags.flatMap((tag) => plan.limits.get(tagOf(tag)) ?? []);
  return plan.runOn.filter((device) => limits.every((limit) => limit.runOn.includes(device)));
}

/**
 * `-d-<device>` closes the id the corpus snapshot mints, so the snapshot's
 * (device-less) instance is the id minus this suffix. Dash-delimited so it
 * stays a path segment and a slug.
 */
export function deviceInstanceId(instanceId: string, device: DeviceProfileName): string {
  return `${instanceId}-d-${device}`;
}

/** The corpus snapshot's id for an instance a device suffix was added to. */
export function corpusInstanceId(instanceId: string, device: string | undefined): string {
  if (device === undefined) return instanceId;
  const suffix = `-d-${device}`;
  return instanceId.endsWith(suffix) ? instanceId.slice(0, -suffix.length) : instanceId;
}

export interface DevicePlanProblem {
  message: string;
}

/**
 * The authoring faults `attest compile --strict` refuses, judged over the
 * scenarios that compiled: a limit no scenario carries is dead config that
 * hides a typo, and one naming a device the suite never runs on can never
 * take effect.
 */
export function devicePlanProblems(
  plan: DevicePlan,
  scenarios: readonly (Pick<PlanArtifactScenario, "tags" | "steps" | "name"> & {
    feature: string;
  })[],
): DevicePlanProblem[] {
  const problems: DevicePlanProblem[] = [];
  const used = new Set(scenarios.flatMap((scenario) => scenario.tags.map(tagOf)));
  for (const [tag, limit] of plan.limits) {
    if (limit.reason.trim() === "") {
      problems.push({ message: `browser.limits ${tag} has an empty reason` });
    }
    if (!used.has(tag)) {
      problems.push({
        message: `browser.limits ${tag} matches no scenario: no compiled scenario carries ${tag} (a typo in the tag, or the limit is stale)`,
      });
    }
    const outside = limit.runOn.filter((device) => !plan.runOn.includes(device));
    if (outside.length > 0) {
      problems.push({
        message: `browser.limits ${tag} names ${outside.join(", ")}, outside browser.runOn [${plan.runOn.join(", ")}]: a limit narrows the devices a suite runs on, it cannot add one`,
      });
    }
  }
  for (const scenario of scenarios) {
    if (devicesForScenario(plan, scenario)?.length === 0) {
      problems.push({
        message: `${scenario.feature}: scenario "${scenario.name}" runs on no device: its limit tags share no device with browser.runOn`,
      });
    }
  }
  return problems;
}
