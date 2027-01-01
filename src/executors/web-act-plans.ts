import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RunEvent } from "../contracts/events.js";
import { type ActPlan, actPlanSchema } from "./web-fast-act.js";

/**
 * The host side of the compact `act` resolver: the plans file, and the one way
 * plans get into it. A run never writes this file. `attest plans` does, from a
 * finished run's journal, so what is replayed later is a reviewed, committed
 * artifact and the guest keeps no way to write to the host.
 */

/** Beside the feature files, like the device baseline: a reviewed artifact. */
export const ACT_PLANS_FILENAME = "web-act-plans.json";

/** The code of the diagnostic a replayable `act` reports its plan in. */
export const ACT_PLAN_DIAGNOSTIC = "attest.web.act-plan";

export const actPlansFileSchema = z.strictObject({
  version: z.literal(1),
  plans: z.array(actPlanSchema),
});

export function actPlansPathIn(acceptanceRoot: string): string {
  return join(acceptanceRoot, ACT_PLANS_FILENAME);
}

/**
 * For the app's registration: `act: { resolver: "compact", plans: readActPlans(path) }`.
 * A missing file is no plans (the first run records them). A malformed file
 * throws: replaying from a half-read file would silently fall back to the
 * model and hide that the file is broken.
 */
export function readActPlans(path: string | URL): ActPlan[] {
  const file = typeof path === "string" ? path : fileURLToPath(path);
  if (!existsSync(file)) return [];
  const parsed = actPlansFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`${file} is not a web act plans file: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.plans;
}

export interface CollectedActPlans {
  plans: ActPlan[];
  /** Plans left out because their step or their scenario did not pass. */
  fromFailures: number;
  /** Keys two passing steps recorded differently; neither is kept. */
  conflicting: number;
}

/**
 * The plans worth keeping from one run. Only a step that passed, inside a
 * scenario that passed, counts: a click that led to a failure is not a
 * resolution to repeat. A key recorded two different ways in the same run
 * (one instruction, one path, two page states) is dropped, so the file does
 * not depend on the order scenarios happened to finish in.
 */
export function collectActPlans(events: Iterable<RunEvent>): CollectedActPlans {
  const passedScenarios = new Set<string>();
  const candidates: { scenario: string; passed: boolean; plan: ActPlan }[] = [];
  for (const event of events) {
    if (event.kind === "scenario-finished") {
      if (event.outcome === "passed") passedScenarios.add(event.scenarioInstanceId);
      continue;
    }
    if (event.kind !== "operation-finished") continue;
    for (const diagnostic of event.operation.diagnostics) {
      if (diagnostic.code !== ACT_PLAN_DIAGNOSTIC) continue;
      const plan = actPlanSchema.safeParse(
        (diagnostic.detail as { plan?: unknown } | undefined)?.plan,
      );
      if (!plan.success) continue;
      candidates.push({
        scenario: event.scenarioInstanceId,
        passed: event.operation.status === "passed",
        plan: plan.data,
      });
    }
  }
  const byKey = new Map<string, ActPlan>();
  const conflicts = new Set<string>();
  let fromFailures = 0;
  for (const { scenario, passed, plan } of candidates) {
    if (!passed || !passedScenarios.has(scenario)) {
      fromFailures += 1;
      continue;
    }
    const seen = byKey.get(plan.key);
    if (seen !== undefined && JSON.stringify(seen) !== JSON.stringify(canonical(plan))) {
      conflicts.add(plan.key);
    }
    byKey.set(plan.key, canonical(plan));
  }
  for (const key of conflicts) byKey.delete(key);
  return { plans: sorted(byKey.values()), fromFailures, conflicting: conflicts.size };
}

/** A recorded plan replaces the file's plan for the same key; the rest stay. */
export function mergeActPlans(
  existing: readonly ActPlan[],
  recorded: readonly ActPlan[],
): { plans: ActPlan[]; added: number; updated: number } {
  const byKey = new Map(existing.map((plan) => [plan.key, canonical(plan)]));
  let added = 0;
  let updated = 0;
  for (const plan of recorded) {
    const before = byKey.get(plan.key);
    if (before === undefined) added += 1;
    else if (JSON.stringify(before) !== JSON.stringify(canonical(plan))) updated += 1;
    byKey.set(plan.key, canonical(plan));
  }
  return { plans: sorted(byKey.values()), added, updated };
}

/** Fixed field order, so two writes of the same plans are the same bytes. */
function canonical({ key, action, selector, fingerprint, valueSpan }: ActPlan): ActPlan {
  return { key, action, selector, fingerprint, valueSpan };
}

function sorted(plans: Iterable<ActPlan>): ActPlan[] {
  return [...plans].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** One plan per line, sorted by key: a re-record shows up as the lines that changed. */
export function serializeActPlans(plans: readonly ActPlan[]): string {
  const lines = sorted(plans.map(canonical)).map((plan) => `    ${JSON.stringify(plan)}`);
  return `{\n  "version": 1,\n  "plans": [${lines.length > 0 ? `\n${lines.join(",\n")}\n  ` : ""}]\n}\n`;
}

export function writeActPlans(path: string, plans: readonly ActPlan[]): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, serializeActPlans(plans));
  renameSync(tmp, path);
}
