/**
 * The shared reducer (ADR-007): folds the runner's event stream into the run
 * view. No `node:*` import may enter this file's transitive graph: the same
 * module is bundled into the dashboard SPA. The fold never consults a clock;
 * all time comes from event fields, so the same events fold to the same state.
 */

import type { DeviceProfileName } from "../contracts/device-profile.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { RunEvent, ScenarioFinishedEvent, ScenarioStartedEvent } from "../contracts/events.js";
import type { ControlInventory, RunDevices } from "../contracts/inventory.js";
import {
  type GherkinStep,
  type LlmRollup,
  type Operation,
  type PulledEvidenceRef,
  RUN_REPORT_VERSION,
  type RunBrowserMode,
  type RunEngine,
  type RunFinalizeStatus,
  type RunNetworkRestriction,
  type RunReport,
  SCENARIO_REPORT_VERSION,
  type ScenarioReport,
  type ScenarioSession,
  type StepStatus,
  ZERO_LLM_ROLLUP,
  parseRunReport,
  parseScenarioReport,
} from "../contracts/report.js";
import type { LlmUsage } from "../contracts/runtime-envelope.js";
import { computeCostUsd } from "./pricing.js";

/** A malformed event sequence: a seq gap or replay, an event for an unknown
 *  scenario, a step closed twice, or a terminal verdict that denies a failure
 *  nested under it. The runner never emits these, so the journal or stream is
 *  corrupt. */
export class FoldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FoldError";
  }
}

export interface GherkinStepFold {
  stepText: string;
  phase: "given" | "when" | "then";
  persona: string;
  source: { l2File: string; kind: "action" | "verification" };
  /** The step-started event's ts. */
  startedAt: string;
  operations: Operation[];
  /** Merged controls of the step's page; set by a step-inventory event. */
  inventory?: ControlInventory;
  device?: DeviceProfileName;
  seat?: string;
  closed?: { status: StepStatus; durationMs: number };
}

export interface ScenarioFold {
  scenarioInstanceId: string;
  feature: string;
  scenario: string;
  rule: string | null;
  personas: readonly string[];
  device?: DeviceProfileName;
  /** The scenario-started event's ts. */
  startedAt: string;
  sessions: ScenarioSession[];
  steps: GherkinStepFold[];
  /** Evidence refs whose bytes have landed in the run directory. */
  pulledRefs: PulledEvidenceRef[];
  finished?: Omit<ScenarioFinishedEvent, "kind" | "seq" | "scenarioInstanceId"> & { ts: string };
}

export interface RunFold {
  started?: {
    runId: string;
    features: readonly string[];
    network: RunNetworkRestriction;
    /** Absent only on a journal written before the event carried it; the live
     *  view tolerates that, {@link buildRunReport} does not. */
    engine?: RunEngine;
    /** run-started ts — the report's `createdAt`. */
    ts: string;
  };
  /** Scenario instances in scenario-started order. */
  scenarios: ScenarioFold[];
  finished?: {
    finalizeStatus: RunFinalizeStatus;
    durationMs: number;
    browser?: RunBrowserMode;
    devices?: RunDevices;
    /** Run-level diagnostics off the run-finished event. */
    diagnostics: Diagnostic[];
    ts: string;
  };
  /** Highest seq applied — the SSE resume cursor (`?since=<lastSeq>`). */
  lastSeq: number;
}

export function initialRunFold(): RunFold {
  return { scenarios: [], lastSeq: 0 };
}

function scenarioOf(fold: RunFold, event: { kind: string; scenarioInstanceId: string }) {
  const found = fold.scenarios.find((s) => s.scenarioInstanceId === event.scenarioInstanceId);
  if (found === undefined) {
    throw new FoldError(
      `${event.kind} for unknown scenario instance "${event.scenarioInstanceId}" — no scenario-started precedes it`,
    );
  }
  if (found.finished !== undefined) {
    throw new FoldError(
      `${event.kind} for scenario instance "${event.scenarioInstanceId}" after its scenario-finished`,
    );
  }
  return found;
}

function openStepOf(fold: RunFold, event: { kind: string; scenarioInstanceId: string }) {
  const scenario = scenarioOf(fold, event);
  const step = scenario.steps.at(-1);
  if (step === undefined || step.closed !== undefined) {
    throw new FoldError(
      `${event.kind} for scenario instance "${event.scenarioInstanceId}" with no open step`,
    );
  }
  return step;
}

// Verdicts are caller-asserted (ADR-003) and not derivable from the nested
// operations (a gang bootstrap failure asserts a verdict over zero operations),
// so the fold reads them and refuses one direction only: a verdict that denies
// failure (`passed`, `skipped`, `unknown`) over a failed nested fact. A failing
// verdict over passing facts is legitimate (infrastructure, teardown leak).

function callLabel(call: Operation["call"]): string {
  return `${call.surface}.${call.module}.${call.verb}`;
}

function firstFailedOperation(step: {
  operations: readonly Operation[];
}): Operation | undefined {
  return step.operations.find((operation) => operation.status === "failed");
}

/** Also checks the operations because `RunFold` is hand-buildable and this
 *  reads materialized report steps, where no event-time check ran. */
function carriesFailure(step: {
  status?: StepStatus;
  operations: readonly Operation[];
}): boolean {
  return step.status === "failed" || firstFailedOperation(step) !== undefined;
}

function stepCarriesFailure(step: GherkinStepFold): boolean {
  return carriesFailure({
    ...(step.closed !== undefined ? { status: step.closed.status } : {}),
    operations: step.operations,
  });
}

function startScenario(fold: RunFold, event: ScenarioStartedEvent): void {
  if (fold.scenarios.some((s) => s.scenarioInstanceId === event.scenarioInstanceId)) {
    throw new FoldError(`duplicate scenario-started for instance "${event.scenarioInstanceId}"`);
  }
  fold.scenarios.push({
    scenarioInstanceId: event.scenarioInstanceId,
    feature: event.feature,
    scenario: event.scenario,
    rule: event.rule,
    personas: event.personas,
    ...(event.device !== undefined ? { device: event.device } : {}),
    startedAt: event.ts,
    sessions: [],
    steps: [],
    pulledRefs: [],
  });
}

/** Applies one event. Mutates and returns `fold`. */
export function applyRunEvent(fold: RunFold, event: RunEvent): RunFold {
  // Gapless, not merely increasing (ADR-007): a skipped seq is a lost event,
  // and folding the survivors gives a valid-looking but wrong view. A resuming
  // consumer continues from the fold it holds, whose `lastSeq` is the cursor.
  if (event.seq !== fold.lastSeq + 1) {
    const how = event.seq <= fold.lastSeq ? "not monotonic" : "not gapless";
    throw new FoldError(
      `event seq ${event.seq} (${event.kind}) is ${how}: expected seq ${fold.lastSeq + 1} (last applied seq was ${fold.lastSeq})`,
    );
  }
  if (event.kind !== "run-started" && fold.started === undefined) {
    throw new FoldError(`${event.kind} before run-started`);
  }
  if (fold.finished !== undefined) {
    throw new FoldError(`${event.kind} after run-finished`);
  }
  switch (event.kind) {
    case "run-started": {
      if (fold.started !== undefined) throw new FoldError("duplicate run-started");
      fold.started = {
        runId: event.runId,
        features: event.features,
        network: event.network,
        // Conditional spread: an undefined value would still be a key, and the
        // fold-completeness test inventories Object.keys(fold.started).
        ...(event.engine !== undefined ? { engine: event.engine } : {}),
        ts: event.ts,
      };
      break;
    }
    case "scenario-started":
      startScenario(fold, event);
      break;
    case "session-ready": {
      scenarioOf(fold, event).sessions.push({
        persona: event.persona,
        sessionId: event.sessionId,
        baseRelease: event.baseRelease,
        ...(event.device !== undefined ? { device: event.device } : {}),
        ...(event.seat !== undefined ? { seat: event.seat } : {}),
      });
      break;
    }
    case "step-started": {
      const scenario = scenarioOf(fold, event);
      const last = scenario.steps.at(-1);
      if (last !== undefined && last.closed === undefined) {
        throw new FoldError(
          `step-started for scenario instance "${event.scenarioInstanceId}" while the previous step is still open`,
        );
      }
      scenario.steps.push({
        stepText: event.stepText,
        phase: event.phase,
        persona: event.persona,
        source: event.source,
        startedAt: event.ts,
        operations: [],
        ...(event.device !== undefined ? { device: event.device } : {}),
        ...(event.seat !== undefined ? { seat: event.seat } : {}),
      });
      break;
    }
    case "operation-finished":
      openStepOf(fold, event).operations.push(event.operation);
      break;
    case "step-inventory": {
      const step = openStepOf(fold, event);
      // One merged inventory per step: a second would silently replace the first.
      if (step.inventory !== undefined) {
        throw new FoldError(
          `duplicate step-inventory for step "${step.stepText}" of scenario instance "${event.scenarioInstanceId}"`,
        );
      }
      step.inventory = event.inventory;
      break;
    }
    case "step-finished": {
      const step = openStepOf(fold, event);
      // `skipped` denies failure as much as `passed` does. A skipped step with
      // skipped operations stays legal; only a failed operation is refused.
      if (event.status !== "failed") {
        const failed = firstFailedOperation(step);
        if (failed !== undefined) {
          throw new FoldError(
            `step-finished claims "${event.status}" for step "${step.stepText}" of scenario instance "${event.scenarioInstanceId}", but its operation ${callLabel(failed.call)} failed`,
          );
        }
      }
      step.closed = {
        status: event.status,
        durationMs: event.durationMs,
      };
      break;
    }
    case "evidence-pulled":
      scenarioOf(fold, event).pulledRefs.push(...event.refs);
      break;
    case "scenario-finished": {
      const scenario = scenarioOf(fold, event);
      const open = scenario.steps.at(-1);
      if (open !== undefined && open.closed === undefined) {
        throw new FoldError(
          `scenario-finished for instance "${event.scenarioInstanceId}" while a step is still open`,
        );
      }
      // `skipped` and `unknown` deny failure too; only `failed` may stand over
      // a step that carries one.
      if (event.outcome !== "failed") {
        const failed = scenario.steps.find(stepCarriesFailure);
        if (failed !== undefined) {
          throw new FoldError(
            `scenario-finished claims "${event.outcome}" for scenario instance "${event.scenarioInstanceId}", but its step "${failed.stepText}" failed`,
          );
        }
      }
      scenario.finished = {
        ts: event.ts,
        outcome: event.outcome,
        sessionStatus: event.sessionStatus,
        diagnostics: event.diagnostics,
      };
      break;
    }
    case "run-finished": {
      const open = fold.scenarios.find((s) => s.finished === undefined);
      if (open !== undefined) {
        throw new FoldError(
          `run-finished while scenario instance "${open.scenarioInstanceId}" is still open`,
        );
      }
      // `mixed` and `aborted` already acknowledge failure below them.
      if (event.finalizeStatus === "passed") {
        const failed = fold.scenarios.find(
          (s) => s.finished?.outcome === "failed" || s.steps.some(stepCarriesFailure),
        );
        if (failed !== undefined) {
          throw new FoldError(
            `run-finished claims "passed", but scenario instance "${failed.scenarioInstanceId}" failed`,
          );
        }
      }
      fold.finished = {
        finalizeStatus: event.finalizeStatus,
        durationMs: event.durationMs,
        ...(event.browser !== undefined ? { browser: event.browser } : {}),
        ...(event.devices !== undefined ? { devices: event.devices } : {}),
        diagnostics: [...(event.diagnostics ?? [])],
        ts: event.ts,
      };
      break;
    }
  }
  fold.lastSeq = event.seq;
  return fold;
}

export function foldRunEvents(events: Iterable<RunEvent>): RunFold {
  const fold = initialRunFold();
  for (const event of events) applyRunEvent(fold, event);
  return fold;
}

// Rollups are derived from the folded operations, never accumulated beside
// them, so a running cost in the live view and the final report cannot differ.

/**
 * Sums one scope's per-call usage records into the report's rollup shape.
 *
 * - `verbCallCount`: LLM-capable calls made. Over operations it is completed
 *   by {@link operationsLlmRollup} from dispatch diagnostics.
 * - `meteredCallCount`: one per record; the cache-hit denominator.
 * - `llmCallCount`: records that moved at least one token counter. A plan-cache
 *   hit is metered but not counted here.
 *
 * `costUsd` uses the rate table in ./pricing.ts; a record whose model the
 * table does not name contributes 0.
 */
export function sumLlmUsage(records: Iterable<LlmUsage>): LlmRollup {
  const total = { ...ZERO_LLM_ROLLUP };
  for (const record of records) {
    total.promptTokens += record.promptTokens;
    total.completionTokens += record.completionTokens;
    total.reasoningTokens += record.reasoningTokens;
    total.cachedInputTokens += record.cachedInputTokens;
    total.inferenceTimeMs += record.inferenceTimeMs;
    total.costUsd += computeCostUsd(record) ?? 0;
    total.verbCallCount += 1;
    // The record's existence, not its numbers, makes a zero-spend call a cache
    // hit rather than an unmeasured one.
    total.meteredCallCount += 1;
    // Tokens, not timing: a cache hit still spends a few ms inside the library.
    if (
      record.promptTokens > 0 ||
      record.completionTokens > 0 ||
      record.reasoningTokens > 0 ||
      record.cachedInputTokens > 0
    ) {
      total.llmCallCount += 1;
    }
  }
  return total;
}

export function sumLlmRollups(rollups: Iterable<LlmRollup>): LlmRollup {
  const total = { ...ZERO_LLM_ROLLUP };
  for (const r of rollups) {
    total.promptTokens += r.promptTokens;
    total.completionTokens += r.completionTokens;
    total.reasoningTokens += r.reasoningTokens;
    total.cachedInputTokens += r.cachedInputTokens;
    total.inferenceTimeMs += r.inferenceTimeMs;
    total.costUsd += r.costUsd;
    total.verbCallCount += r.verbCallCount;
    total.meteredCallCount += r.meteredCallCount;
    total.llmCallCount += r.llmCallCount;
  }
  return total;
}

/** Code of the info diagnostic the web executor stamps on every dispatched
 *  browser action. Mirrored, not imported: the executor is node-side and this
 *  module is bundled into the dashboard SPA. */
const WEB_DISPATCH_CODE = "attest.web.dispatch";

/**
 * LLM-capable calls one operation dispatched. A usage record is written only
 * for a metered call, while the dispatch diagnostic rides every dispatched
 * action, so unmetered and dry-run calls are counted from it. `goto` is
 * excluded: it would dilute the cache-hit ratio.
 *
 * An invocation aborted before dispatch settles with the same diagnostic, so
 * a dying run can count a call that never reached the browser.
 */
function llmCapableDispatchCount(op: Operation): number {
  let count = 0;
  for (const d of op.envelope?.diagnostics ?? []) {
    if (d.code !== WEB_DISPATCH_CODE) continue;
    const action = d.detail?.action;
    if (action === "act" || action === "extract") count += 1;
  }
  // Timeline attribution covers every executor, including unmetered judges.
  // Keep diagnostic fallback for older web reports that predate sub-actions.
  const rows = op.envelope?.subActions ?? [];
  const webCount = rows.filter((r) => r.executor === "web" && r.llm !== null).length;
  return (
    Math.max(count, webCount) + rows.filter((r) => r.executor !== "web" && r.llm !== null).length
  );
}

/**
 * Per operation `verbCallCount` is max(records, capable dispatches), never the
 * sum: a metered call carries both a record and a diagnostic. `meteredCallCount`
 * stays the record count so the cache-hit rate keeps a metered denominator.
 */
export function operationsLlmRollup(operations: Iterable<Operation>): LlmRollup {
  const total = { ...ZERO_LLM_ROLLUP };
  for (const op of operations) {
    const usage = sumLlmUsage(op.envelope?.llm ?? []);
    total.promptTokens += usage.promptTokens;
    total.completionTokens += usage.completionTokens;
    total.reasoningTokens += usage.reasoningTokens;
    total.cachedInputTokens += usage.cachedInputTokens;
    total.inferenceTimeMs += usage.inferenceTimeMs;
    total.costUsd += usage.costUsd;
    total.verbCallCount += Math.max(usage.verbCallCount, llmCapableDispatchCount(op));
    total.meteredCallCount += usage.meteredCallCount;
    total.llmCallCount += usage.llmCallCount;
  }
  return total;
}

/** Accepts both the mid-fold scenario and the materialized report scenario. */
export function scenarioLlmRollup(scenario: {
  steps: readonly { operations: readonly Operation[] }[];
}): LlmRollup {
  return operationsLlmRollup(scenario.steps.flatMap((step) => [...step.operations]));
}

/** Clamped: a report duration is nonnegative by contract. */
function elapsedMs(fromIso: string, toIso: string): number {
  return Math.max(0, Date.parse(toIso) - Date.parse(fromIso));
}

/** Throws {@link FoldError} for an unfinished scenario. */
export function buildScenarioReport(scenario: ScenarioFold): ScenarioReport {
  const finished = scenario.finished;
  if (finished === undefined) {
    throw new FoldError(
      `scenario instance "${scenario.scenarioInstanceId}" is not finished — a report can only materialize a terminal fold`,
    );
  }
  const steps: GherkinStep[] = scenario.steps.map((step) => {
    if (step.closed === undefined) {
      // Unreachable through applyRunEvent (scenario-finished refuses an open
      // step); guarded for direct/hand-built fold state.
      throw new FoldError(
        `step "${step.stepText}" of "${scenario.scenarioInstanceId}" is still open`,
      );
    }
    return {
      stepText: step.stepText,
      phase: step.phase,
      persona: step.persona,
      source: step.source,
      status: step.closed.status,
      startedAt: step.startedAt,
      durationMs: step.closed.durationMs,
      operations: step.operations,
      ...(step.device !== undefined ? { device: step.device } : {}),
      ...(step.seat !== undefined ? { seat: step.seat } : {}),
      ...(step.inventory !== undefined ? { inventory: step.inventory } : {}),
    };
  });
  // Repeats the event-time refusal: `RunFold` is exported, so a hand-built fold
  // reaches the report without passing through `applyRunEvent`.
  if (finished.outcome !== "failed") {
    const failed = steps.find(carriesFailure);
    if (failed !== undefined) {
      throw new FoldError(
        `scenario instance "${scenario.scenarioInstanceId}" is "${finished.outcome}", but its step "${failed.stepText}" failed — a report never denies a failure it carries`,
      );
    }
  }
  // The strict parse makes a fold bug fail here instead of reaching a reader.
  return parseScenarioReport({
    version: SCENARIO_REPORT_VERSION,
    scenario: scenario.scenario,
    rule: scenario.rule,
    ...(scenario.device !== undefined ? { device: scenario.device } : {}),
    outcome: finished.outcome,
    sessionStatus: finished.sessionStatus,
    startedAt: scenario.startedAt,
    durationMs: elapsedMs(scenario.startedAt, finished.ts),
    sessions: scenario.sessions,
    steps,
    pulledEvidence: scenario.pulledRefs,
    diagnostics: finished.diagnostics,
    llm: scenarioLlmRollup(scenario),
  });
}

/**
 * Materializes the run report from a terminal fold (ADR-007). Throws
 * {@link FoldError} when run-started or run-finished is missing, or when
 * run-started carried no `engine` block: the fold never invents one.
 */
export function buildRunReport(fold: RunFold): RunReport {
  if (fold.started === undefined) {
    throw new FoldError("cannot build a run report: the fold has no run-started event");
  }
  if (fold.finished === undefined) {
    throw new FoldError(
      "cannot build a run report: the fold has no run-finished event — the run never completed (the journal is the partial record)",
    );
  }
  const engine = fold.started.engine;
  if (engine === undefined) {
    throw new FoldError(
      "cannot build a run report: the run-started event carries no engine block (a journal written before RunReport v4) — the report contract requires the engine identity and the fold never invents one",
    );
  }
  const scenarios = fold.scenarios.map((scenario) => ({
    scenarioInstanceId: scenario.scenarioInstanceId,
    feature: scenario.feature,
    report: buildScenarioReport(scenario),
  }));
  // `mixed` and `aborted` already acknowledge failure below them.
  if (fold.finished.finalizeStatus === "passed") {
    const failed = scenarios.find(
      (s) => s.report.outcome === "failed" || s.report.steps.some(carriesFailure),
    );
    if (failed !== undefined) {
      throw new FoldError(
        `run report is "passed", but scenario instance "${failed.scenarioInstanceId}" failed — a report never claims a pass over a failure it carries`,
      );
    }
  }
  return parseRunReport({
    version: RUN_REPORT_VERSION,
    runId: fold.started.runId,
    // Copied verbatim: only the runner holds these facts.
    engine,
    createdAt: fold.started.ts,
    durationMs: fold.finished.durationMs,
    finalizeStatus: fold.finished.finalizeStatus,
    scenarios,
    network: fold.started.network,
    ...(fold.finished.browser !== undefined ? { browser: fold.finished.browser } : {}),
    ...(fold.finished.devices !== undefined ? { devices: fold.finished.devices } : {}),
    diagnostics: fold.finished.diagnostics,
    llmTotals: sumLlmRollups(scenarios.map((s) => s.report.llm)),
  });
}
