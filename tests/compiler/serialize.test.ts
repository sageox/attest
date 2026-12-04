import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Spying on the node:fs namespace is impossible under ESM, so the module is
// mocked and every call goes to the real implementation unless a toggle asks a
// specific op to fail.
const faults = vi.hoisted(() => ({ renameThrows: false, writeThrows: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (faults.writeThrows) {
        actual.appendFileSync(args[0] as string, "partial\n");
        throw new Error("ENOSPC: simulated disk full mid-write");
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (faults.renameThrows) {
        throw new Error("EXDEV: simulated cross-device rename");
      }
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
  };
});

import {
  PlanArtifactSchema,
  serializePlanArtifact,
  writeArtifactAtomic,
  writePlanArtifact,
} from "../../src/compiler/index.js";
import type { PlanArtifact } from "../../src/index.js";

function validPlan(): PlanArtifact {
  return PlanArtifactSchema.parse({
    schemaVersion: 1,
    planContract: "v1",
    compilerVersion: 1,
    feature: "features/workspace/team-creation.feature",
    featureName: "Workspace Creation",
    fingerprint: {
      inputs: [
        {
          path: "features/workspace/team-creation.feature",
          oid: "8f3a0000000000000000000000000000000000ab",
        },
      ],
    },
    excluded: [],
    scenarios: [
      {
        name: "Successful workspace creation",
        index: 0,
        rule: null,
        tags: ["@validated"],
        inputs: [{ name: "WORKSPACE_NAME", source: "capture", required: true }],
        rows: null,
        steps: [
          {
            phase: "when",
            stepText: 'Gabe creates a workspace called "Aurora"',
            persona: "gabe",
            source: {
              l2File: "business-actions/create-workspace.md",
              variant: "primary",
              alias: '{persona} creates a workspace called "{workspace_name}"',
            },
            spec: {
              version: 2,
              source: { kind: "action", id: "create-workspace" },
              operations: [
                {
                  call: { surface: "web", module: "workspace", verb: "create" },
                  body: { name: "$WORKSPACE_NAME" },
                  exports: { WORKSPACE_SLUG: ".data.slug" },
                },
              ],
            },
            params: { WORKSPACE_NAME: "Aurora" },
          },
        ],
      },
    ],
  });
}

function reorderedClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reorderedClone) as unknown as T;
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).reverse()) {
      out[key] = reorderedClone(src[key]);
    }
    return out as unknown as T;
  }
  return value;
}

describe("serializePlanArtifact — determinism", () => {
  it("double-serialize is byte-identical", () => {
    const plan = validPlan();
    expect(serializePlanArtifact(plan)).toBe(serializePlanArtifact(plan));
  });

  it("is invariant to input key order (canonical, not insertion order)", () => {
    const plan = validPlan();
    const shuffled = reorderedClone(plan);
    expect(serializePlanArtifact(shuffled)).toBe(serializePlanArtifact(plan));
  });

  it("emits LF line endings and a single trailing newline", () => {
    const out = serializePlanArtifact(validPlan());
    expect(out.endsWith("}\n")).toBe(true);
    expect(out.includes("\r")).toBe(false);
    expect(out.endsWith("\n\n")).toBe(false);
  });

  it("uses 2-space indentation", () => {
    const out = serializePlanArtifact(validPlan());
    expect(out).toContain('\n  "schemaVersion": 1,');
  });

  it("orders structural keys per the schema, not lexicographically", () => {
    const out = serializePlanArtifact(validPlan());
    const iSchema = out.indexOf('"schemaVersion"');
    const iContract = out.indexOf('"planContract"');
    const iCompiler = out.indexOf('"compilerVersion"');
    const iFeature = out.indexOf('"feature"');
    expect(iSchema).toBeLessThan(iContract);
    expect(iContract).toBeLessThan(iCompiler);
    expect(iCompiler).toBeLessThan(iFeature);
  });

  it("sorts opaque payload (spec body) keys lexicographically for stability", () => {
    const withTwo = validPlan();
    (
      withTwo.scenarios[0]?.steps[0]?.spec as { operations: { body?: Record<string, string> }[] }
    ).operations[0].body = {
      zeta: "1",
      alpha: "2",
    };
    const out = serializePlanArtifact(withTwo);
    expect(out.indexOf('"alpha"')).toBeLessThan(out.indexOf('"zeta"'));
  });

  it("round-trips: serialized output re-parses to an equal plan", () => {
    const plan = validPlan();
    const reparsed = PlanArtifactSchema.parse(JSON.parse(serializePlanArtifact(plan)));
    expect(reparsed).toEqual(plan);
  });
});

describe("writeArtifactAtomic — atomic write + temp cleanup", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compiled-plan-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the exact contents and creates missing parent dirs", () => {
    const target = join(dir, "nested", "deep", "workspace-creation.plan.json");
    const body = serializePlanArtifact(validPlan());
    writeArtifactAtomic(target, body);
    expect(readFileSync(target, "utf8")).toBe(body);
  });

  it("leaves no .tmp orphan after a successful write", () => {
    const target = join(dir, "workspace-creation.plan.json");
    writePlanArtifact(target, validPlan());
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(target)).toBe(true);
  });

  it("is idempotent — re-writing the same plan yields identical bytes", () => {
    const target = join(dir, "workspace-creation.plan.json");
    writePlanArtifact(target, validPlan());
    const first = readFileSync(target, "utf8");
    writePlanArtifact(target, validPlan());
    expect(readFileSync(target, "utf8")).toBe(first);
  });
});

describe("writeArtifactAtomic — crash safety (failure half)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compiled-plan-fail-"));
  });
  afterEach(() => {
    faults.renameThrows = false;
    faults.writeThrows = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaps the temp and leaves a pre-existing target intact when the rename throws", () => {
    const target = join(dir, "workspace-creation.plan.json");
    const original = "PRE-EXISTING GOOD ARTIFACT\n";
    writeFileSync(target, original, "utf8");
    faults.renameThrows = true;
    expect(() => writeArtifactAtomic(target, "NEW CONTENTS\n")).toThrow(/EXDEV/);
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("reaps a partially-written temp and leaves a pre-existing target intact when the write throws", () => {
    const target = join(dir, "workspace-creation.plan.json");
    const original = "PRE-EXISTING GOOD ARTIFACT\n";
    writeFileSync(target, original, "utf8");
    faults.writeThrows = true;
    expect(() => writeArtifactAtomic(target, "NEW CONTENTS\n")).toThrow(/ENOSPC/);
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
