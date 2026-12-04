// The current report is projected down to the v1 shape and must equal the
// checked-in v1 golden (`tests/fixtures/run-report-v1-golden.json`, see
// `generate-golden-run-report.test.ts`) with zero changed paths. The documented
// additions are then asserted positively on the same capture.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ZERO_LLM_ROLLUP } from "../../../src/contracts/index.js";
import { ATTEST_VERSION, parseRunReport } from "../../../src/index.js";
import { GOLDEN_NOW_MS, captureGoldenDryRunReport, changedPaths } from "./dry-run-golden.js";

const FIXTURE_URL = new URL("../../fixtures/run-report-v1-golden.json", import.meta.url);

/**
 * The v1 payload no longer strict-parses (the version gate refuses it), so the
 * wrapper checks provenance shape only.
 */
const goldenFixtureSchema = z.strictObject({
  $comment: z.string(),
  sourceCommit: z.string().min(7),
  generator: z.string(),
  report: z.looseObject({
    version: z.literal(1),
    network: z.looseObject({}),
  }),
});

function loadGoldenReport(): Record<string, unknown> {
  const fixture = goldenFixtureSchema.parse(JSON.parse(readFileSync(FIXTURE_URL, "utf8")));
  return fixture.report;
}

/**
 * Every level projects subtractively: it destructures away the documented
 * additions and spreads the rest, so a new undocumented field survives into the
 * projection and shows up in `changedPaths`. Rebuilding a level from an
 * allowlist would silently drop such a field and leave the parity diff green.
 */
function projectToV1(current: Record<string, unknown>): Record<string, unknown> {
  const {
    browser: _browser,
    llmTotals: _llm,
    diagnostics: _runDiagnostics,
    engine: _engine,
    ...run
  } = current;
  const { unrestricted: _unrestricted, ...network } = run.network as Record<string, unknown>;
  const scenarios = (run.scenarios as Record<string, unknown>[]).map((entry) => {
    const report = entry.report as Record<string, unknown>;
    const flatOps = (report.steps as Record<string, unknown>[]).flatMap(
      (step) => step.operations as Record<string, unknown>[],
    );
    const {
      rule: _rule,
      startedAt: _startedAt,
      durationMs: _durationMs,
      sessions: _sessions,
      pulledEvidence: _pulledEvidence,
      llm: _scenarioLlm,
      // Replaced below by the flat-view reader rule's list, not passed through.
      steps: _steps,
      ...preEpicScenario
    } = report;
    return {
      ...entry,
      report: {
        ...preEpicScenario,
        version: 1,
        steps: flatOps.map(({ checks: _checks, body: _body, envelope, ...op }) => {
          if (envelope === undefined) return op;
          const {
            llm: _opLlm,
            subActions: _subActions,
            verbTitle: _verbTitle,
            ...pre
          } = envelope as Record<string, unknown>;
          return { ...op, envelope: pre };
        }),
      },
    };
  });
  return { ...run, version: 1, network, scenarios };
}

describe("dry-run report parity against the v1 golden", () => {
  it("v1ProjectionOfTheCurrentReportEqualsThePreEpicGoldenFieldForField", async () => {
    const { report: current, touched } = await captureGoldenDryRunReport();
    expect(touched).toEqual(["$.runId"]);

    parseRunReport(current);

    const golden = loadGoldenReport();
    expect(changedPaths(golden, projectToV1(current as Record<string, unknown>))).toEqual([]);
  });

  it("theDocumentedAdditionsCarryTheExpectedValues", async () => {
    const { report } = await captureGoldenDryRunReport();
    const current = parseRunReport(report);
    const golden = loadGoldenReport();

    expect(current.browser).toEqual({ mode: "simulated" });
    expect(current.network).toEqual({
      ...(golden.network as Record<string, unknown>),
      unrestricted: false,
    });

    expect(current.llmTotals).toEqual(ZERO_LLM_ROLLUP);

    // A programmatic capture names no project, so both corpus facts are stated
    // null rather than absent.
    expect(current.engine).toEqual({
      name: "@sageox/attest",
      version: ATTEST_VERSION,
      corpusHash: null,
      corpusRoot: null,
    });

    // A healthy dry run has no run-level fault and pulls no evidence (no runsRoot
    // in the golden capture); both are stated empty, never absent.
    expect(current.diagnostics).toEqual([]);
    expect(current.scenarios[0]?.report.pulledEvidence).toEqual([]);

    const scenario = current.scenarios[0]?.report;
    expect(scenario?.version).toBe(2);
    expect(scenario?.rule).toBeNull();
    expect(scenario?.llm).toEqual(ZERO_LLM_ROLLUP);
    expect(scenario?.startedAt).toBe(new Date(GOLDEN_NOW_MS).toISOString());
    expect(scenario?.durationMs).toBe(0);
    expect(
      scenario?.sessions.map((s) => ({ persona: s.persona, baseRelease: s.baseRelease })),
    ).toEqual([{ persona: "guest", baseRelease: null }]);
    expect(scenario?.sessions[0]?.sessionId).toMatch(/^sid_/);

    expect(
      scenario?.steps.map((s) => ({
        phase: s.phase,
        persona: s.persona,
        source: s.source,
        status: s.status,
        operations: s.operations.length,
      })),
    ).toEqual([
      {
        phase: "when",
        persona: "guest",
        source: { l2File: "business-actions/src.md", kind: "action" },
        status: "passed",
        operations: 1,
      },
      {
        phase: "when",
        persona: "guest",
        source: { l2File: "business-actions/src.md", kind: "action" },
        status: "passed",
        operations: 1,
      },
    ]);

    // The no-assertion step records the implicit completion gate (expr null).
    expect(scenario?.steps[0]?.operations[0]?.checks).toEqual([
      { check: "verb completed", expr: null, outcome: "passed", actual: null },
    ]);
    expect(scenario?.steps[1]?.operations[0]?.checks).toEqual([
      {
        check: "cart still holds the added item",
        expr: '.data.observedCount == "1"',
        outcome: "passed",
        actual: null,
      },
    ]);
  });

  it("dryRunSessionSpecRecordedZeroNetworkGrantsAndNoBrowserRequest", async () => {
    const { provider } = await captureGoldenDryRunReport();
    expect(provider.provisionedSpecs).toHaveLength(1);
    const spec = provider.provisionedSpecs[0];
    expect(spec?.allowHosts).toEqual([]);
    expect(spec?.allowAllHosts).toBeUndefined();
    expect(spec?.browser).toBeUndefined();
  });
});
