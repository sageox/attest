import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import { Orchestrator, runPlans } from "../../../src/runtime/index.js";
import { probeBundleFiles, useTier1Substrate } from "./tier1.js";

// Three real VM boots: one solo scenario and one two-persona gang. Skips when
// shuru, attest-base or dist/ is absent.

const VM_CASE_TIMEOUT_MS = 300_000;

const substrate = useTier1Substrate("evidence-separation.tier1", { dist: true });
const reason = substrate.staticReason;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SOLO_INSTANCE = "evsep-solo-i0";
const GANG_INSTANCE = "evsep-gang-i0";

function markPlan(
  persona: string,
  instanceId: string,
  planId: string,
  feature: string,
): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId,
    scenario: `evidence separation ${instanceId}`,
    spec: { specVersion: 2, source: { kind: "action", id: "evsep" } },
    steps: [
      {
        call: { surface: "web", module: "probe", verb: "echoMark" },
        // Whole-value placeholders: the runner substitutes its trusted per-session
        // identity, so the guest emits what the session is.
        body: { scenario: "$SCENARIO_ID", persona: "$PERSONA" },
        assert: [{ expr: ".data.exitCode == 0", check: "the marker was emitted in-session" }],
      },
    ],
  });
  return {
    persona,
    feature,
    phase: "when",
    rule: null,
    l2File: "business-actions/marker.md",
    scenarioInstanceId: instanceId,
    stepText: "emit the marker",
    plan,
  };
}

function pulledLogs(runsRoot: string, runId: string, instanceId: string, persona: string): string {
  const dir = join(runsRoot, runId, "scenarios", instanceId, persona, "subproc");
  const names = readdirSync(dir).filter((n) => n.endsWith(".log"));
  expect(names.length).toBeGreaterThan(0);
  return names.map((n) => readFileSync(join(dir, n), "utf8")).join("\n");
}

describe.runIf(reason !== null)("evidence separation (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "per-session evidence stays separated across scenarios and a two-persona gang (tier 1)",
  () => {
    it(
      "threeRealSessionsPullTheirOwnBytesAndNoSiblings",
      async () => {
        const runsRoot = freshDir("shuru-evsep-runs-");
        const bundleDir = freshDir("shuru-evsep-bundle-");
        const files = probeBundleFiles(bundleDir);
        const orchestrator = new Orchestrator({ provider: shuruProvider({}) });
        try {
          const result = await runPlans(
            [
              markPlan("solo", SOLO_INSTANCE, "evsep-solo-i0-s0", "features/evsep/solo.feature"),
              markPlan("alice", GANG_INSTANCE, "evsep-gang-i0-s0", "features/evsep/gang.feature"),
              markPlan("bob", GANG_INSTANCE, "evsep-gang-i0-s1", "features/evsep/gang.feature"),
            ],
            {
              orchestrator,
              baseUrl: "http://sut.invalid:3000",
              files,
              runsRoot,
            },
          );

          expect(result.report.finalizeStatus).toBe("passed");
          const runId = result.report.runId;

          const cells: [string, string][] = [
            [SOLO_INSTANCE, "solo"],
            [GANG_INSTANCE, "alice"],
            [GANG_INSTANCE, "bob"],
          ];
          const markers = new Map<string, string>();
          for (const [instanceId, persona] of cells) {
            markers.set(`${instanceId}/${persona}`, `evsep:${instanceId}:${persona}`);
          }
          for (const [instanceId, persona] of cells) {
            const log = pulledLogs(runsRoot, runId, instanceId, persona);
            expect(log).toContain(markers.get(`${instanceId}/${persona}`) as string);
            // Gang siblings share a scenario directory but never a session directory.
            for (const [otherKey, otherMark] of markers) {
              if (otherKey === `${instanceId}/${persona}`) continue;
              expect(log).not.toContain(otherMark);
            }
          }
        } finally {
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
