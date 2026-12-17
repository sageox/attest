// Recompiling unchanged sources must yield a byte-identical file, so every
// object is rebuilt with keys in a canonical order: schema-declaration order for
// the artifact's own fields, lexicographic for opaque payload subtrees (`spec`,
// `params`, Examples `rows`).

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type {
  PlanArtifact,
  PlanArtifactExcluded,
  PlanArtifactScenario,
  PlanArtifactStep,
} from "./schema.js";

// Skips `undefined` (an absent optional); keeps `null`.
function ordered(entries: [string, unknown][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Sorts object keys recursively and preserves array order. The one
// canonicalization primitive: manifest.ts reuses it so both artifact families
// canonicalize the same shape identically.
export function canonOpaque(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonOpaque);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      out[key] = canonOpaque(src[key]);
    }
    return out;
  }
  return value;
}

function canonStep(step: PlanArtifactStep): Record<string, unknown> {
  return ordered([
    ["phase", step.phase],
    ["stepText", step.stepText],
    ["persona", step.persona],
    ["device", step.device],
    [
      "source",
      ordered([
        ["l2File", step.source.l2File],
        ["variant", step.source.variant],
        ["alias", step.source.alias],
      ]),
    ],
    ["spec", canonOpaque(step.spec)],
    ["params", step.params === undefined ? undefined : canonOpaque(step.params)],
  ]);
}

function canonScenario(scenario: PlanArtifactScenario): Record<string, unknown> {
  return ordered([
    ["name", scenario.name],
    ["index", scenario.index],
    ["rule", scenario.rule],
    ["tags", scenario.tags],
    [
      "inputs",
      scenario.inputs.map((input) =>
        ordered([
          ["name", input.name],
          ["source", input.source],
          ["required", input.required],
        ]),
      ),
    ],
    ["rows", scenario.rows === null ? null : scenario.rows.map(canonOpaque)],
    ["steps", scenario.steps.map(canonStep)],
  ]);
}

function canonExcluded(excluded: PlanArtifactExcluded): Record<string, unknown> {
  return ordered([
    ["name", excluded.name],
    ["index", excluded.index],
    ["tags", excluded.tags],
    ["reason", excluded.reason],
    ["stepText", excluded.stepText],
  ]);
}

function canonPlan(plan: PlanArtifact): Record<string, unknown> {
  return ordered([
    ["schemaVersion", plan.schemaVersion],
    ["planContract", plan.planContract],
    ["compilerVersion", plan.compilerVersion],
    ["feature", plan.feature],
    ["featureName", plan.featureName],
    [
      "fingerprint",
      ordered([
        [
          "inputs",
          plan.fingerprint.inputs.map((input) =>
            ordered([
              ["path", input.path],
              ["oid", input.oid],
            ]),
          ),
        ],
      ]),
    ],
    ["excluded", plan.excluded.map(canonExcluded)],
    ["scenarios", plan.scenarios.map(canonScenario)],
  ]);
}

/** Byte-identical for deep-equal input. Ends with a trailing LF. */
export function serializePlanArtifact(plan: PlanArtifact): string {
  return `${JSON.stringify(canonPlan(plan), null, 2)}\n`;
}

/**
 * The temp file lives in the target's directory so the rename stays on one
 * filesystem and is atomic: a reader sees the old file or the complete new one.
 */
export function writeArtifactAtomic(filePath: string, contents: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, contents, "utf8");
    renameSync(tmp, filePath);
  } finally {
    // tmp still exists only when the write or the rename threw.
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

export function writePlanArtifact(filePath: string, plan: PlanArtifact): void {
  writeArtifactAtomic(filePath, serializePlanArtifact(plan));
}
