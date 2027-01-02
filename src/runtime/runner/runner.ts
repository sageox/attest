import { join } from "node:path";
/**
 * The plan runner (ADR-007). Its only output is `emit(event)`: the
 * {@link RunReport} is the reducer's fold of that stream, and the journal
 * carries the same stream.
 *
 * The runner owns the plan walk only. The orchestrator owns sessions,
 * admission, transport and teardown. The runner imports no verb-specific
 * result type; a module-graph test enforces that.
 *
 * Semantics (ADR-003):
 * - One session per distinct persona in a scenario instance, admitted as an
 *   all-or-nothing gang. A single persona is a gang of one on the same path.
 * - Exports are scenario-scoped: a later step of another persona sees them.
 * - The scenario business verdict is stamped on session delete and kept
 *   separate from session lifecycle status.
 */

import { setMaxListeners } from "node:events";
import type { ExpandedRunPlan } from "../../compiler/expand.js";
import type { DeviceProfileName } from "../../contracts/device-profile.js";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import type { RunEvent, RunEventBody } from "../../contracts/events.js";
import type { RunDevices } from "../../contracts/inventory.js";
import { pathSegmentSchema, relativePathSchema } from "../../contracts/json.js";
import type { JsonObject, JsonValue } from "../../contracts/json.js";
import {
  type CheckResult,
  type Operation,
  type RunFinalizeStatus,
  type RunReport,
  type RunScenarioResult,
  type ScenarioOutcome,
  stepPhaseSchema,
} from "../../contracts/report.js";
import { parseRunPlanV1 } from "../../contracts/run-plan.js";
import type { CallAddress, ExportSource, RunSpecAssertion } from "../../contracts/run-spec.js";
import type { RuntimeEnvelope, RuntimeEnvelopeStatus } from "../../contracts/runtime-envelope.js";
import { type ContentHash, contentHashSchema } from "../../contracts/selection-manifest.js";
import { mergeInventory } from "../../devices/inventory.js";
import { RunEventEmitter, type RunEventObserver } from "../../events/emitter.js";
import { RunJournalWriter, runEventsPath } from "../../events/journal.js";
import { buildRunReport, buildScenarioReport, foldRunEvents } from "../../events/reducer.js";
import { writeRunReportFile } from "../../events/report-file.js";
import { assertRunIdSegment } from "../../events/run-dir.js";
// The leaf version module, not the root barrel, which re-exports this file.
import { ATTEST_VERSION, ENGINE_NAME } from "../../version.js";
import type { ExecutorPackage } from "../executor-packages.js";
import {
  allowAllHostsEnforcementGapMessage,
  contradictoryNetworkPostureMessage,
  networkEnforcementGapMessage,
} from "../network-posture.js";
import type { DeleteSessionOptions, Orchestrator } from "../orchestrator/index.js";
import { redactRecordedBody } from "../redaction.js";
import { sessionFixtureMetadata } from "../session-files.js";
import type { SessionFile } from "../session-files.js";
import {
  AssertionParseError,
  type ComparisonAssertion,
  SubstitutionError,
  assertionPlaceholder,
  bodyPlaceholders,
  evaluateComparison,
  parseComparisonAssertion,
  resolveExport,
  substituteAssertionExpr,
  substituteBody,
} from "./assertion-eval.js";
import { compactScreenshots } from "./evidence-compact.js";
import { EvidenceDedupe } from "./evidence-dedupe.js";
import { type PullScenarioEvidenceResult, pullScenarioEvidence } from "./evidence-sink.js";

/** Wall-clock source in epoch milliseconds. Injectable for deterministic tests. */
export interface RunnerClock {
  now(): number;
}

export interface RunnerOptions {
  /** The control plane the runner drives. */
  orchestrator: Orchestrator;
  /** The system-under-test origin every session is created against. */
  baseUrl: string;
  /**
   * Root for the event journal (`<runsRoot>/<runId>/events.jsonl`), the report
   * (`<runsRoot>/<runId>/run-report.json`) and pulled artifacts
   * (`<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/…`).
   * When omitted, the report is returned but nothing is persisted and no
   * evidence is pulled.
   */
  runsRoot?: string;
  /**
   * Non-sensitive env values forwarded to every session. The daemon redacts
   * these values from all emitted evidence.
   */
  env?: Record<string, string>;
  /**
   * Approved secret names forwarded to every session. Names only: the adapter
   * resolves each value, so no credential passes through the runner or the
   * report (ADR-004 decision 5).
   */
  secretNames?: readonly string[];
  /**
   * Hosts every session may reach, enforced by the backend adapter. Omitted
   * means no network access (ADR-004 decision 6).
   */
  allowHosts?: readonly string[];
  /**
   * Grants every session unrestricted egress. Mutually exclusive with a
   * non-empty `allowHosts`; {@link runPlans} throws on the combination, and on
   * a backend that does not enforce a network allowlist.
   */
  allowAllHosts?: true;
  /**
   * Asks every session for a browser; absence means simulated. `"render"`
   * only draws screens. The mode sessions actually ran under is recorded in
   * {@link RunReport.browser} for runs with web steps.
   */
  browser?: { mode: "real" | "render" };
  /** The core-resolved file list forwarded to every session (ADR-004 decision 3). */
  files?: readonly SessionFile[];
  /** Declared executor packages forwarded to every session (`SessionSpec.executorPackages`). */
  executorPackages?: readonly ExecutorPackage[];
  /** Seed substitution vars for the scenario-scoped bag. */
  vars?: Record<string, string>;
  /**
   * Identity of the compiled corpus, stamped into `RunReport.engine`. `root`
   * is the acceptance root relative to the directory holding
   * `attest.server.ts`, with POSIX separators. `manifestHash` is the sha256 of
   * the committed `selection.manifest.json`, or null when none is committed.
   * When omitted, the report states both as null.
   */
  corpus?: { root: string; manifestHash: ContentHash | null };
  /**
   * Called once, synchronously, when the run id is minted: before the journal
   * opens and before any session exists. A throw aborts the run and propagates.
   */
  onRunCreated?: (run: { runId: string }) => void;
  /**
   * Read-only witness of every event, called after the event is recorded. Its
   * return value is ignored and a throw is contained, so an observer cannot
   * change the journal or the report.
   */
  onEvent?: RunEventObserver;
  /**
   * Judges the devices of a finished run (ADR-009 D6, D7): called once, after
   * every scenario finished and before `run-finished`, with each scenario's
   * report. Its `devices` ride the terminal event, its `diagnostics` join the
   * run's, and `fail` turns a `passed` verdict into `failed` so the report,
   * the exit code and the export agree. Absent means no judging.
   */
  judgeDevices?: (scenarios: RunScenarioResult[]) => DeviceJudgement | Promise<DeviceJudgement>;
  clock?: RunnerClock;
  /** Install SIGINT/SIGTERM handlers that tear down live sessions. Default false. */
  installSignalHandlers?: boolean;
  /**
   * Wires the cleanup thunk to a signal source and returns a disposer.
   * Defaults to real `process` listeners. Only used when
   * `installSignalHandlers` is true.
   */
  registerSignalHandler?: (cleanup: () => Promise<void>) => () => void;
}

/** What {@link RunnerOptions.judgeDevices} answers. */
export interface DeviceJudgement {
  devices: RunDevices;
  /** Run-level diagnostics (the gate's findings). */
  diagnostics: Diagnostic[];
  /** The gate failed: a `passed` run becomes `failed`. */
  fail: boolean;
}

export interface RunnerResult {
  report: RunReport;
  /** 0 when the run verdict is `passed`; 1 otherwise (failed/mixed/aborted). */
  exitCode: number;
}

const realClock: RunnerClock = { now: () => Date.now() };

/**
 * Stamped on a scenario whose gang could not be admitted. Every step is
 * skipped and the outcome is `unknown`, so callers can tell an infrastructure
 * fault from a scenario failure.
 */
export const GANG_BOOTSTRAP_FAILED_CODE = "attest.runner.gang-bootstrap-failed";

/** The `check` label recorded when an operation has no authored assertions. */
export const IMPLICIT_COMPLETION_CHECK = "verb completed";

/**
 * Cap on a failed check's recorded `actual`, in serialized-JSON characters.
 * The operation's stored envelope still carries the full value.
 */
export const ACTUAL_JSON_CHAR_CAP = 2048;

/**
 * Run-level diagnostic for a journal append failure. The run continues, folding
 * in memory, and the report remains the durable record (ADR-007).
 */
export const JOURNAL_WRITE_FAILED_CODE = "attest.runner.journal-write-failed";

/**
 * Walks `plans` (the `expandCorpus` output) and produces the run report.
 * Scenario instances run concurrently within the session pool's capacity; a
 * scenario's steps stay sequential.
 *
 * Runtime failures resolve into the report rather than throwing: a mid-walk
 * fault is a failed step, and a bootstrap fault leaves the scenario `unknown`
 * with every step skipped. It throws, before a run exists, only for options or
 * plans that could never produce a valid report.
 */
export async function runPlans(
  plans: readonly ExpandedRunPlan[],
  opts: RunnerOptions,
): Promise<RunnerResult> {
  // Checked before createRun so no run record or report exists for a run that
  // never had a coherent network posture.
  if (opts.allowAllHosts === true && (opts.allowHosts?.length ?? 0) > 0) {
    throw new TypeError(`runPlans: ${contradictoryNetworkPostureMessage(opts.allowHosts ?? [])}`);
  }

  const clock = opts.clock ?? realClock;
  const orch = opts.orchestrator;

  // A declared posture against a backend that enforces none (ADR-004 decision
  // 6) would persist a report claiming a posture that was never applied.
  if (!orch.backendCapabilities().enforcesNetworkAllowlist) {
    if ((opts.allowHosts?.length ?? 0) > 0) {
      throw new Error(`runPlans: ${networkEnforcementGapMessage(opts.allowHosts ?? [])}`);
    }
    if (opts.allowAllHosts === true) {
      throw new Error(`runPlans: ${allowAllHostsEnforcementGapMessage()}`);
    }
  }

  // Refuse plans the report cannot parse. ExpandedRunPlan is a public shape an
  // embedder can hand-build, and the first parse to notice would otherwise run
  // at materialization, after the whole walk executed on real substrate.
  for (const plan of plans) {
    // First: the checks below quote plan.plan.planId/scenario in their messages.
    try {
      parseRunPlanV1(plan.plan);
    } catch (err) {
      const issues = (err as { issues?: { path: (string | number)[]; message: string }[] }).issues;
      const detail = Array.isArray(issues)
        ? issues.map((i) => `${i.path.join(".") || "(plan root)"}: ${i.message}`).join("; ")
        : err instanceof Error
          ? err.message
          : String(err);
      throw new TypeError(
        `runPlans: the embedded RunPlan of plan ${JSON.stringify(
          (plan.plan as { planId?: unknown } | undefined)?.planId ?? "<no planId>",
        )} does not parse as RunPlan v1 (${detail}) — the report contract materializes every RunPlan field, so a walk with this plan could never materialize run-report.json`,
      );
    }
    for (const [field, value] of [
      ["scenarioInstanceId", plan.scenarioInstanceId],
      ["persona", plan.persona],
    ] as const) {
      const parsed = pathSegmentSchema.safeParse(value);
      if (!parsed.success) {
        throw new TypeError(
          `runPlans: ${field} ${JSON.stringify(value)} of plan "${plan.plan.planId}" (scenario "${plan.plan.scenario}") is not a path segment — evidence, the journal, and the report resolve it under <runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/, so it must name exactly one directory entry (${parsed.error.issues[0]?.message ?? "invalid path segment"})`,
        );
      }
    }
    // Provenance strings the report requires to be non-empty. They are never
    // joined into paths, so path-segment rules must not apply: a feature path
    // carries slashes and stepText is free prose.
    for (const [field, value] of [
      ["feature", plan.feature],
      ["stepText", plan.stepText],
      ["l2File", plan.l2File],
    ] as const) {
      if (typeof value !== "string" || value === "") {
        throw new TypeError(
          `runPlans: ${field} ${JSON.stringify(value)} of plan "${plan.plan.planId}" (scenario "${plan.plan.scenario}") must be a non-empty string — the report contract requires it, so a walk with this plan could never materialize run-report.json`,
        );
      }
    }
    // Parsed with the report's own schema so the gate cannot drift from it.
    const phase = stepPhaseSchema.safeParse(plan.phase);
    if (!phase.success) {
      throw new TypeError(
        `runPlans: phase ${JSON.stringify(plan.phase)} of plan "${plan.plan.planId}" (scenario "${plan.plan.scenario}") is not a resolved Gherkin phase — the report contract enumerates "given", "when", and "then" (And/But/* inherit the previous concrete phase at compile time), so a walk with this plan could never materialize run-report.json`,
      );
    }
    if (plan.rule !== null && (typeof plan.rule !== "string" || plan.rule === "")) {
      throw new TypeError(
        `runPlans: rule ${JSON.stringify(plan.rule)} of plan "${plan.plan.planId}" (scenario "${plan.plan.scenario}") must be null or a non-empty string — the report contract requires it, so a walk with this plan could never materialize run-report.json`,
      );
    }
  }
  // Same reasoning as the plan gate: an invalid corpus identity would fail the
  // report parse only after the whole walk ran.
  if (opts.corpus !== undefined) {
    const root = relativePathSchema.safeParse(opts.corpus.root);
    if (!root.success) {
      throw new TypeError(
        `runPlans: corpus.root ${JSON.stringify(opts.corpus.root)} is not a project-relative path — the report records it as engine.corpusRoot, which must be relative to the directory holding attest.server.ts and must not escape it (${root.error.issues[0]?.message ?? "invalid relative path"})`,
      );
    }
    if (opts.corpus.manifestHash !== null) {
      const hash = contentHashSchema.safeParse(opts.corpus.manifestHash);
      if (!hash.success) {
        throw new TypeError(
          `runPlans: corpus.manifestHash ${JSON.stringify(opts.corpus.manifestHash)} is not a content hash — the report records it as engine.corpusHash, the sha256:<64 hex> form the selection manifest uses (${hash.error.issues[0]?.message ?? "invalid content hash"})`,
        );
      }
    }
  }
  const startedAtMs = clock.now();

  const groups = groupByInstance(plans);
  const features = [...new Set(plans.map((p) => p.feature))];
  const run = orch.createRun(features.length > 0 ? { features } : {});
  // The run id becomes a directory name. `createRun` is an overridable seam, so
  // gate the id before the journal writer creates anything under it.
  assertRunIdSegment(run.runId);
  if (opts.onRunCreated !== undefined) {
    try {
      opts.onRunCreated({ runId: run.runId });
    } catch (err) {
      // Mark the run terminal so a later session request against it is refused.
      try {
        orch.abortRun(run.runId, { reason: "onRunCreated threw before dispatch" });
      } catch {
        // `abortRun` is overridable; its failure must not replace the hook's error.
      }
      throw err;
    }
  }

  const journal =
    opts.runsRoot !== undefined
      ? new RunJournalWriter(runEventsPath(opts.runsRoot, run.runId))
      : undefined;
  // A journal append failure degrades, never kills (ADR-007): stop journaling,
  // keep folding in memory, and surface a run-level diagnostic. The on-disk
  // journal stays a prefix of the run.
  //
  // The sink runs before the event is recorded, so for the terminal
  // `run-finished` append, whose body cannot know its own append failed, it
  // returns an amended event carrying the diagnostic.
  let journalFailure: Diagnostic | undefined;
  const emitter = new RunEventEmitter({
    clock,
    ...(opts.onEvent !== undefined ? { observer: opts.onEvent } : {}),
    ...(journal !== undefined
      ? {
          sink: (event: RunEvent): RunEvent | undefined => {
            if (journalFailure !== undefined) return undefined;
            try {
              journal.append(event);
              return undefined;
            } catch (err) {
              journalFailure = {
                severity: "warning",
                code: JOURNAL_WRITE_FAILED_CODE,
                message: `event journal append failed at seq ${event.seq} (${event.kind}): ${(err as Error).message}. Journaling is disabled for the rest of this run; events.jsonl is a prefix of the run and run-report.json remains the complete durable record (ADR-007).`,
                detail: { path: journal.path, seq: event.seq, kind: event.kind },
              };
              try {
                journal.close();
              } catch {
                // The fd is already broken.
              }
              // A non-terminal event needs no amendment: the diagnostic rides
              // the terminal event, emitted later.
              if (event.kind !== "run-finished") return undefined;
              return {
                ...event,
                diagnostics: [...(event.diagnostics ?? []), journalFailure],
              };
            }
          },
        }
      : {}),
  });

  // Created and not yet deleted; signal cleanup tears these down.
  const liveSessionIds = new Set<string>();
  // Threaded into every requestSession so cleanup rejects a still-queued gang
  // member immediately. A member whose provision is in flight tears itself
  // down through the orchestrator's run-closed guard, which relies on
  // abortiveTeardown aborting the run before deleting the live set.
  const abortBootstrap = new AbortController();
  // Each queued persona adds one listener; raise this signal's budget to avoid
  // false leak warnings on large runs.
  const sessionCount = [...groups.values()].reduce(
    (count, group) => count + seatsOf(group).seats.length,
    0,
  );
  if (sessionCount > 0) setMaxListeners(sessionCount, abortBootstrap.signal);
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise !== undefined) return cleanupPromise;
    abortBootstrap.abort();
    cleanupPromise = abortiveTeardown(orch, run.runId, [...liveSessionIds]);
    return cleanupPromise;
  };
  // The wrapper distinguishes "no error" from `throw undefined`. Only the first
  // fault is kept: cancelling siblings may itself reject.
  let unexpectedFailure: { error: unknown } | undefined;
  const recordUnexpectedFailure = (error: unknown): void => {
    if (unexpectedFailure !== undefined) return;
    unexpectedFailure = { error };
    // Cleanup's result is joined below before the original fault is rethrown.
    void cleanup().catch(() => {});
  };
  const disposeSignals = installSignals(opts, cleanup);

  try {
    // `unrestricted` tells an allow-all run apart from a deny-all one; both
    // read `allowHosts: []`.
    emitter.emit({
      kind: "run-started",
      runId: run.runId,
      features,
      network: {
        allowHosts: [...(opts.allowHosts ?? [])],
        enforced: orch.backendCapabilities().enforcesNetworkAllowlist,
        unrestricted: opts.allowAllHosts === true,
      },
      engine: {
        name: ENGINE_NAME,
        version: ATTEST_VERSION,
        corpusHash: opts.corpus?.manifestHash ?? null,
        ...(opts.files?.some((file) => file.role === "fixture")
          ? { fixtures: sessionFixtureMetadata(opts.files) }
          : {}),
        corpusRoot: opts.corpus?.root ?? null,
      },
    });

    try {
      // Keep the backlog outside the pool's timed admission queue: eager
      // submission would start every capacity timeout at run start, so late
      // scenarios could expire before earlier ones release their sessions.
      // A gang's capacity stays reserved until its walk and cleanup settle.
      const cap = orch.sessionPool().stats().cap;
      const active = new Set<Promise<void>>();
      let reserved = 0;
      const evidenceDedupe = new EvidenceDedupe();
      for (const [instanceId, groupPlans] of groups) {
        // An oversized gang reserves nothing, so the pool's too_large fast
        // failure cannot block valid followers.
        const gangSize = seatsOf(groupPlans).seats.length;
        const weight = gangSize > cap ? 0 : gangSize;
        while (reserved + weight > cap) await Promise.race(active);
        if (unexpectedFailure !== undefined) break;
        reserved += weight;
        const task = runScenarioInstance({
          orch,
          runId: run.runId,
          baseUrl: opts.baseUrl,
          runsRoot: opts.runsRoot,
          evidenceDedupe,
          env: opts.env,
          secretNames: opts.secretNames,
          allowHosts: opts.allowHosts,
          allowAllHosts: opts.allowAllHosts,
          browser: opts.browser,
          files: opts.files,
          executorPackages: opts.executorPackages,
          seedVars: opts.vars,
          instanceId,
          groupPlans,
          liveSessionIds,
          abortSignal: abortBootstrap.signal,
          recordUnexpectedFailure,
          clock,
          emit: (body) => void emitter.emit(body),
        })
          .catch(recordUnexpectedFailure)
          .finally(() => {
            reserved -= weight;
            active.delete(task);
          });
        active.add(task);
      }
      await Promise.allSettled(active);
      // All tasks must settle before return: fail-fast would close the journal
      // while siblings still emit or provision.
      if (unexpectedFailure !== undefined) {
        await Promise.allSettled([cleanup()]);
        throw unexpectedFailure.error;
      }
      if (cleanupPromise !== undefined) await cleanupPromise;
    } finally {
      disposeSignals();
    }

    const finalize = orch.finalizeRun(run.runId);
    let finalizeStatus: RunFinalizeStatus = finalize.ok
      ? (finalize.run.finalizeStatus ?? "failed")
      : (orch.getRun(run.runId)?.finalizeStatus ?? "aborted");

    // The fold so far holds every finished scenario; the judge sees them as
    // the report will.
    let judgement: DeviceJudgement | undefined;
    if (opts.judgeDevices !== undefined) {
      const folded = foldRunEvents(emitter.events);
      judgement = await opts.judgeDevices(
        folded.scenarios.map((scenario) => ({
          scenarioInstanceId: scenario.scenarioInstanceId,
          feature: scenario.feature,
          report: buildScenarioReport(scenario),
        })),
      );
      // Only a pass is downgraded: failed, mixed and aborted already say so.
      if (judgement.fail && finalizeStatus === "passed") finalizeStatus = "failed";
    }
    const runDiagnostics = [
      ...(journalFailure !== undefined ? [journalFailure] : []),
      ...(judgement?.diagnostics ?? []),
    ];

    // Stamped from what each session reported at provision, not from the
    // request, and only when the plans carry web steps. "real" requires every
    // reporting session to have launched a real browser. The request decides
    // only when no session provisioned at all.
    const hasWebSteps = plans.some((p) => p.plan.steps.some((s) => s.call.surface === "web"));
    const sessionBrowserModes = (orch.getRun(run.runId)?.sessionIds ?? [])
      .map((sid) => orch.getSession(sid)?.browser?.mode)
      .filter((mode): mode is "real" | "simulated" => mode !== undefined);
    const browserMode: "real" | "simulated" =
      sessionBrowserModes.length > 0
        ? sessionBrowserModes.every((mode) => mode === "real")
          ? "real"
          : "simulated"
        : // A render-only browser drives no page, so it never makes web steps real.
          opts.browser?.mode === "real"
          ? "real"
          : "simulated";

    emitter.emit({
      kind: "run-finished",
      finalizeStatus,
      durationMs: Math.max(0, Math.round(clock.now() - startedAtMs)),
      ...(hasWebSteps ? { browser: { mode: browserMode } } : {}),
      ...(judgement !== undefined ? { devices: judgement.devices } : {}),
      ...(runDiagnostics.length > 0 ? { diagnostics: runDiagnostics } : {}),
    });

    // The strict contract parse inside buildRunReport makes any event-plane bug
    // fail here rather than produce a malformed document.
    const report = buildRunReport(foldRunEvents(emitter.events));

    // Before the report: once it exists, nothing in the run directory changes.
    if (opts.runsRoot !== undefined) await compactScreenshots(join(opts.runsRoot, run.runId));

    // The report's presence is the run's finality marker (ADR-007), so it is
    // written atomically.
    if (opts.runsRoot !== undefined) writeRunReportFile(opts.runsRoot, report);

    return { report, exitCode: finalizeStatus === "passed" ? 0 : 1 };
  } finally {
    journal?.close();
  }
}

/**
 * Aborts the run and tears down the given sessions. Best-effort.
 *
 * Abort must come before the deletes. `sessionIds` holds only members already
 * admitted; a gang sibling whose provision is in flight would otherwise resolve
 * during the delete while the run is still `running`, pass the orchestrator's
 * run-closed guard, and never be torn down.
 */
export async function abortiveTeardown(
  orch: Orchestrator,
  runId: string,
  sessionIds: readonly string[],
): Promise<void> {
  try {
    orch.abortRun(runId, { reason: "aborted by signal" });
  } catch {
    // The run may already be finalized when a signal races the normal finish.
  }
  await Promise.allSettled(
    sessionIds.map((sid) =>
      orch.deleteSession(sid, { outcome: "failed", reason: "aborted by signal" }),
    ),
  );
}

interface ScenarioContext {
  orch: Orchestrator;
  runId: string;
  baseUrl: string;
  /** Absent means no per-scenario artifact pull. */
  runsRoot?: string;
  /** One per run: scenarios that captured the same image share its file. */
  evidenceDedupe: EvidenceDedupe;
  env?: Record<string, string>;
  secretNames?: readonly string[];
  allowHosts?: readonly string[];
  allowAllHosts?: true;
  browser?: { mode: "real" | "render" };
  files?: readonly SessionFile[];
  executorPackages?: readonly ExecutorPackage[];
  seedVars?: Record<string, string>;
  instanceId: string;
  groupPlans: ExpandedRunPlan[];
  liveSessionIds: Set<string>;
  abortSignal: AbortSignal;
  recordUnexpectedFailure: (error: unknown) => void;
  clock: RunnerClock;
  emit: (body: RunEventBody) => void;
}

async function runScenarioInstance(ctx: ScenarioContext): Promise<void> {
  const { orch, runId, instanceId, groupPlans } = ctx;
  const first = groupPlans[0];
  if (first === undefined) {
    // Unreachable: groupByInstance never yields an empty group.
    throw new Error(`scenario instance ${instanceId} has no plans`);
  }
  const scenarioName = first.plan.scenario;
  const feature = first.feature;

  // The gang key includes the runId so two runs executing the same
  // deterministic instanceId concurrently do not share a rendezvous.
  const { seats, seatOf } = seatsOf(groupPlans);
  const personaOrder: string[] = [];
  for (const p of groupPlans) if (!personaOrder.includes(p.persona)) personaOrder.push(p.persona);
  const gangSize = seats.length;
  const gangKey = `${runId}:${instanceId}`;

  ctx.emit({
    kind: "scenario-started",
    scenarioInstanceId: instanceId,
    feature,
    scenario: scenarioName,
    rule: first.rule,
    personas: personaOrder,
    ...(first.device !== undefined ? { device: first.device } : {}),
  });

  // Each admitted sid is recorded as its own request settles, so a signal that
  // fires while a sibling is still bootstrapping finds it in `liveSessionIds`.
  const settled = await Promise.allSettled(
    seats.map(async (seat) => {
      try {
        const outcome = await orch.requestSession({
          persona: seat.persona,
          baseUrl: ctx.baseUrl,
          runId,
          gangSize,
          scenarioInstanceId: gangKey,
          scenarioName,
          feature,
          // Host resolves the session's device: a step-named device beats a pin
          // (D9), and a pinned persona otherwise keeps its pin.
          ...(seat.device !== undefined ? { device: seat.device } : {}),
          signal: ctx.abortSignal,
          ...(ctx.env !== undefined ? { env: ctx.env } : {}),
          ...(ctx.secretNames !== undefined ? { secretNames: ctx.secretNames } : {}),
          ...(ctx.allowHosts !== undefined ? { allowHosts: ctx.allowHosts } : {}),
          ...(ctx.allowAllHosts === true ? { allowAllHosts: true as const } : {}),
          ...(ctx.browser !== undefined ? { browser: ctx.browser } : {}),
          ...(ctx.files !== undefined ? { files: ctx.files } : {}),
          ...(ctx.executorPackages !== undefined ? { executorPackages: ctx.executorPackages } : {}),
        });
        if (outcome.ok) ctx.liveSessionIds.add(outcome.sessionId);
        return outcome;
      } catch (error) {
        // Cancel queued siblings now rather than after the capacity timeout.
        ctx.recordUnexpectedFailure(error);
        throw error;
      }
    }),
  );
  const outcomes = settled.map((result) => {
    // Rethrow only after every persona request has settled.
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });

  // Keyed by seat key, which is also the evidence folder: the persona itself
  // unless it uses two devices in this instance (`persona@device`).
  const sidByPersona = new Map<string, string>();
  for (let i = 0; i < seats.length; i++) {
    const outcome = outcomes[i];
    const seat = seats[i];
    if (outcome?.ok && seat !== undefined) {
      sidByPersona.set(seat.key, outcome.sessionId);
    }
  }

  // Members that came up are announced even when a sibling failed.
  for (const seat of seats) {
    const sid = sidByPersona.get(seat.key);
    if (sid === undefined) continue;
    const reported = orch.getSession(sid)?.baseRelease;
    ctx.emit({
      kind: "session-ready",
      scenarioInstanceId: instanceId,
      persona: seat.persona,
      sessionId: sid,
      ...seatFields(seat),
      // The report's field is `string | null`, never "".
      baseRelease: reported !== undefined && reported !== null && reported !== "" ? reported : null,
    });
  }

  // A scenario cannot run with a missing actor: every step is skipped, and
  // members that did provision have their evidence pulled before teardown.
  const bootstrapFailure = outcomes.find((o) => !o.ok);
  if (bootstrapFailure && !bootstrapFailure.ok) {
    for (const plan of groupPlans) {
      emitStepStarted(ctx, plan, seatOf(plan));
      for (const op of plan.plan.steps) {
        ctx.emit({
          kind: "operation-finished",
          scenarioInstanceId: instanceId,
          operation: skippedOperation(op.call),
        });
      }
      ctx.emit({
        kind: "step-finished",
        scenarioInstanceId: instanceId,
        status: "skipped",
        durationMs: 0,
      });
    }
    const { pullDiagnostics, leaks } = await collectAndReapScenarioSessions(ctx, sidByPersona, {
      outcome: "failed",
      reason: `gang bootstrap failed: ${bootstrapFailure.reason}`,
    });
    ctx.emit({
      kind: "scenario-finished",
      scenarioInstanceId: instanceId,
      // Not "failed": a provisioning fault is an infra failure, never a failed
      // scenario (ADR-002), and no business verdict was asserted (ADR-003).
      // The run still cannot pass: its sessions carry a failed verdict.
      outcome: "unknown",
      sessionStatus: "failed",
      diagnostics: [
        diag(
          GANG_BOOTSTRAP_FAILED_CODE,
          `gang for "${scenarioName}" could not be admitted (${bootstrapFailure.code}): ${bootstrapFailure.reason}`,
        ),
        // Failed members too: a session that failed both boots still carries
        // its attest.session.boot-retried diagnostic, and it belongs here.
        ...provisionDiagnosticsOf(orch, [
          ...sidByPersona.values(),
          ...outcomes.flatMap((o) => (o.ok ? [] : [o.sessionId])),
        ]),
        ...pullDiagnostics,
        ...leaks,
      ],
    });
    return;
  }

  const exportedVars: Record<string, string> = { ...(ctx.seedVars ?? {}) };
  // Private exports live only in host memory, never in an event, envelope or
  // report. A name is in at most one of the two bags; the latest export wins.
  const privateVars = new Map<string, string>();
  const operationStatuses: Operation["status"][] = [];
  // Handed to the pull so a stale artifact listing cannot silently drop a
  // recorded ref.
  const expectedRefs = new Map<string, Set<string>>();
  let blocking = false;
  let firstFailureReason: string | undefined;

  for (const plan of groupPlans) {
    const seat = seatOf(plan);
    const sid = sidByPersona.get(seat.key);
    if (sid === undefined) {
      // Unreachable given the bootstrap check above.
      blocking = true;
    }
    // The reserved runtime keys (contracts/run-spec.ts RESERVED_EXPORT_NAMES).
    // SESSION_ID and PERSONA are per-persona, so they cannot live in the
    // scenario-shared bag.
    const trustedVars: Record<string, string> | undefined =
      sid === undefined
        ? undefined
        : { RUN_ID: runId, SCENARIO_ID: instanceId, SESSION_ID: sid, PERSONA: plan.persona };

    // Fail-fast: a failed operation blocks the rest of this step and every
    // later step.
    const stepStartedMs = ctx.clock.now();
    emitStepStarted(ctx, plan, seat);
    const stepOperations: Operation[] = [];
    for (const op of plan.plan.steps) {
      let operation: Operation;
      if (blocking || sid === undefined || trustedVars === undefined) {
        operation = skippedOperation(op.call);
      } else {
        const outcome = await runOperation({
          orch,
          sessionId: sid,
          call: op.call,
          body: op.body,
          assert: op.assert,
          exports: op.exports,
          exportedVars,
          privateVars,
          trustedVars,
        });
        operation = outcome.operation;
        if (operation.status === "failed") {
          blocking = true;
          firstFailureReason = outcome.reason;
        }
      }
      stepOperations.push(operation);
      operationStatuses.push(operation.status);
      ctx.emit({
        kind: "operation-finished",
        scenarioInstanceId: instanceId,
        operation,
      });
      // Failed operations included: their envelope carries whatever was
      // captured before failing.
      if (operation.evidence.length > 0) {
        const refs = expectedRefs.get(seat.key) ?? new Set<string>();
        for (const ref of operation.evidence) refs.add(ref.path);
        expectedRefs.set(seat.key, refs);
      }
    }
    // The step's browser actions each carry their own capture; one merged
    // event per step, and none when no action carried controls (no runOn).
    const inventory = mergeInventory(
      plan.persona,
      stepOperations.flatMap((o) =>
        (o.envelope?.subActions ?? []).flatMap((row) => (row.controls ? [row.controls] : [])),
      ),
    );
    if (inventory !== undefined) {
      ctx.emit({ kind: "step-inventory", scenarioInstanceId: instanceId, inventory });
    }
    const stepStatus = stepOperations.some((o) => o.status === "failed")
      ? "failed"
      : stepOperations.length > 0 && stepOperations.every((o) => o.status === "passed")
        ? "passed"
        : "skipped";
    ctx.emit({
      kind: "step-finished",
      scenarioInstanceId: instanceId,
      status: stepStatus,
      durationMs: Math.max(0, Math.round(ctx.clock.now() - stepStartedMs)),
    });
  }

  const anyFailed = operationStatuses.some((s) => s === "failed");
  const allPassed = operationStatuses.length > 0 && operationStatuses.every((s) => s === "passed");
  const scenarioOutcome: ScenarioOutcome = allPassed ? "passed" : anyFailed ? "failed" : "skipped";

  // Pull before teardown: a real backend reaps its storage with the substrate
  // (ADR-004 decision 9). Failed walks land here too.
  const { pullDiagnostics, leaks } = await collectAndReapScenarioSessions(
    ctx,
    sidByPersona,
    {
      outcome: scenarioOutcome,
      ...(firstFailureReason !== undefined ? { reason: firstFailureReason } : {}),
    },
    expectedRefs,
  );

  const sessionStatus = aggregateSessionStatus(orch, [...sidByPersona.values()]);

  ctx.emit({
    kind: "scenario-finished",
    scenarioInstanceId: instanceId,
    outcome: scenarioOutcome,
    sessionStatus,
    // Leaks are reported regardless of the business verdict.
    diagnostics: [
      ...(scenarioOutcome === "failed" && firstFailureReason !== undefined
        ? [diag("attest.runner.scenario-failed", firstFailureReason)]
        : []),
      ...provisionDiagnosticsOf(orch, sidByPersona.values()),
      ...pullDiagnostics,
      ...leaks,
    ],
  });
}

function emitStepStarted(ctx: ScenarioContext, plan: ExpandedRunPlan, seat: Seat): void {
  ctx.emit({
    kind: "step-started",
    scenarioInstanceId: ctx.instanceId,
    stepText: plan.stepText,
    phase: plan.phase,
    persona: plan.persona,
    ...seatFields(seat),
    source: { l2File: plan.l2File, kind: plan.plan.spec.source.kind },
  });
}

async function collectAndReapScenarioSessions(
  ctx: ScenarioContext,
  sessions: ReadonlyMap<string, string>,
  verdict: DeleteSessionOptions,
  expectedRefs?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<{ pullDiagnostics: Diagnostic[]; leaks: Diagnostic[] }> {
  const pullDiagnostics: Diagnostic[] = [];
  const leaks: Diagnostic[] = [];
  try {
    const result = await pullEvidence(ctx, sessions, expectedRefs);
    pullDiagnostics.push(...result.diagnostics);
    emitEvidencePulled(ctx, result.landed);
  } catch (error) {
    pullDiagnostics.push(
      diag("attest.runner.evidence-pull-failed", `Evidence collection failed: ${String(error)}`),
    );
  } finally {
    // Reap only after every member's collection attempt: storage disappears at
    // backend teardown.
    for (const sid of sessions.values()) {
      try {
        const leak = await deleteAndReap(ctx.orch, sid, ctx.liveSessionIds, verdict);
        if (leak) leaks.push(leak);
      } catch (error) {
        leaks.push(
          diag("attest.runner.teardown-failed", `Session ${sid} teardown failed: ${String(error)}`),
        );
      }
    }
  }
  return { pullDiagnostics, leaks };
}

async function pullEvidence(
  ctx: ScenarioContext,
  sidByPersona: ReadonlyMap<string, string>,
  // Omitted on the bootstrap-failure path: no step ran, so no ref was recorded.
  expectedRefs?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<PullScenarioEvidenceResult> {
  const preparation = await Promise.all(
    [...sidByPersona.values()].map((sid) => ctx.orch.prepareSessionForCollection(sid)),
  );
  const cleanupDiagnostics = preparation.flatMap((result) => result.diagnostics);
  if (ctx.runsRoot === undefined || sidByPersona.size === 0) {
    return { diagnostics: cleanupDiagnostics, landed: new Map() };
  }
  const result = await pullScenarioEvidence({
    source: ctx.orch,
    runsRoot: ctx.runsRoot,
    dedupe: ctx.evidenceDedupe,
    runId: ctx.runId,
    scenarioInstanceId: ctx.instanceId,
    sessions: sidByPersona,
    ...(expectedRefs !== undefined ? { expectedRefs } : {}),
  });
  return { ...result, diagnostics: [...cleanupDiagnostics, ...result.diagnostics] };
}

/**
 * Announces the sink's whole `landed` map, not the refs the steps expected:
 * ambient artifacts (subprocess transcripts, `web/network.jsonl`) land without
 * a recorded ref, and a recorded ref may not have landed. Emits nothing when
 * nothing landed, because an empty event still reads as "a pull happened".
 */
function emitEvidencePulled(ctx: ScenarioContext, landed: Map<string, Set<string>>): void {
  const refs = [...landed.entries()].flatMap(([seatKey, paths]) => {
    const seat = seatsOf(ctx.groupPlans).seats.find((candidate) => candidate.key === seatKey);
    return [...paths].map((path) => ({
      persona: seat?.persona ?? seatKey,
      path,
      ...(seat === undefined ? {} : seatFields(seat)),
    }));
  });
  if (refs.length === 0) return;
  ctx.emit({ kind: "evidence-pulled", scenarioInstanceId: ctx.instanceId, refs });
}

// Bounded: a backend that is down must not stall the plan walk.
const REAP_RETRY_ATTEMPTS = 2;

/**
 * Stamped on a scenario whose session substrate was still standing after the
 * bounded reap retries.
 */
export const SUBSTRATE_UNREAPED_CODE = "attest.runner.substrate-unreaped";
// Only elapses after a teardown already failed.
const REAP_RETRY_BACKOFF_MS = 25;

/**
 * Deletes one session and re-issues the delete while its substrate is still
 * standing: the orchestrator retries a failed teardown only when a delete is
 * re-issued on the terminal record. Returns the leak diagnostic when the
 * substrate survives.
 *
 * The retry passes no options, so it cannot restate or reset the verdict the
 * first delete stamped. An unreaped session stays in `liveSessionIds` so
 * signal cleanup gets one more attempt.
 */
async function deleteAndReap(
  orch: Orchestrator,
  sessionId: string,
  liveSessionIds: Set<string>,
  opts: DeleteSessionOptions,
): Promise<Diagnostic | undefined> {
  let view = await orch.deleteSession(sessionId, opts);
  for (let attempt = 0; view.substrateUnreaped && attempt < REAP_RETRY_ATTEMPTS; attempt++) {
    await sleep(REAP_RETRY_BACKOFF_MS);
    view = await orch.deleteSession(sessionId);
  }
  if (!view.substrateUnreaped) {
    liveSessionIds.delete(sessionId);
    return undefined;
  }
  return diag(
    SUBSTRATE_UNREAPED_CODE,
    `session ${sessionId} could not be reclaimed: it was still standing after ${
      REAP_RETRY_ATTEMPTS + 1
    } teardown attempts${
      view.failureReason !== undefined ? ` (${view.failureReason})` : ""
    }. The run does not retry further — a wedged backend would stall every remaining scenario. remedy: once nothing else is running, reclaim the leftovers with \`attest prune\`.`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface OperationContext {
  orch: Orchestrator;
  sessionId: string;
  call: CallAddress;
  body: JsonObject | undefined;
  assert: readonly RunSpecAssertion[] | undefined;
  exports: Record<string, ExportSource> | undefined;
  exportedVars: Record<string, string>;
  privateVars: Map<string, string>;
  /** Layered last over exports so nothing a RunSpec exported can shadow them. */
  trustedVars: Record<string, string>;
}

interface OperationResult {
  operation: Operation;
  reason?: string;
}

/** `expr` is the substituted expression that was evaluated. */
interface CheckedAssertion {
  assertion: ComparisonAssertion;
  check: string;
  expr: string;
}

async function runOperation(ctx: OperationContext): Promise<OperationResult> {
  const { call } = ctx;

  const vars = { ...ctx.exportedVars, ...ctx.trustedVars };

  // A private value never reaches an assertion: the substituted expression is
  // recorded verbatim in the report's checks, which would publish it.
  for (const a of ctx.assert ?? []) {
    const name = assertionPlaceholder(a.expr);
    if (name !== undefined && ctx.privateVars.has(name)) {
      return failedOperation(
        call,
        `private export ${name} cannot be used in an assertion; private values are substituted into operation bodies only`,
        undefined,
        [],
      );
    }
  }

  let body: JsonObject;
  let recordSource: JsonObject;
  let privateInputs: string[];
  let assertions: CheckedAssertion[];
  try {
    const privateNames = [...bodyPlaceholders((ctx.body ?? {}) as JsonValue)].filter((name) =>
      ctx.privateVars.has(name),
    );
    const privateValues = privateNames.map((name) => ctx.privateVars.get(name) as string);
    privateInputs = [...new Set(privateValues)];
    // The wire copy carries the private values; the record copy carries a
    // `<private:NAME>` marker in their place.
    const wireVars = {
      ...ctx.exportedVars,
      ...Object.fromEntries(privateNames.map((name, i) => [name, privateValues[i] as string])),
      ...ctx.trustedVars,
    };
    const recordVars = {
      ...ctx.exportedVars,
      ...Object.fromEntries(privateNames.map((name) => [name, `<private:${name}>`])),
      ...ctx.trustedVars,
    };
    body =
      ctx.body === undefined ? {} : (substituteBody(ctx.body as JsonValue, wireVars) as JsonObject);
    recordSource =
      ctx.body === undefined
        ? {}
        : (substituteBody(ctx.body as JsonValue, recordVars) as JsonObject);
    assertions = (ctx.assert ?? []).map((a) => {
      const expr = substituteAssertionExpr(a.expr, vars);
      return { assertion: parseComparisonAssertion(expr), check: a.check, expr };
    });
  } catch (e) {
    const reason =
      e instanceof SubstitutionError
        ? `substitution: ${e.message}`
        : e instanceof AssertionParseError
          ? `assertion parse: ${e.message}`
          : `pre-dispatch failure: ${(e as Error).message}`;
    return failedOperation(call, reason, undefined, []);
  }

  // Only for steps that authored a body: recording the synthesized `{}` would
  // put a request claim on bodiless calls.
  const recordedBody =
    ctx.body === undefined ? undefined : (redactRecordedBody(recordSource) as JsonObject);

  let envelope: RuntimeEnvelope;
  let privateExports: Readonly<Record<string, string>> = {};
  try {
    envelope = await ctx.orch.invoke(ctx.sessionId, call, body, {
      ...(privateInputs.length > 0 ? { privateInputs } : {}),
      onPrivateExports: (exported) => {
        privateExports = exported;
      },
    });
  } catch (e) {
    // The orchestrator has already reaped an invalid session that rejects here.
    return failedOperation(
      call,
      `invoke rejected: ${(e as Error).message}`,
      undefined,
      [],
      recordedBody,
    );
  }

  const verdict = evaluateEnvelope(envelope, assertions);
  if (!verdict.ok) {
    return failedOperation(
      call,
      verdict.reason ?? "assertion failed",
      envelope,
      verdict.checks,
      recordedBody,
    );
  }

  if (ctx.exports && Object.keys(ctx.exports).length > 0) {
    if (envelope.status !== "completed") {
      return failedOperation(
        call,
        `cannot export from a non-completed envelope (status=${envelope.status})`,
        envelope,
        verdict.checks,
        recordedBody,
      );
    }
    for (const [name, source] of Object.entries(ctx.exports)) {
      if (typeof source !== "string") {
        // Own-property read: a key like `constructor` must not resolve to the
        // prototype's member.
        const value = Object.prototype.hasOwnProperty.call(privateExports, source.private)
          ? privateExports[source.private]
          : undefined;
        if (value === undefined) {
          return failedOperation(
            call,
            `export ${name}: the verb handed over no private value "${source.private}" (ctx.exportPrivate)`,
            envelope,
            verdict.checks,
            recordedBody,
          );
        }
        ctx.privateVars.set(name, value);
        delete ctx.exportedVars[name];
        continue;
      }
      const value = resolveExport(envelope as unknown as JsonValue, source);
      if (value === null) {
        return failedOperation(
          call,
          `export ${name} = ${source}: path did not resolve to a scalar in the envelope`,
          envelope,
          verdict.checks,
          recordedBody,
        );
      }
      ctx.exportedVars[name] = value;
      ctx.privateVars.delete(name);
    }
  }

  return {
    operation: {
      call,
      status: "passed",
      durationMs: envelope.timing.durationMs,
      ...(recordedBody !== undefined ? { body: recordedBody } : {}),
      diagnostics: envelope.diagnostics,
      evidence: envelope.evidence,
      envelope,
      checks: verdict.checks,
    },
  };
}

interface EnvelopeVerdict {
  ok: boolean;
  reason?: string;
  /** In evaluation order. Fail-fast: a failed check is always last. */
  checks: CheckResult[];
}

/** `undefined` (the selector did not resolve) records as null. */
function capActual(value: JsonValue | undefined): JsonValue | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  if (text.length <= ACTUAL_JSON_CHAR_CAP) return value;
  return `${text.slice(0, ACTUAL_JSON_CHAR_CAP)}… [actual truncated: ${text.length} chars serialized, capped at ${ACTUAL_JSON_CHAR_CAP}]`;
}

/**
 * With no assertions, the implicit gate is `status == "completed"`. With
 * assertions, they alone decide, so a negative-path check can assert against a
 * failed envelope. Evaluation is fail-fast: checks after the first failure are
 * not evaluated or recorded. `actual` is recorded on a failed check only.
 */
function evaluateEnvelope(
  envelope: RuntimeEnvelope,
  assertions: readonly CheckedAssertion[],
): EnvelopeVerdict {
  if (assertions.length === 0) {
    if (envelope.status === "completed") {
      return {
        ok: true,
        checks: [{ check: IMPLICIT_COMPLETION_CHECK, expr: null, outcome: "passed", actual: null }],
      };
    }
    const detail = envelope.diagnostics[0]?.message;
    return {
      ok: false,
      reason: `verb did not complete (status=${envelope.status})${detail ? `: ${detail}` : ""}`,
      checks: [
        {
          check: IMPLICIT_COMPLETION_CHECK,
          expr: null,
          outcome: "failed",
          actual: capActual(envelope.status),
        },
      ],
    };
  }
  const root = envelope as unknown as JsonValue;
  const checks: CheckResult[] = [];
  for (const { assertion, check, expr } of assertions) {
    const result = evaluateComparison(root, assertion);
    if (result.ok) {
      checks.push({ check, expr, outcome: "passed", actual: null });
      continue;
    }
    checks.push({ check, expr, outcome: "failed", actual: capActual(result.actual) });
    return { ok: false, reason: `${check}: ${result.reason}`, checks };
  }
  return { ok: true, checks };
}

/** Preserves first-seen instance order and intra-instance step order. */
function groupByInstance(plans: readonly ExpandedRunPlan[]): Map<string, ExpandedRunPlan[]> {
  const groups = new Map<string, ExpandedRunPlan[]>();
  for (const plan of plans) {
    const existing = groups.get(plan.scenarioInstanceId);
    if (existing) existing.push(plan);
    else groups.set(plan.scenarioInstanceId, [plan]);
  }
  return groups;
}

function provisionDiagnosticsOf(orch: Orchestrator, sessionIds: Iterable<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const sid of sessionIds) {
    out.push(...(orch.getSession(sid)?.provisionDiagnostics ?? []));
  }
  return out;
}

function aggregateSessionStatus(orch: Orchestrator, sessionIds: string[]): RuntimeEnvelopeStatus {
  for (const sid of sessionIds) {
    if (orch.getSession(sid)?.status !== "ended") return "failed";
  }
  return "completed";
}

function skippedOperation(call: CallAddress): Operation {
  return { call, status: "skipped", durationMs: 0, diagnostics: [], evidence: [], checks: [] };
}

function failedOperation(
  call: CallAddress,
  reason: string,
  envelope: RuntimeEnvelope | undefined,
  checks: CheckResult[],
  /** Absent for failures before substitution. */
  body?: JsonObject,
): OperationResult {
  const operation: Operation = {
    call,
    status: "failed",
    durationMs: envelope?.timing.durationMs ?? 0,
    ...(body !== undefined ? { body } : {}),
    diagnostics: envelope
      ? [...envelope.diagnostics, diag("attest.runner.step-failed", reason)]
      : [diag("attest.runner.step-failed", reason)],
    evidence: envelope?.evidence ?? [],
    ...(envelope ? { envelope } : {}),
    checks,
  };
  return { operation, reason };
}

function diag(code: string, message: string): Diagnostic {
  return { severity: "error", code, message };
}

function installSignals(opts: RunnerOptions, cleanup: () => Promise<void>): () => void {
  if (opts.installSignalHandlers !== true) return () => {};
  const register = opts.registerSignalHandler ?? defaultRegisterSignalHandler;
  return register(cleanup);
}

/**
 * Runs the cleanup once, then exits 130 (the conventional SIGINT code). The
 * guard stops a second Ctrl-C re-entering cleanup; the exit stops the walk
 * continuing through the remaining scenarios.
 */
function defaultRegisterSignalHandler(cleanup: () => Promise<void>): () => void {
  let ran = false;
  const handler = (): void => {
    if (ran) return;
    ran = true;
    void cleanup().finally(() => process.exit(130));
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

/**
 * One browser session of a scenario instance (ADR-009 D9). A persona on one
 * device is a single seat named after itself, so journals and evidence folders
 * of every run without journeys are unchanged. A persona that uses two devices
 * gets a seat per device, `persona@device`: separate browsers, separate cookies.
 */
interface Seat {
  /** The evidence folder and the key of the session maps. */
  key: string;
  persona: string;
  device: DeviceProfileName | undefined;
}

/** A step-named device beats a pin (S9, ADR-009 section 0); a pin beats the instance device. */
function planDeviceOf(
  plan: Pick<ExpandedRunPlan, "seatDevice" | "sessionDevice" | "device">,
): DeviceProfileName | undefined {
  return plan.seatDevice ?? plan.sessionDevice ?? plan.device;
}

function seatsOf(plans: readonly ExpandedRunPlan[]): {
  seats: Seat[];
  seatOf: (plan: ExpandedRunPlan) => Seat;
} {
  const devicesByPersona = new Map<string, Set<DeviceProfileName | undefined>>();
  for (const plan of plans) {
    const devices = devicesByPersona.get(plan.persona) ?? new Set();
    devices.add(planDeviceOf(plan));
    devicesByPersona.set(plan.persona, devices);
  }
  const seatKey = (persona: string, device: DeviceProfileName | undefined): string =>
    (devicesByPersona.get(persona)?.size ?? 1) > 1 && device !== undefined
      ? `${persona}@${device}`
      : persona;
  const byKey = new Map<string, Seat>();
  for (const plan of plans) {
    const device = planDeviceOf(plan);
    const key = seatKey(plan.persona, device);
    if (!byKey.has(key)) byKey.set(key, { key, persona: plan.persona, device });
  }
  return {
    seats: [...byKey.values()],
    seatOf: (plan) => {
      const seat = byKey.get(seatKey(plan.persona, planDeviceOf(plan)));
      if (seat === undefined) throw new Error(`no seat for plan "${plan.plan.planId}"`);
      return seat;
    },
  };
}

/** `device` and `seat` ride events only when a device is in play; `seat` only when it differs from the persona. */
function seatFields(seat: Seat): { device?: DeviceProfileName; seat?: string } {
  return {
    ...(seat.device !== undefined ? { device: seat.device } : {}),
    ...(seat.key !== seat.persona ? { seat: seat.key } : {}),
  };
}
