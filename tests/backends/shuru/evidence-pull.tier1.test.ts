import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import {
  EVIDENCE_PULL_FAILED_CODE,
  Orchestrator,
  pullScenarioEvidence,
  runPlans,
} from "../../../src/runtime/index.js";
import { probeBundleFiles, useTier1Substrate } from "./tier1.js";

// The only inputs to the lookup are run-report.json fields. The re-entry half
// needs a real backend: Shuru reaps a session's storage with its microVM, so
// the second pull runs against bytes that are gone. Skips when shuru,
// attest-base or dist/ is absent.

const VM_CASE_TIMEOUT_MS = 300_000;

const substrate = useTier1Substrate("evidence-pull.tier1", { dist: true });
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

const INSTANCE = "evpull-solo-i0";
const PERSONA = "sam";

// The guest emits the runner's trusted $SCENARIO_ID/$PERSONA onto a child's
// stdout, a marker host-side code could not forge.
function markPlan(): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "evpull-solo-i0-s0",
    scenario: "the pulled transcript resolves from the report",
    spec: { specVersion: 2, source: { kind: "action", id: "evpull" } },
    steps: [
      {
        call: { surface: "web", module: "probe", verb: "echoMark" },
        body: { scenario: "$SCENARIO_ID", persona: "$PERSONA" },
        assert: [{ expr: ".data.exitCode == 0", check: "the marker was emitted in-session" }],
      },
    ],
  });
  return {
    persona: PERSONA,
    feature: "features/evpull/transcript.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/marker.md",
    scenarioInstanceId: INSTANCE,
    stepText: "emit the marker",
    plan,
  };
}

describe.runIf(reason !== null)("evidence pull (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "a real microVM's subprocess transcript resolves from the report, and survives re-entry (tier 1)",
  () => {
    it(
      "reportDataAloneResolvesThePulledTranscriptAndARePullKeepsEveryByte",
      async () => {
        const runsRoot = freshDir("shuru-evpull-runs-");
        const bundleDir = freshDir("shuru-evpull-bundle-");
        const files = probeBundleFiles(bundleDir);
        const orchestrator = new Orchestrator({ provider: shuruProvider({}) });
        try {
          const { report } = await runPlans([markPlan()], {
            orchestrator,
            baseUrl: "http://sut.invalid:3000",
            files,
            runsRoot,
          });

          expect(report.finalizeStatus).toBe("passed");
          const scenario = report.scenarios[0];
          expect(scenario).toBeDefined();
          const session = scenario?.report.sessions[0];
          expect(session?.persona).toBe(PERSONA);

          const evidenceRoot = join(
            runsRoot,
            report.runId,
            "scenarios",
            scenario?.scenarioInstanceId ?? "",
            session?.persona ?? "",
          );
          const transcriptDir = join(evidenceRoot, "subproc");
          const names = readdirSync(transcriptDir).filter((n) => n.endsWith(".log"));
          expect(names.length).toBeGreaterThan(0);

          const before = new Map(
            names.map((n) => [n, readFileSync(join(transcriptDir, n), "utf8")] as const),
          );
          const joined = [...before.values()].join("\n");
          expect(joined).toContain("# subproc invocation");
          expect(joined).toContain(`evsep:${INSTANCE}:${PERSONA}`);
          expect(
            scenario?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE),
          ).toEqual([]);

          // The listing is perturbed (+1 byte per artifact) and the reads are counted.
          // The Shuru client answers `artifacts()` from a cache, so unperturbed sizes
          // would match the landed bytes and the sink's size short circuit would skip
          // the re-pull, leaving the already-on-disk rescue unexercised.
          const refs = names.map((n) => `subproc/${n}`);
          let reads = 0;
          let rejections = 0;
          const source = {
            sessionArtifacts: (sid: string) =>
              orchestrator.sessionArtifacts(sid).map((a) => ({ ...a, bytes: a.bytes + 1 })),
            readSessionArtifact: async (sid: string, artifactId: string) => {
              reads++;
              try {
                return await orchestrator.readSessionArtifact(sid, artifactId);
              } catch (e) {
                rejections++;
                throw e;
              }
            },
          };
          const second = await pullScenarioEvidence({
            source,
            runsRoot,
            runId: report.runId,
            scenarioInstanceId: scenario?.scenarioInstanceId ?? "",
            sessions: new Map([[PERSONA, session?.sessionId ?? ""]]),
            expectedRefs: new Map([[PERSONA, new Set(refs)]]),
          });

          // One read per transcript, each rejected by the reaped session.
          expect(reads).toBe(names.length);
          expect(rejections).toBe(reads);

          expect(second.diagnostics).toEqual([]);
          expect([...(second.landed.get(PERSONA) ?? [])].sort()).toEqual([...refs].sort());
          for (const [name, content] of before) {
            expect(readFileSync(join(transcriptDir, name), "utf8")).toBe(content);
          }
        } finally {
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
