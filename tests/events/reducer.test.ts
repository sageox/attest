import { describe, expect, it } from "vitest";

import type {
  LlmRollup,
  Operation,
  RunEvent,
  RunEventBody,
  ScenarioOutcome,
  StepStatus,
} from "../../src/contracts/index.js";
import { ZERO_LLM_ROLLUP, parseRunEvent, parseRuntimeEnvelope } from "../../src/contracts/index.js";
import {
  FoldError,
  RunEventEmitter,
  applyRunEvent,
  buildRunReport,
  buildScenarioReport,
  foldRunEvents,
  initialRunFold,
  scenarioLlmRollup,
  sumLlmRollups,
  sumLlmUsage,
} from "../../src/events/index.js";
import type { LlmUsage } from "../../src/index.js";
import type { RunFinalizeStatus } from "../../src/runtime/index.js";

const T0 = Date.UTC(2026, 7, 24, 12, 0, 0);

// Advances 100ms per emit so derived durations have predictable nonzero values.
function tickingEmitter(stepMs = 100): RunEventEmitter {
  let now = T0 - stepMs;
  return new RunEventEmitter({
    clock: {
      now: () => {
        now += stepMs;
        return now;
      },
    },
  });
}

const NETWORK = { allowHosts: [], enforced: true, unrestricted: false };

const ENGINE = {
  name: "@sageox/attest",
  version: "0.1.0",
  corpusHash: `sha256:${"a".repeat(64)}`,
  corpusRoot: "acceptance",
};

function passedOperation(verb: string): Operation {
  return {
    call: { surface: "web", module: "cart", verb },
    status: "passed",
    durationMs: 5,
    diagnostics: [],
    evidence: [],
    checks: [{ check: "verb completed", expr: null, outcome: "passed", actual: null }],
  };
}

function failedOperation(verb: string): Operation {
  return {
    call: { surface: "web", module: "cart", verb },
    status: "failed",
    durationMs: 5,
    diagnostics: [],
    evidence: [],
    checks: [
      { check: "the cart shows one item", expr: "count == 1", outcome: "failed", actual: 0 },
    ],
  };
}

// A single-step run whose only operation failed, with the three terminal
// claims parameterized.
function runOverAFailedOperation(claims: {
  step: StepStatus;
  scenario: ScenarioOutcome;
  run: RunFinalizeStatus;
}): readonly RunEvent[] {
  const emitter = tickingEmitter();
  const sid = "features-shop-cart-guest-keeps-a-cart-i0";
  const bodies: RunEventBody[] = [
    {
      kind: "run-started",
      runId: "run_events_unit",
      features: ["features/shop/cart.feature"],
      network: NETWORK,
      engine: ENGINE,
    },
    {
      kind: "scenario-started",
      scenarioInstanceId: sid,
      feature: "features/shop/cart.feature",
      scenario: "Guest keeps a cart",
      rule: null,
      personas: ["guest"],
    },
    {
      kind: "step-started",
      scenarioInstanceId: sid,
      stepText: "the guest adds an item",
      phase: "when",
      persona: "guest",
      source: { l2File: "business-actions/add-item.md", kind: "action" },
    },
    { kind: "operation-finished", scenarioInstanceId: sid, operation: failedOperation("add") },
    { kind: "step-finished", scenarioInstanceId: sid, status: claims.step, durationMs: 7 },
    {
      kind: "scenario-finished",
      scenarioInstanceId: sid,
      outcome: claims.scenario,
      sessionStatus: "failed",
      diagnostics: [],
    },
    { kind: "run-finished", finalizeStatus: claims.run, durationMs: 800 },
  ];
  for (const body of bodies) emitter.emit(body);
  return emitter.events;
}

function completeRunEvents(): readonly RunEvent[] {
  const emitter = tickingEmitter();
  const sid = "features-shop-cart-guest-keeps-a-cart-i0";
  const bodies: RunEventBody[] = [
    {
      kind: "run-started",
      runId: "run_events_unit",
      features: ["features/shop/cart.feature"],
      network: NETWORK,
      engine: ENGINE,
    },
    {
      kind: "scenario-started",
      scenarioInstanceId: sid,
      feature: "features/shop/cart.feature",
      scenario: "Guest keeps a cart",
      rule: "Carts persist",
      personas: ["guest"],
    },
    {
      kind: "session-ready",
      scenarioInstanceId: sid,
      persona: "guest",
      sessionId: "sid_1",
      baseRelease: "bf19b33dffcf67c8",
    },
    {
      kind: "step-started",
      scenarioInstanceId: sid,
      stepText: "the guest adds an item",
      phase: "when",
      persona: "guest",
      source: { l2File: "business-actions/add-item.md", kind: "action" },
    },
    { kind: "operation-finished", scenarioInstanceId: sid, operation: passedOperation("add") },
    { kind: "step-finished", scenarioInstanceId: sid, status: "passed", durationMs: 7 },
    {
      kind: "evidence-pulled",
      scenarioInstanceId: sid,
      refs: [{ persona: "guest", path: "web/001-add.png" }],
    },
    {
      kind: "scenario-finished",
      scenarioInstanceId: sid,
      outcome: "passed",
      sessionStatus: "completed",
      diagnostics: [],
    },
    {
      kind: "run-finished",
      finalizeStatus: "passed",
      durationMs: 800,
      browser: { mode: "simulated" },
    },
  ];
  for (const body of bodies) emitter.emit(body);
  return emitter.events;
}

// Renumbers a hand-cut sequence so it is gapless: the fold refuses a gap
// outright, so a case testing a structural violation must carry only that.
function resequence(events: readonly RunEvent[]): RunEvent[] {
  return events.map((event, i) => ({ ...event, seq: i + 1 }) as RunEvent);
}

describe("reducer determinism (ADR-007: one shared fold)", () => {
  it("sameEventsInSameFoldOut: two independent folds of one sequence are deeply equal", () => {
    const events = completeRunEvents();
    expect(foldRunEvents(events)).toEqual(foldRunEvents(events));
  });

  it("foldSurvivesTheWire: JSON-roundtripped (journal/SSE) events fold to the identical state", () => {
    const events = completeRunEvents();
    const rehydrated = (JSON.parse(JSON.stringify(events)) as unknown[]).map(parseRunEvent);
    expect(foldRunEvents(rehydrated)).toEqual(foldRunEvents(events));
  });

  it("incrementalApplyEqualsFromScratchFold: the accumulator API converges with foldRunEvents", () => {
    const events = completeRunEvents();
    const acc = initialRunFold();
    for (const event of events) applyRunEvent(acc, event);
    expect(acc).toEqual(foldRunEvents(events));
  });

  it("timeRidesOnEvents: derived timestamps and durations come from event fields, not a clock", () => {
    // The emitter's clock ticks 100ms per event; these exact values reproduce
    // only if the fold derives times from event fields.
    const fold = foldRunEvents(completeRunEvents());
    const report = buildRunReport(fold);
    expect(report.createdAt).toBe(new Date(T0).toISOString());
    const scenario = report.scenarios[0]?.report;
    // scenario-started is tick 2, scenario-finished tick 8: 600ms.
    expect(scenario?.startedAt).toBe(new Date(T0 + 100).toISOString());
    expect(scenario?.durationMs).toBe(600);
    // step-started is tick 4.
    expect(scenario?.steps[0]?.startedAt).toBe(new Date(T0 + 300).toISOString());
    expect(scenario?.steps[0]?.durationMs).toBe(7);
    expect(report.durationMs).toBe(800);
  });
});

describe("terminal-fold materialization (R4)", () => {
  function preV4Events(): RunEvent[] {
    return completeRunEvents().map((event) => {
      if (event.kind !== "run-started") return event;
      const { engine: _engine, ...withoutEngine } = event;
      return withoutEngine as RunEvent;
    });
  }

  it("aPreV4JournalStillFoldsForTheLiveView", () => {
    const fold = foldRunEvents(preV4Events());
    expect(fold.started?.runId).toBe("run_events_unit");
    expect(fold.started).not.toHaveProperty("engine");
    expect(fold.finished?.finalizeStatus).toBe("passed");
    expect(fold.scenarios).toHaveLength(1);
  });

  it("refusesToMaterializeAPreV4JournalWithoutAnEngineBlock", () => {
    const fold = foldRunEvents(preV4Events());
    expect(() => buildRunReport(fold)).toThrow(FoldError);
    expect(() => buildRunReport(fold)).toThrow(/no engine block/);
  });

  it("buildsAStrictV4ReportFromTheTerminalFold", () => {
    const report = buildRunReport(foldRunEvents(completeRunEvents()));
    expect(report.version).toBe(4);
    expect(report.runId).toBe("run_events_unit");
    expect(report.engine).toEqual(ENGINE);
    expect(report.network).toEqual(NETWORK);
    expect(report.browser).toEqual({ mode: "simulated" });
    expect(report.llmTotals).toEqual(ZERO_LLM_ROLLUP);
    const scenario = report.scenarios[0]?.report;
    expect(scenario?.version).toBe(2);
    expect(scenario?.rule).toBe("Carts persist");
    expect(scenario?.sessions).toEqual([
      { persona: "guest", sessionId: "sid_1", baseRelease: "bf19b33dffcf67c8" },
    ]);
    expect(scenario?.steps[0]?.operations).toHaveLength(1);
    expect(scenario?.llm).toEqual(ZERO_LLM_ROLLUP);
    expect(scenario?.pulledEvidence).toEqual([{ persona: "guest", path: "web/001-add.png" }]);
    expect(report.diagnostics).toEqual([]);
  });

  it("refusesToMaterializeANonTerminalFold: no run-finished means journal-only (finality = report presence)", () => {
    const events = completeRunEvents();
    const partial = foldRunEvents(events.slice(0, events.length - 1));
    expect(partial.finished).toBeUndefined();
    expect(() => buildRunReport(partial)).toThrow(FoldError);
    expect(() => buildRunReport(partial)).toThrow(/no run-finished/);
  });

  it("partialFoldIsTheLiveView: a prefix fold carries the in-progress scenario state", () => {
    const events = completeRunEvents();
    // Cut after operation-finished (event 5): step open, scenario unfinished.
    const fold = foldRunEvents(events.slice(0, 5));
    const scenario = fold.scenarios[0];
    expect(scenario?.finished).toBeUndefined();
    expect(scenario?.steps[0]?.closed).toBeUndefined();
    expect(scenario?.steps[0]?.operations).toHaveLength(1);
    expect(fold.lastSeq).toBe(5);
  });
});

describe("evidence-pulled folds into the scenario that pulled the bytes", () => {
  it("pulledRefsCarryTheRefsOfTheirOwnScenario", () => {
    const fold = foldRunEvents(completeRunEvents());
    expect(fold.scenarios[0]?.pulledRefs).toEqual([{ persona: "guest", path: "web/001-add.png" }]);
  });

  it("refsAccumulateInOrderAndNeverLeakBetweenScenarioInstances", () => {
    const emitter = tickingEmitter();
    const gang = "features-social-invite-i0";
    const other = "features-shop-checkout-i0";
    const bodies: RunEventBody[] = [
      {
        kind: "run-started",
        runId: "run_evidence_unit",
        features: [],
        network: NETWORK,
        engine: ENGINE,
      },
      {
        kind: "scenario-started",
        scenarioInstanceId: gang,
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        rule: null,
        personas: ["alice", "bob"],
      },
      {
        kind: "evidence-pulled",
        scenarioInstanceId: gang,
        refs: [{ persona: "alice", path: "web/001-goto.png" }],
      },
      {
        kind: "evidence-pulled",
        scenarioInstanceId: gang,
        refs: [
          { persona: "bob", path: "web/001-goto.png" },
          { persona: "bob", path: "subproc/000-cmd.log" },
        ],
      },
      {
        kind: "scenario-finished",
        scenarioInstanceId: gang,
        outcome: "passed",
        sessionStatus: "completed",
        diagnostics: [],
      },
      {
        kind: "scenario-started",
        scenarioInstanceId: other,
        feature: "features/shop/checkout.feature",
        scenario: "Broken checkout",
        rule: null,
        personas: ["guest"],
      },
      {
        kind: "scenario-finished",
        scenarioInstanceId: other,
        outcome: "skipped",
        sessionStatus: "completed",
        diagnostics: [],
      },
    ];
    for (const body of bodies) emitter.emit(body);
    const fold = foldRunEvents(emitter.events);

    expect(fold.scenarios[0]?.pulledRefs).toEqual([
      { persona: "alice", path: "web/001-goto.png" },
      { persona: "bob", path: "web/001-goto.png" },
      { persona: "bob", path: "subproc/000-cmd.log" },
    ]);
    expect(fold.scenarios[1]?.pulledRefs).toEqual([]);
  });

  it("evidencePulledAfterItsScenarioFinishedIsRefused", () => {
    const events = completeRunEvents();
    const pulled = events.find((e) => e.kind === "evidence-pulled");
    expect(pulled).toBeDefined();
    // Move the pull after scenario-finished.
    const reordered = resequence([
      ...events.slice(0, 6),
      events[7] as RunEvent,
      pulled as RunEvent,
      events[8] as RunEvent,
    ]);
    expect(() => foldRunEvents(reordered)).toThrow(FoldError);
    expect(() => foldRunEvents(reordered)).toThrow(/evidence-pulled.*after its scenario-finished/);
  });
});

describe("fold→report completeness (AC 11b): the report can state everything the terminal fold shows", () => {
  it("everyFoldFieldIsCarriedIntoTheReportOrNamedFoldOnlyWithItsReason", () => {
    // The parity test compares fold and report through buildRunReport on both
    // sides, so a fold field the materializer discards is invisible to it. This
    // key inventory fails when a fold field is added, until the mapping below
    // carries it or it joins the fold-only list at the bottom.
    const scenarioDiagnostic = {
      severity: "error" as const,
      code: "attest.runner.evidence-pull-failed",
      message: "1 recorded evidence ref never landed",
    };
    const runDiagnostic = {
      severity: "warning" as const,
      code: "attest.runner.journal-write-failed",
      message: "event journal append failed at seq 9 (run-finished): ENOSPC",
    };
    // Every optional or emptiable field is non-empty, so no mapping below is
    // asserted on a vacuous [] === [].
    const events = completeRunEvents().map((event) =>
      event.kind === "scenario-finished"
        ? ({ ...event, outcome: "failed", diagnostics: [scenarioDiagnostic] } as RunEvent)
        : event.kind === "run-finished"
          ? ({ ...event, finalizeStatus: "failed", diagnostics: [runDiagnostic] } as RunEvent)
          : event,
    );
    const fold = foldRunEvents(events);
    const scenario = fold.scenarios[0];
    if (
      scenario?.finished === undefined ||
      fold.started === undefined ||
      fold.finished === undefined
    ) {
      throw new Error("fixture fold is not terminal");
    }

    expect(Object.keys(fold).sort()).toEqual(["finished", "lastSeq", "scenarios", "started"]);
    expect(Object.keys(fold.started).sort()).toEqual([
      "engine",
      "features",
      "network",
      "runId",
      "ts",
    ]);
    expect(Object.keys(fold.finished).sort()).toEqual([
      "browser",
      "diagnostics",
      "durationMs",
      "finalizeStatus",
      "ts",
    ]);
    expect(Object.keys(scenario).sort()).toEqual([
      "feature",
      "finished",
      "personas",
      "pulledRefs",
      "rule",
      "scenario",
      "scenarioInstanceId",
      "sessions",
      "startedAt",
      "steps",
    ]);
    expect(Object.keys(scenario.finished).sort()).toEqual([
      "diagnostics",
      "outcome",
      "sessionStatus",
      "ts",
    ]);
    // Non-empty first: the per-step inventory runs only over existing steps, so
    // an empty `steps` would pass vacuously.
    expect(scenario.steps.length).toBeGreaterThan(0);
    for (const step of scenario.steps) {
      expect(Object.keys(step).sort()).toEqual([
        "closed",
        "operations",
        "persona",
        "phase",
        "source",
        "startedAt",
        "stepText",
      ]);
    }

    const report = buildRunReport(fold);

    expect(report.runId).toBe(fold.started.runId);
    expect(report.engine).toEqual(fold.started.engine);
    expect(report.createdAt).toBe(fold.started.ts);
    expect(report.network).toEqual(fold.started.network);
    expect(report.finalizeStatus).toBe(fold.finished.finalizeStatus);
    expect(report.durationMs).toBe(fold.finished.durationMs);
    expect(report.browser).toEqual(fold.finished.browser);
    expect(report.diagnostics).toEqual(fold.finished.diagnostics);

    const wrapped = report.scenarios[0];
    expect(wrapped?.scenarioInstanceId).toBe(scenario.scenarioInstanceId);
    expect(wrapped?.feature).toBe(scenario.feature);
    const sr = wrapped?.report;
    expect(sr?.scenario).toBe(scenario.scenario);
    expect(sr?.rule).toBe(scenario.rule);
    expect(sr?.startedAt).toBe(scenario.startedAt);
    expect(sr?.sessions).toEqual(scenario.sessions);
    expect(sr?.pulledEvidence).toEqual(scenario.pulledRefs);
    expect(sr?.pulledEvidence.length).toBeGreaterThan(0);
    expect(sr?.outcome).toBe(scenario.finished.outcome);
    expect(sr?.sessionStatus).toBe(scenario.finished.sessionStatus);
    expect(sr?.diagnostics).toEqual(scenario.finished.diagnostics);
    expect(sr?.steps).toEqual(
      scenario.steps.map((step) => ({
        stepText: step.stepText,
        phase: step.phase,
        persona: step.persona,
        source: step.source,
        status: step.closed?.status,
        startedAt: step.startedAt,
        durationMs: step.closed?.durationMs,
        operations: step.operations,
      })),
    );

    // The rollups are derived from the operations by the same helpers the live
    // view calls, not carried from a fold field.
    expect(sr?.llm).toEqual(scenarioLlmRollup(scenario));
    expect(report.llmTotals).toEqual(sumLlmRollups(report.scenarios.map((s) => s.report.llm)));

    // Fold-only fields, each with the reason it does not ride the report:
    //  - fold.lastSeq: a STREAM position (the SSE resume cursor), not a run
    //    fact — the report is deliberately consumable without event seqs.
    //  - fold.started.features: the plan roster for the live view's skeleton;
    //    terminal, it is derivable as the set of scenarios[].feature.
    //  - scenario.personas: the gang roster shown before any session-ready;
    //    terminal, every acting persona is stated per session and per step.
    //  - scenario.finished.ts / step.closed shape / scenario.startedAt+ts:
    //    materialized as durationMs/status — time differences, not lost facts.
  });
});

describe("malformed sequences are refused loudly, never folded silently", () => {
  it("nonMonotonicSeqIsRefused", () => {
    const events = completeRunEvents();
    const replayedFirst = [...events.slice(0, 2), events[0] as RunEvent];
    expect(() => foldRunEvents(replayedFirst)).toThrow(FoldError);
    expect(() => foldRunEvents(replayedFirst)).toThrow(/not monotonic/);
  });

  it("gappedSeqIsRefused: a LOST event never folds into a silently wrong view", () => {
    // A dropped SSE frame leaves survivors that are individually well-formed;
    // only the seq contract can notice.
    const events = completeRunEvents();
    const opDropped = [...events.slice(0, 4), ...events.slice(5)];
    expect(() => foldRunEvents(opDropped)).toThrow(FoldError);
    expect(() => foldRunEvents(opDropped)).toThrow(/seq 6 \(step-finished\) is not gapless/);
    expect(() => foldRunEvents(opDropped)).toThrow(/expected seq 5/);
    // With the gap closed the same survivors fold clean, so the refusal above
    // is the missing seq.
    const folded = foldRunEvents(resequence(opDropped));
    expect(folded.scenarios[0]?.steps[0]?.operations).toEqual([]);
  });

  it("eventsBeforeRunStartedOrForUnknownScenariosAreRefused", () => {
    const events = completeRunEvents();
    expect(() => foldRunEvents(resequence(events.slice(1)))).toThrow(/before run-started/);
    const unknownScenario = resequence([events[0] as RunEvent, events[4] as RunEvent]);
    expect(() => foldRunEvents(unknownScenario)).toThrow(/unknown scenario instance/);
  });

  it("passingClaimOverAFailedNestedFactIsRefusedAtEveryLevel: no green report retains a failure", () => {
    const stepLie = runOverAFailedOperation({
      step: "passed",
      scenario: "passed",
      run: "passed",
    });
    expect(() => foldRunEvents(stepLie)).toThrow(FoldError);
    expect(() => foldRunEvents(stepLie)).toThrow(
      /step-finished claims "passed".*operation web\.cart\.add failed/,
    );

    const scenarioLie = runOverAFailedOperation({
      step: "failed",
      scenario: "passed",
      run: "passed",
    });
    expect(() => foldRunEvents(scenarioLie)).toThrow(
      /scenario-finished claims "passed".*step "the guest adds an item" failed/,
    );

    const runLie = runOverAFailedOperation({ step: "failed", scenario: "failed", run: "passed" });
    expect(() => foldRunEvents(runLie)).toThrow(
      /run-finished claims "passed".*features-shop-cart-guest-keeps-a-cart-i0" failed/,
    );

    // `skipped` over a failed operation denies the failure as much as `passed`.
    const skippedOverFailure = runOverAFailedOperation({
      step: "skipped",
      scenario: "failed",
      run: "failed",
    });
    expect(() => foldRunEvents(skippedOverFailure)).toThrow(FoldError);
    expect(() => foldRunEvents(skippedOverFailure)).toThrow(
      /step-finished claims "skipped".*operation web\.cart\.add failed/,
    );

    for (const outcome of ["skipped", "unknown"] as const) {
      const laundered = runOverAFailedOperation({
        step: "failed",
        scenario: outcome,
        run: "failed",
      });
      expect(() => foldRunEvents(laundered)).toThrow(FoldError);
      expect(() => foldRunEvents(laundered)).toThrow(
        new RegExp(`scenario-finished claims "${outcome}".*step "the guest adds an item" failed`),
      );
    }
  });

  it("theRunnersOwnSkippedShapesStillFold: the tightened refusal names failure, not silence", () => {
    // The runner emits `skipped` steps over skipped operations on every
    // gang-bootstrap failure and closes that scenario `unknown`, so only a
    // failed nested fact is a contradiction.
    const emitter = tickingEmitter();
    const sid = "features-shop-cart-guest-keeps-a-cart-i0";
    const bodies: RunEventBody[] = [
      {
        kind: "run-started",
        runId: "run_events_unit",
        features: ["features/shop/cart.feature"],
        network: NETWORK,
        engine: ENGINE,
      },
      {
        kind: "scenario-started",
        scenarioInstanceId: sid,
        feature: "features/shop/cart.feature",
        scenario: "Guest keeps a cart",
        rule: null,
        personas: ["guest"],
      },
      {
        kind: "step-started",
        scenarioInstanceId: sid,
        stepText: "the guest adds an item",
        phase: "when",
        persona: "guest",
        source: { l2File: "business-actions/add-item.md", kind: "action" },
      },
      {
        kind: "operation-finished",
        scenarioInstanceId: sid,
        operation: {
          call: { surface: "web", module: "cart", verb: "add" },
          status: "skipped",
          durationMs: 0,
          diagnostics: [],
          evidence: [],
          checks: [],
        },
      },
      { kind: "step-finished", scenarioInstanceId: sid, status: "skipped", durationMs: 0 },
      {
        kind: "scenario-finished",
        scenarioInstanceId: sid,
        outcome: "unknown",
        sessionStatus: "failed",
        diagnostics: [],
      },
      { kind: "run-finished", finalizeStatus: "failed", durationMs: 12 },
    ];
    for (const body of bodies) emitter.emit(body);
    const report = buildRunReport(foldRunEvents([...emitter.events]));
    expect(report.scenarios[0]?.report.outcome).toBe("unknown");
    expect(report.scenarios[0]?.report.steps[0]?.status).toBe("skipped");
  });

  it("refusalIsOneDirectional: a FAILING claim over passing facts folds, per ADR-003", () => {
    // Verdicts are caller-asserted, never derived, so the fold must not correct
    // a scenario that failed while every operation passed.
    const honestFailure = runOverAFailedOperation({
      step: "failed",
      scenario: "failed",
      run: "mixed",
    });
    const report = buildRunReport(foldRunEvents(honestFailure));
    expect(report.finalizeStatus).toBe("mixed");
    expect(report.scenarios[0]?.report.outcome).toBe("failed");
    expect(report.scenarios[0]?.report.steps[0]?.operations[0]?.status).toBe("failed");

    const events = completeRunEvents();
    const infraFailure = events.map((event) =>
      event.kind === "scenario-finished"
        ? ({ ...event, outcome: "failed" } as RunEvent)
        : event.kind === "run-finished"
          ? ({ ...event, finalizeStatus: "failed" } as RunEvent)
          : event,
    );
    expect(buildRunReport(foldRunEvents(infraFailure)).scenarios[0]?.report.outcome).toBe("failed");
  });

  it("theMaterializerRefusesAContradictoryFoldToo: a hand-built fold cannot mint a green lie", () => {
    // `buildRunReport` is a public entry point, so a hand-built fold reaches the
    // materializer without the event-time refusal.
    const honest = foldRunEvents(
      runOverAFailedOperation({ step: "failed", scenario: "failed", run: "mixed" }),
    );
    const scenario = honest.scenarios[0];
    if (scenario?.finished === undefined || honest.finished === undefined) {
      throw new Error("fixture fold is not terminal");
    }
    scenario.finished.outcome = "passed";
    expect(() => buildScenarioReport(scenario)).toThrow(FoldError);
    expect(() => buildScenarioReport(scenario)).toThrow(
      /is "passed", but its step "the guest adds an item" failed/,
    );
    expect(() => buildRunReport(honest)).toThrow(/is "passed", but its step/);

    for (const outcome of ["skipped", "unknown"] as const) {
      scenario.finished.outcome = outcome;
      expect(() => buildScenarioReport(scenario)).toThrow(
        new RegExp(`is "${outcome}", but its step "the guest adds an item" failed`),
      );
    }
    scenario.finished.outcome = "passed";

    scenario.finished.outcome = "failed";
    honest.finished.finalizeStatus = "passed";
    expect(() => buildRunReport(honest)).toThrow(
      /run report is "passed", but scenario instance "features-shop-cart-guest-keeps-a-cart-i0" failed/,
    );

    honest.finished.finalizeStatus = "mixed";
    expect(buildRunReport(honest).finalizeStatus).toBe("mixed");
  });

  it("operationWithoutAnOpenStepAndRunFinishedWithAnOpenScenarioAreRefused", () => {
    const events = completeRunEvents();
    // Drop the step-started (event 4): its operation-finished has no open step.
    const noOpen = resequence([...events.slice(0, 3), events[4] as RunEvent]);
    expect(() => foldRunEvents(noOpen)).toThrow(/no open step/);
    // Drop scenario-finished: run-finished arrives over an open scenario.
    const openScenario = resequence([...events.slice(0, 7), events[8] as RunEvent]);
    expect(() => foldRunEvents(openScenario)).toThrow(/still open/);
  });
});

const USAGE_MODEL = "anthropic/claude-sonnet-5";

function usage(over: Partial<LlmUsage> = {}): LlmUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    inferenceTimeMs: 0,
    model: USAGE_MODEL,
    ...over,
  };
}

function spendingOperation(verb: string, llm: LlmUsage[]): Operation {
  return {
    ...passedOperation(verb),
    envelope: parseRuntimeEnvelope({
      version: 1,
      status: "completed",
      data: { ok: true },
      diagnostics: [],
      evidence: [],
      llm,
      timing: { startedAt: new Date(T0).toISOString(), durationMs: 5 },
    }),
  };
}

function usageRunEvents(
  scenarios: { personas: string[]; spend: (persona: string) => LlmUsage[] }[],
): readonly RunEvent[] {
  const emitter = tickingEmitter();
  emitter.emit({
    kind: "run-started",
    runId: "run_usage_unit",
    features: ["features/shop/cart.feature"],
    network: NETWORK,
    engine: ENGINE,
  });
  scenarios.forEach((scenario, i) => {
    const sid = `features-shop-cart-i${i}`;
    emitter.emit({
      kind: "scenario-started",
      scenarioInstanceId: sid,
      feature: "features/shop/cart.feature",
      scenario: `Scenario ${i}`,
      rule: null,
      personas: scenario.personas,
    });
    for (const persona of scenario.personas) {
      emitter.emit({
        kind: "session-ready",
        scenarioInstanceId: sid,
        persona,
        sessionId: `sid_${persona}_${i}`,
        baseRelease: null,
      });
    }
    for (const persona of scenario.personas) {
      emitter.emit({
        kind: "step-started",
        scenarioInstanceId: sid,
        stepText: `${persona} acts`,
        phase: "when",
        persona,
        source: { l2File: "business-actions/act.md", kind: "action" },
      });
      emitter.emit({
        kind: "operation-finished",
        scenarioInstanceId: sid,
        operation: spendingOperation("act", scenario.spend(persona)),
      });
      emitter.emit({
        kind: "step-finished",
        scenarioInstanceId: sid,
        status: "passed",
        durationMs: 3,
      });
    }
    emitter.emit({
      kind: "scenario-finished",
      scenarioInstanceId: sid,
      outcome: "passed",
      sessionStatus: "completed",
      diagnostics: [],
    });
  });
  emitter.emit({ kind: "run-finished", finalizeStatus: "passed", durationMs: 500 });
  return emitter.events;
}

describe("LLM usage rollups are folded from the event stream", () => {
  it("sumsAScenariosPerCallRecordsIntoItsRollup", () => {
    const events = usageRunEvents([
      {
        personas: ["guest"],
        spend: () => [
          usage({
            promptTokens: 100,
            completionTokens: 20,
            cachedInputTokens: 40,
            inferenceTimeMs: 900,
          }),
          usage({ promptTokens: 250, reasoningTokens: 7, inferenceTimeMs: 1_100 }),
        ],
      },
    ]);
    const report = buildRunReport(foldRunEvents(events));
    expect(report.scenarios[0]?.report.llm).toEqual({
      promptTokens: 350,
      completionTokens: 20,
      reasoningTokens: 7,
      cachedInputTokens: 40,
      inferenceTimeMs: 2_000,
      // Priced (src/events/pricing.ts; sonnet-5 $2/M in, $0.20/M cache read,
      // $10/M out, sibling cached semantics): (100·2 + 40·0.2 + 20·10) +
      // (250·2 + 7·10) = 978 per-million-units → $0.000978.
      costUsd: 0.000978,
      verbCallCount: 2,
      meteredCallCount: 2,
      llmCallCount: 2,
    });
    expect(report.llmTotals).toEqual(report.scenarios[0]?.report.llm);
  });

  it("countsACacheHitAsAVerbCallButNotAnLlmCall", () => {
    const events = usageRunEvents([
      {
        personas: ["guest"],
        spend: () => [usage({ promptTokens: 90 }), usage(), usage()],
      },
    ]);
    const rollup = buildRunReport(foldRunEvents(events)).llmTotals;
    expect(rollup.verbCallCount).toBe(3);
    expect(rollup.meteredCallCount).toBe(3);
    expect(rollup.llmCallCount).toBe(1);
    expect((rollup.meteredCallCount - rollup.llmCallCount) / rollup.meteredCallCount).toBeCloseTo(
      2 / 3,
    );
  });

  it("doesNotCountWallClockTimeAsReachingTheModel: a cache hit that burned 40ms is still zero LLM calls", () => {
    // A Stagehand plan-cache hit has no tokens but nonzero inferenceTimeMs.
    // llmCallCount counts token-bearing calls only; counting on time would put
    // every cache hit in it.
    const events = usageRunEvents([
      {
        personas: ["guest"],
        spend: () => [usage({ inferenceTimeMs: 40 }), usage({ promptTokens: 90 })],
      },
    ]);
    const rollup = buildRunReport(foldRunEvents(events)).llmTotals;
    expect(rollup.verbCallCount).toBe(2);
    expect(rollup.llmCallCount).toBe(1);
    expect(rollup.inferenceTimeMs).toBe(40);
  });

  it("countsACallThatSpentOnlyCachedInputAsAnLlmCall", () => {
    // A fully cached prompt still went to the provider and still bills.
    const events = usageRunEvents([
      {
        personas: ["guest"],
        spend: () => [usage({ cachedInputTokens: 300, inferenceTimeMs: 40 })],
      },
    ]);
    const rollup = buildRunReport(foldRunEvents(events)).llmTotals;
    expect(rollup.llmCallCount).toBe(1);
    expect(rollup.cachedInputTokens).toBe(300);
  });

  it("sumsAcrossScenariosWithoutDoubleCountingAGangsMembers", () => {
    const events = usageRunEvents([
      {
        personas: ["alice", "bob"],
        spend: (persona) => [usage({ promptTokens: persona === "alice" ? 10 : 5 })],
      },
      { personas: ["guest"], spend: () => [usage({ promptTokens: 100 })] },
    ]);
    const report = buildRunReport(foldRunEvents(events));
    expect(report.scenarios).toHaveLength(2);
    expect(report.scenarios[0]?.report.llm.promptTokens).toBe(15);
    expect(report.scenarios[0]?.report.llm.verbCallCount).toBe(2);
    expect(report.scenarios[1]?.report.llm.promptTokens).toBe(100);
    expect(report.llmTotals.promptTokens).toBe(115);
    expect(report.llmTotals.verbCallCount).toBe(3);
  });

  it("billsAnOperationTheINSTANTItSettles: the running cost counts an OPEN step's spend", () => {
    // Folding only the terminal stream cannot catch a live view that counts
    // closed steps only. So fold prefix by prefix and read the rollup as each
    // operation settles, while its step is still open, against literal values.
    const events = usageRunEvents([
      {
        personas: ["alice", "bob"],
        spend: (persona) => [
          usage({ promptTokens: persona === "alice" ? 11 : 7, inferenceTimeMs: 3 }),
        ],
      },
    ]);

    const live = initialRunFold();
    const atSettlement: LlmRollup[] = [];
    const running: number[] = [];
    events.forEach((event, i) => {
      applyRunEvent(live, event);
      const scenario = live.scenarios[0];
      if (scenario === undefined) return;
      // The step must still be open here, otherwise this prefix is a terminal
      // fold in disguise.
      if (events[i]?.kind === "operation-finished") {
        expect(scenario.steps.at(-1)?.closed).toBeUndefined();
        atSettlement.push(scenarioLlmRollup(scenario));
      }
      running.push(scenarioLlmRollup(scenario).promptTokens);
    });

    expect(atSettlement.map((r) => r.promptTokens)).toEqual([11, 18]);
    expect(atSettlement.map((r) => r.verbCallCount)).toEqual([1, 2]);
    expect(atSettlement.map((r) => r.llmCallCount)).toEqual([1, 2]);
    expect(atSettlement.map((r) => r.inferenceTimeMs)).toEqual([3, 6]);
    expect(running).toEqual([...running].sort((a, b) => a - b));

    const once = buildRunReport(foldRunEvents(events));
    const twice = buildRunReport(foldRunEvents(events));
    expect(once.llmTotals).toEqual(twice.llmTotals);
    expect(once.scenarios[0]?.report.llm.promptTokens).toBe(18);
    expect(running.at(-1)).toBe(18);
    expect(
      scenarioLlmRollup(live.scenarios[0] as { steps: { operations: Operation[] }[] }),
    ).toEqual(once.scenarios[0]?.report.llm);
  });

  it("statesZeroForARunThatSpentNothing: zeros, never an absent field", () => {
    const report = buildRunReport(foldRunEvents(completeRunEvents()));
    expect(report.llmTotals).toEqual(ZERO_LLM_ROLLUP);
    expect(report.scenarios[0]?.report.llm).toEqual(ZERO_LLM_ROLLUP);
    expect(Object.keys(report.llmTotals).sort()).toEqual(Object.keys(ZERO_LLM_ROLLUP).sort());
  });

  it("chargesNothingForAnOperationThatNeverInvoked", () => {
    // A skipped operation has no envelope.
    expect(
      scenarioLlmRollup({
        steps: [{ operations: [{ ...passedOperation("add"), status: "skipped" as const }] }],
      }),
    ).toEqual(ZERO_LLM_ROLLUP);
  });

  it("countsAnUnmeteredLlmCapableDispatchOffItsDiagnosticNotOffAMissingRecord", () => {
    // A usage record is written only for a metered call, so the count of
    // LLM-capable calls made derives from the dispatch diagnostic, which rides
    // every envelope. `goto` is navigation and stays uncounted.
    const dispatched = (action: string): Operation => ({
      ...passedOperation("open"),
      envelope: parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        data: { ok: true },
        diagnostics: [
          {
            severity: "info",
            code: "attest.web.dispatch",
            message: `web ${action} → x (timeout 30000ms)`,
            detail: { action, effectiveTimeoutMs: 30_000 },
          },
        ],
        evidence: [],
        llm: [],
        timing: { startedAt: new Date(T0).toISOString(), durationMs: 5 },
      }),
    });
    const rollup = scenarioLlmRollup({
      steps: [{ operations: [dispatched("goto"), dispatched("act"), dispatched("extract")] }],
    });
    expect(rollup.verbCallCount).toBe(2);
    // A call with no usage record was watched by no meter, so it is neither a
    // cache hit nor a miss.
    expect(rollup.meteredCallCount).toBe(0);
    expect(rollup.llmCallCount).toBe(0);
    expect(rollup.promptTokens).toBe(0);
    expect(rollup.inferenceTimeMs).toBe(0);
  });

  it("neverBillsAMeteredCallTwiceWhenItsRecordAndItsDispatchDiagnosticBothArrive", () => {
    // A metered `act` carries both a usage record and a dispatch diagnostic; the
    // count is max(records, capable dispatches) per operation, not their sum.
    const op: Operation = {
      ...passedOperation("checkout"),
      envelope: parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        data: { ok: true },
        diagnostics: [
          {
            severity: "info",
            code: "attest.web.dispatch",
            message: "web act → checkout (timeout 30000ms)",
            detail: { action: "act", effectiveTimeoutMs: 30_000 },
          },
        ],
        evidence: [],
        llm: [usage({ promptTokens: 90, inferenceTimeMs: 800 })],
        timing: { startedAt: new Date(T0).toISOString(), durationMs: 5 },
      }),
    };
    const rollup = scenarioLlmRollup({ steps: [{ operations: [op] }] });
    expect(rollup.verbCallCount).toBe(1);
    expect(rollup.meteredCallCount).toBe(1);
    expect(rollup.llmCallCount).toBe(1);
    expect(rollup.promptTokens).toBe(90);
  });

  it("counts an unmetered judge beside a metered web call without inventing usage", () => {
    const op: Operation = {
      ...passedOperation("checkout"),
      envelope: parseRuntimeEnvelope({
        version: 1,
        status: "failed",
        data: null,
        diagnostics: [
          {
            severity: "info",
            code: "attest.web.dispatch",
            message: "web extract",
            detail: { action: "extract" },
          },
        ],
        llm: [usage({ promptTokens: 90 })],
        subActions: ["web", "judge"].map((executor, index) => ({
          seq: index + 1,
          executor,
          kind: executor === "web" ? "extract" : "compare",
          label: executor,
          status: executor === "web" ? "completed" : "failed",
          durationMs: 5,
          failureMessage: null,
          cacheStatus: null,
          evidence: [],
          llm: { prompt: "Synthetic instruction", actionDescription: null, actions: [] },
        })),
        timing: { startedAt: new Date(T0).toISOString(), durationMs: 10 },
      }),
    };
    const rollup = scenarioLlmRollup({ steps: [{ operations: [op] }] });
    expect(rollup.verbCallCount).toBe(2);
    expect(rollup.meteredCallCount).toBe(1);
    expect(rollup.llmCallCount).toBe(1);
    expect(rollup.promptTokens).toBe(90);
  });
});

describe("sumLlmUsage / sumLlmRollups", () => {
  it("returnsTheZeroRollupForAnEmptyScope", () => {
    expect(sumLlmUsage([])).toEqual(ZERO_LLM_ROLLUP);
    expect(sumLlmRollups([])).toEqual(ZERO_LLM_ROLLUP);
  });

  it("doesNotMutateTheSharedZeroRollup", () => {
    // ZERO_LLM_ROLLUP is a shared module-level constant; a sum that accumulated
    // into it would poison every later report.
    sumLlmUsage([usage({ promptTokens: 42 })]);
    expect(ZERO_LLM_ROLLUP.promptTokens).toBe(0);
  });

  it("addsRollupsFieldForFieldIncludingTheThreeCounts", () => {
    const a = sumLlmUsage([usage({ promptTokens: 10 }), usage()]);
    const b = sumLlmUsage([usage({ completionTokens: 4, inferenceTimeMs: 2.5 })]);
    expect(sumLlmRollups([a, b])).toEqual({
      promptTokens: 10,
      completionTokens: 4,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      inferenceTimeMs: 2.5,
      // 10 prompt tokens at $2/M plus 4 completion tokens at $10/M (sonnet-5).
      // closeTo: this sum is not exactly representable in binary floating point.
      costUsd: expect.closeTo(0.00006, 12),
      verbCallCount: 3,
      meteredCallCount: 3,
      llmCallCount: 2,
    });
  });
});
