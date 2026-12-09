import { describe, expect, it } from "vitest";
import {
  buildExecSummary,
  clipToOneLine,
  createProgressObserver,
  summaryLines,
} from "../../src/cli/exec-summary.js";
import type { RunEvent } from "../../src/contracts/events.js";
import type { RunReport, RunScenarioResult, ScenarioOutcome } from "../../src/contracts/report.js";
import { execSummarySchema } from "../../src/index.js";

// Only the fields the summary reads are meaningful; the rest satisfy the type.
function scenario(
  name: string,
  outcome: ScenarioOutcome,
  errors: string[] = [],
  feature = "features/auth/login.feature",
): RunScenarioResult {
  return {
    scenarioInstanceId: `features-auth-login-${name.toLowerCase().replace(/\W+/g, "-")}-i0-00000000`,
    feature,
    report: {
      version: 2,
      scenario: name,
      rule: null,
      outcome,
      sessionStatus: outcome === "passed" ? "completed" : "failed",
      startedAt: "2026-12-09T10:00:00.000Z",
      durationMs: 1000,
      sessions: [],
      steps: [],
      pulledEvidence: [],
      diagnostics: [
        { severity: "warning", code: "attest.test.noise", message: "not an error" },
        ...errors.map((message) => ({ severity: "error" as const, code: "attest.test", message })),
      ],
      llm: {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        costUsd: 0,
        verbCallCount: 0,
        meteredCallCount: 0,
        llmCallCount: 0,
      },
    },
  } as RunScenarioResult;
}

function report(scenarios: RunScenarioResult[]): RunReport {
  return {
    runId: "run_test-0001",
    finalizeStatus: "failed",
    scenarios,
  } as unknown as RunReport;
}

describe("the end-of-run summary", () => {
  const summary = buildExecSummary({
    report: report([
      scenario("Skipped one", "skipped"),
      scenario("Unknown one", "unknown", ["session bootstrap failed: VM exited during boot"]),
      scenario("Passing one", "passed"),
      scenario("Failed one", "failed", ["wrong password accepted\nat step 2", "second error"]),
    ]),
    reportPath: "/runs/run_test-0001/run-report.json",
    exitCode: 4,
  });

  it("summaryCountsEveryOutcomeAndListsNonPassingFailedFirst", () => {
    expect(summaryLines(summary)).toEqual([
      "scenarios: 1 passed, 1 failed, 1 unknown, 1 skipped",
      "failed   features/auth/login.feature › Failed one — wrong password accepted…",
      "unknown  features/auth/login.feature › Unknown one — session bootstrap failed: VM exited during boot",
      "skipped  features/auth/login.feature › Skipped one",
    ]);
  });

  it("jsonSummaryCarriesEveryScenarioInReportOrderAndPassesItsStrictSchema", () => {
    const parsed = execSummarySchema.parse(JSON.parse(JSON.stringify(summary)));
    expect(parsed.counts).toEqual({ passed: 1, failed: 1, unknown: 1, skipped: 1 });
    expect(parsed.scenarios.map((s) => [s.name, s.outcome, s.reason])).toEqual([
      ["Skipped one", "skipped", undefined],
      ["Unknown one", "unknown", "session bootstrap failed: VM exited during boot"],
      ["Passing one", "passed", undefined],
      ["Failed one", "failed", "wrong password accepted…"],
    ]);
    expect(parsed.exitCode).toBe(4);
    expect(parsed.version).toBe(1);
  });

  it("theSchemaRefusesAFieldItDoesNotDeclare: a writer typo cannot leave the package", () => {
    expect(() => execSummarySchema.parse({ ...summary, extra: true })).toThrow();
  });
});

describe("clipping a reason to one line", () => {
  it("keepsAShortSingleLineVerbatim", () => {
    expect(clipToOneLine("  boom  ")).toBe("boom");
  });

  it("marksADroppedSecondLineWithAnEllipsis", () => {
    expect(clipToOneLine("first\nsecond")).toBe("first…");
  });

  it("capsByCodePointNeverSplittingASurrogatePair", () => {
    const clipped = clipToOneLine("😀".repeat(10), 3);
    expect(clipped).toBe("😀😀😀…");
  });
});

describe("progress lines", () => {
  function events(): RunEvent[] {
    const base = { feature: "features/auth/login.feature", rule: null, personas: ["casey"] };
    return [
      {
        seq: 2,
        ts: "2026-12-09T10:00:00.000Z",
        kind: "scenario-started",
        scenarioInstanceId: "a",
        scenario: "Sign in",
        ...base,
      },
      {
        seq: 3,
        ts: "2026-12-09T10:00:00.500Z",
        kind: "scenario-started",
        scenarioInstanceId: "b",
        scenario: "Sign in with a wrong password",
        ...base,
      },
      {
        seq: 9,
        ts: "2026-12-09T10:00:04.700Z",
        kind: "scenario-finished",
        scenarioInstanceId: "b",
        outcome: "failed",
        sessionStatus: "completed",
        diagnostics: [],
      },
      {
        seq: 10,
        ts: "2026-12-09T10:00:05.000Z",
        kind: "scenario-finished",
        scenarioInstanceId: "a",
        outcome: "passed",
        sessionStatus: "completed",
        diagnostics: [],
      },
    ] as RunEvent[];
  }

  it("oneLinePerFinishedScenarioNumberedInFinishOrderWithTheReportsDuration", () => {
    const lines: string[] = [];
    const observe = createProgressObserver({ total: 12, write: (line) => lines.push(line) });
    for (const event of events()) observe(event);
    expect(lines).toEqual([
      "[1/12] failed   features/auth/login.feature › Sign in with a wrong password  4.2s\n",
      "[2/12] passed   features/auth/login.feature › Sign in  5.0s\n",
    ]);
  });
});
