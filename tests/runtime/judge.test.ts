import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flattenScenarioOperations,
  parseRunEvent,
  parseRunPlanV1,
} from "../../src/contracts/index.js";
import { buildStaticReport } from "../../src/dashboard/index.js";
import { renderScenarioBodyHtml } from "../../src/dashboard/scenario-view.js";
import { scenarioViewModelFromFold } from "../../src/dashboard/view-model.js";
import { foldRunEvents } from "../../src/events/index.js";
import { judgeRawSchema } from "../../src/executors/index.js";
import { generateBundle, judgeExecutor, parseRunReport } from "../../src/index.js";
import { createFakeSessionProvider } from "../../src/runtime/fake-provider.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../src/runtime/index.js";
import { anthropicResponse } from "../helpers/anthropic-response.js";
import { must } from "../helpers/must.js";

const dirs: string[] = [];
function dir() {
  const path = mkdtempSync(join(tmpdir(), "attest-judge-"));
  dirs.push(path);
  return path;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("judge bundle, dispatch, assertions and report", () => {
  it.each([
    [7, true],
    [6, true],
    [6, false],
    [null, true],
    [null, false],
  ] as const)(
    "score %s with expected passed=%s preserves interaction vs business outcome through the real daemon",
    async (score, expectedPassed) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementation(async () =>
            anthropicResponse(
              score === null
                ? "malformed"
                : JSON.stringify({ score, reasoning: "Synthetic controlled judgment." }),
            ),
          ),
      );
      const bundleDir = dir();
      generateBundle({
        bundleDir,
        acceptanceRoot: "acceptance",
        envAllowlist: [],
        networkAllowlist: [],
        drivers: [
          {
            surface: "text",
            module: "summary",
            sourceUrl: new URL(
              "../fixtures/judge-app/acceptance/drivers/text/summary.ts",
              import.meta.url,
            ),
          },
        ],
        executors: [
          {
            id: judgeExecutor.id,
            exportName: judgeExecutor.runtime.exportName,
            runtimeModule: judgeExecutor.runtime.module,
            config: { ...judgeExecutor.defaults, model: "anthropic/claude-haiku-4-5" },
            evidence: {},
          },
        ],
      });
      const orchestrator = new Orchestrator({
        provider: createFakeSessionProvider({
          artifactsRoot: dir(),
          resolveSecret: () => "synthetic-judge-secret",
        }),
      });
      const runsRoot = dir();
      try {
        const result = await runPlans(
          [
            {
              persona: "casey",
              feature: "features/summary.feature",
              phase: "then",
              rule: null,
              l2File: "verifications/summary.md",
              scenarioInstanceId: "summary-i0",
              stepText: "the summary preserves meaning",
              plan: parseRunPlanV1({
                version: 1,
                planId: "summary-i0-s0",
                scenario: "semantic judgment",
                spec: { specVersion: 2, source: { kind: "verification", id: "summary" } },
                steps: [
                  {
                    call: { surface: "text", module: "summary", verb: "compare" },
                    body: {
                      actual: "The blue door closed.",
                      canonical: "Someone shut the blue door.",
                      criterion: "meaning",
                      threshold: 7,
                    },
                    assert: [
                      {
                        expr: `.data.passed == ${expectedPassed}`,
                        check: "score meets the expected threshold decision",
                      },
                    ],
                  },
                ],
              }),
            },
          ],
          {
            orchestrator,
            baseUrl: "https://example.test",
            files: resolveBundleSessionFiles(bundleDir),
            secretNames: ["ANTHROPIC_API_KEY"],
            runsRoot,
          },
        );
        const report = parseRunReport(
          JSON.parse(readFileSync(join(runsRoot, result.report.runId, "run-report.json"), "utf8")),
        );
        expect(report.finalizeStatus).toBe(
          score !== null && score >= 7 === expectedPassed ? "passed" : "failed",
        );
        const operation = must(flattenScenarioOperations(must(report.scenarios[0]).report)[0]);
        expect(operation.envelope?.status).toBe(score === null ? "failed" : "completed");
        if (score !== null)
          expect(judgeRawSchema.parse(operation.envelope?.data).passed).toBe(score === 7);
        expect(operation.envelope?.subActions[0]?.executor).toBe("judge");
        expect(operation.envelope?.subActions[0]?.llm).toMatchObject({
          provider: "anthropic",
          model: "anthropic/claude-haiku-4-5-20251001",
        });
        expect(report.llmTotals.promptTokens).toBe(120);
        expect(report.llmTotals.cachedInputTokens).toBe(40);
        expect(report.llmTotals.verbCallCount).toBe(1);
        expect(report.llmTotals.llmCallCount).toBe(1);
        const runDir = join(runsRoot, report.runId);
        const events = readFileSync(join(runDir, "events.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => parseRunEvent(JSON.parse(line)));
        const liveModel = scenarioViewModelFromFold(foldRunEvents(events), "summary-i0");
        expect(liveModel).not.toBeNull();
        const liveHtml = renderScenarioBodyHtml(must(liveModel));
        expect(liveHtml).toContain("judge LLM");
        expect(liveHtml).toContain("prompt to judge:");
        expect(liveHtml).toContain("anthropic/claude-haiku-4-5-20251001");
        expect(liveHtml).not.toContain("Stagehand");
        const built = await buildStaticReport({ runDir });
        expect(built.partial).toBe(false);
        // The scenario's own page: the run page is an index.
        const staticHtml = readFileSync(must(built.scenarioPages[0]).path, "utf8");
        expect(staticHtml).toContain("judge LLM");
        expect(staticHtml).toContain("prompt to judge:");
        expect(staticHtml).toContain("anthropic/claude-haiku-4-5-20251001");
        expect(staticHtml).not.toContain("Stagehand LLM");
      } finally {
        await orchestrator.dispose();
      }
    },
  );
});
