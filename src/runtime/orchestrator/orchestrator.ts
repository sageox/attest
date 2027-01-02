// The orchestrator is an in-process API, not an HTTP server.
//
// Invariants:
//   - A session's `pending` record is attached to its run before the admission
//     wait, so a member that never admits is still a `failed` scenario at
//     finalize.
//   - Caller-asserted outcomes (ADR-003) stay separate from session lifecycle
//     status: a session can end cleanly while its scenario failed.
//   - A session whose daemon went invalid is torn down and never reused.

import { randomBytes } from "node:crypto";
import { AttestError, offense } from "../../app/errors.js";
import type { DeviceProfileName } from "../../contracts/device-profile.js";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import type { JsonObject } from "../../contracts/json.js";
import type { ScenarioOutcome } from "../../contracts/report.js";
import type { CallAddress } from "../../contracts/run-spec.js";
import type { RuntimeEnvelope } from "../../contracts/runtime-envelope.js";
import type {
  DaemonArtifact,
  DaemonClient,
  InvokeOptions,
  ScreencastFrame,
  VerbInventoryEntry,
} from "../daemon.js";
import type { ExecutorPackage } from "../executor-packages.js";
import { contradictoryNetworkPostureMessage } from "../network-posture.js";
import { createSecretRedactor } from "../redaction.js";
import type { SessionFile } from "../session-files.js";
import {
  type BackendCapabilities,
  type ProvisionedSession,
  type SessionProvider,
  type SessionSpec,
  allowAllHostsEnforcementGapMessage,
  backendCapabilitiesOf,
  executorPackagesGapMessage,
  isRetryableBootFailure,
  networkEnforcementGapMessage,
  realBrowserGapMessage,
} from "./provider.js";
import {
  type AdmitResult,
  type PoolClock,
  type PoolScheduler,
  SessionPool,
} from "./session-pool.js";

// The sweep always runs; only its interval is configurable (ADR-003).
const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;

// Must `unref()`: a background sweep must never keep the process alive.
const realOrchestratorScheduler: PoolScheduler = {
  schedule(delayMs, fn) {
    const handle = setTimeout(fn, delayMs);
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};

export type RunStatus = "running" | "finalized" | "aborted";

/** Caller-asserted run verdict (ADR-003), separate from session status. */
export type RunFinalizeStatus = "passed" | "failed" | "mixed" | "aborted";

/**
 * `ending` is a non-terminal state held while a provider teardown is in
 * flight, so a concurrent `finalizeRun` cannot lock in a verdict before a
 * teardown failure flips the session to `failed`.
 */
export type SessionStatus = "pending" | "starting" | "active" | "ending" | "ended" | "failed";

export interface RunSummary {
  scenarios: { total: number; cleanlyEnded: number; failed: number };
  durationMs: number;
}

export interface RunView {
  runId: string;
  status: RunStatus;
  createdAt: string;
  endedAt?: string;
  features?: string[];
  reason?: string;
  sessionIds: string[];
  finalizeStatus?: RunFinalizeStatus;
  finalizeReason?: string;
  summary?: RunSummary;
}

export interface SessionView {
  sessionId: string;
  status: SessionStatus;
  persona: string;
  baseUrl: string;
  runId?: string;
  scenarioInstanceId?: string;
  scenarioName?: string;
  feature?: string;
  /** Caller-asserted scenario verdict, set on delete. */
  scenarioOutcome?: ScenarioOutcome;
  scenarioOutcomeReason?: string;
  /** When the session was requested; it may then wait in the pool queue. */
  createdAt: string;
  /**
   * When the pool admitted the session and it began running. Absent while
   * queued, and for a session that never started.
   */
  startedAt?: string;
  endedAt?: string;
  failureReason?: string;
  /**
   * True when a provisioned substrate has not been reclaimed, for example after
   * a teardown that threw. A caller deciding whether to re-issue the delete
   * reads this instead of parsing {@link failureReason}.
   */
  substrateUnreaped: boolean;
  /**
   * Facts recorded while provisioning: the adapter's, plus
   * `attest.session.boot-retried` when a failed boot was retried. Present only
   * when there are any.
   */
  provisionDiagnostics?: Diagnostic[];
  /**
   * The browser this session actually stood up, read from the daemon's health
   * at provision and never inferred from the request. Present only for sessions
   * that provisioned.
   */
  browser?: { mode: "real" | "simulated" };
  /**
   * The substrate release the adapter reported: `null` when the substrate
   * answered "unknown", absent when the backend has no such concept.
   */
  baseRelease?: string | null;
}

/** Pool utilization for the dashboard. Durations are milliseconds. */
export interface PoolUtilization {
  cap: number;
  active: number;
  queued: number;
  /** Slots every queued member needs; a queued gang of 3 counts as 3. */
  queuedSlots: number;
  gangsQueued: number;
  /** How long the FIFO head has waited for a slot. */
  oldestWaitMs: number;
  queueWaitWarnMs: number;
  /** True when the head has waited past `queueWaitWarnMs`. */
  queueWaitExceeded: boolean;
  /** Hold time of the longest slot-holding session, from slot acquisition. */
  longestHeldMs: number;
  /** That session's id, or null when none holds a slot. */
  longestHeldSessionId: string | null;
  slotHeldWarnMs: number;
  /** True when some live session has held its slot past `slotHeldWarnMs`. */
  slotHeldExceeded: boolean;
}

// `pending` is excluded: a queued session holds no slot, and counting it here
// would report a stuck queue a second time as a runaway session.
const SLOT_HOLDING_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  "starting",
  "active",
  "ending",
]);

export interface OrchestratorSnapshot {
  pool: PoolUtilization;
  runs: RunView[];
  sessions: SessionView[];
}

export interface RequestSessionOptions {
  persona: string;
  baseUrl: string;
  /** When set, the session is attached to this run before the admission wait. */
  runId?: string;
  /** Number of personas in this session's scenario. */
  gangSize?: number;
  /** Gang rendezvous key; required when gangSize > 1. */
  scenarioInstanceId?: string;
  scenarioName?: string;
  feature?: string;
  /** The device profile this session's scenario instance runs on (`browser.runOn`). */
  device?: DeviceProfileName;
  /** Plain (non-sensitive) env values forwarded to the session. */
  env?: Record<string, string>;
  /** Approved secret names; the adapter resolves them (ADR-004 decision 5). */
  secretNames?: readonly string[];
  /** Hosts the session may reach. Omitted means no network access on a backend
   *  that enforces the allowlist (ADR-004 decision 6). */
  allowHosts?: readonly string[];
  /** Grant unrestricted egress ({@link SessionSpec.allowAllHosts}). Refused
   *  against a backend that does not declare `enforcesNetworkAllowlist`. */
  allowAllHosts?: true;
  /** Ask for a browser ({@link SessionSpec.browser}). Refused against a
   *  backend that does not declare `supportsRealBrowser`. */
  browser?: { mode: "real" | "render" };
  /** The core-resolved file list the session needs (ADR-004 decision 3). Omitted means empty. */
  files?: readonly SessionFile[];
  /** Declared executor packages ({@link SessionSpec.executorPackages}). Refused
   *  against a backend that does not declare `supportsExecutorPackages`. */
  executorPackages?: readonly ExecutorPackage[];
  /** Cancels the admission wait. */
  signal?: AbortSignal;
}

export type RequestSessionOutcome =
  | { ok: true; sessionId: string; session: SessionView }
  | { ok: false; sessionId: string; code: string; reason: string };

export interface DeleteSessionOptions {
  /** Caller-asserted scenario verdict (ADR-003). */
  outcome?: ScenarioOutcome;
  reason?: string;
}

export interface FinalizeRunOptions {
  /** Caller-asserted run verdict; derived when omitted. */
  status?: RunFinalizeStatus;
  reason?: string;
}

export type FinalizeRunOutcome =
  | { ok: true; run: RunView }
  | { ok: false; code: string; reason: string; sessionIds?: string[] };

interface RunRecord {
  runId: string;
  status: RunStatus;
  createdAtMs: number;
  endedAtMs?: number;
  features?: string[];
  reason?: string;
  sessionIds: string[];
  finalizeStatus?: RunFinalizeStatus;
  finalizeReason?: string;
  summary?: RunSummary;
}

interface SessionRecord {
  preparationFailure?: string;
  sessionId: string;
  status: SessionStatus;
  persona: string;
  baseUrl: string;
  runId?: string;
  scenarioInstanceId?: string;
  scenarioName?: string;
  feature?: string;
  scenarioOutcome?: ScenarioOutcome;
  scenarioOutcomeReason?: string;
  createdAtMs: number;
  endedAtMs?: number;
  failureReason?: string;
  // Kept after teardown so artifacts and inventory stay readable. Undefined
  // until provisioned.
  provisioned?: ProvisionedSession;
  // Retained so a teardown failure is redacted with the same channels as a
  // provision failure. Set whenever `provisioned` is.
  spec?: SessionSpec;
  // Set only once the provider teardown has succeeded. A teardown that threw
  // reaped nothing, so it must stay retryable or the substrate leaks.
  tornDown: boolean;
  // A concurrent delete joins this instead of starting a second teardown
  // against the same substrate handle.
  teardownInFlight?: Promise<string | undefined>;
  // When the pool admitted this session. The slot-held watchdog measures from
  // here so queue time is not charged to the session.
  slotAcquiredAtMs?: number;
  // When the session passed every pre-provision guard. Unlike
  // `slotAcquiredAtMs`, never set for a session that took a slot only to
  // return it.
  startedAtMs?: number;
  // A double release would let another caller exceed the cap.
  slotReleased: boolean;
  // Set when the daemon went invalid; subsequent invokes reject with it.
  invalid?: Diagnostic;
  provisionDiagnostics?: Diagnostic[];
  browser?: { mode: "real" | "simulated" };
  baseRelease?: string | null;
}

const RUN_ID_PREFIX = "run_";
const SESSION_ID_PREFIX = "sid_";
// Wide enough that mintId almost never re-rolls, even under a frozen test
// clock.
const ID_RANDOM_BYTES = 8;

export interface OrchestratorOptions {
  /** The backend adapter that stands up sessions. */
  provider: SessionProvider;
  /** A default pool on real time is created when omitted. */
  pool?: SessionPool;
  /** Wall-clock for run and session timestamps. */
  clock?: PoolClock;
  /** Timer source for the assembly-timeout watchdog. Defaults to an `unref()`-ed timer. */
  scheduler?: PoolScheduler;
  /** Watchdog interval in milliseconds. The sweep is always on (ADR-003). */
  watchdogIntervalMs?: number;
}

export class Orchestrator {
  private readonly provider: SessionProvider;
  private readonly pool: SessionPool;
  private readonly clock: PoolClock;
  private readonly runs = new Map<string, RunRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly scheduler: PoolScheduler;
  private readonly watchdogIntervalMs: number;
  private watchdogCancel: (() => void) | null = null;

  constructor(options: OrchestratorOptions) {
    this.provider = options.provider;
    this.pool = options.pool ?? new SessionPool();
    this.clock = options.clock ?? { now: () => Date.now() };
    this.scheduler = options.scheduler ?? realOrchestratorScheduler;
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.startWatchdog();
  }

  /** The admission pool, for reading watchdog metrics. */
  sessionPool(): SessionPool {
    return this.pool;
  }

  /** What the configured backend declared it can enforce, with the fail-closed default. */
  backendCapabilities(): BackendCapabilities {
    return backendCapabilitiesOf(this.provider);
  }

  // Required for finalize liveness: the pool's pump only reaps the FIFO head,
  // so a partially assembled non-head gang is reaped only by this sweep.
  // Without it those `pending` members pin their run's finalize until the
  // longer per-member queue timeout.
  private startWatchdog(): void {
    const tick = (): void => {
      this.pool.sweepStalledGangs();
      this.watchdogCancel = this.scheduler.schedule(this.watchdogIntervalMs, tick);
    };
    this.watchdogCancel = this.scheduler.schedule(this.watchdogIntervalMs, tick);
  }

  /** Stop the watchdog. The default timer is `unref()`-ed, so calling this is
   *  optional. */
  dispose(): void {
    if (this.watchdogCancel) {
      this.watchdogCancel();
      this.watchdogCancel = null;
    }
  }

  createRun(opts: { features?: string[]; reason?: string } = {}): RunView {
    const runId = this.mintId(RUN_ID_PREFIX, this.runs);
    const record: RunRecord = {
      runId,
      status: "running",
      createdAtMs: this.clock.now(),
      sessionIds: [],
    };
    if (opts.features !== undefined) record.features = [...opts.features];
    if (opts.reason !== undefined) record.reason = opts.reason;
    this.runs.set(runId, record);
    return runView(record);
  }

  getRun(runId: string): RunView | undefined {
    const record = this.runs.get(runId);
    return record ? runView(record) : undefined;
  }

  /**
   * Finalize a run with a caller-asserted verdict (ADR-003). Refuses with
   * `SESSIONS_NOT_TERMINAL` while any session is not terminal. A derived
   * verdict folds in each session's caller-asserted `scenarioOutcome`.
   */
  finalizeRun(runId: string, opts: FinalizeRunOptions = {}): FinalizeRunOutcome {
    const record = this.requireRun(runId);
    if (record.status === "finalized") {
      return { ok: true, run: runView(record) };
    }
    if (record.status === "aborted") {
      return {
        ok: false,
        code: "RUN_ALREADY_ABORTED",
        reason: `run ${runId} was aborted; cannot finalize`,
      };
    }
    const blocking = record.sessionIds.filter((sid) => {
      const s = this.sessions.get(sid);
      return s !== undefined && s.status !== "ended" && s.status !== "failed";
    });
    if (blocking.length > 0) {
      return {
        ok: false,
        code: "SESSIONS_NOT_TERMINAL",
        reason: `run ${runId} has ${blocking.length} non-terminal session(s); finalize blocked`,
        sessionIds: blocking,
      };
    }
    record.endedAtMs = this.clock.now();
    record.status = "finalized";
    record.finalizeStatus = opts.status ?? this.deriveFinalizeStatus(record);
    if (opts.reason !== undefined) record.finalizeReason = opts.reason;
    record.summary = this.computeRunSummary(record);
    return { ok: true, run: runView(record) };
  }

  /** Abort a run. Sessions are not torn down here; the run just stops
   *  accepting new sessions. */
  abortRun(runId: string, opts: { reason?: string } = {}): RunView {
    const record = this.requireRun(runId);
    if (record.status === "aborted") return runView(record);
    if (record.status === "finalized") {
      throw AttestError.of(
        offense(
          "attest.orchestrator.run-already-finalized",
          `run ${runId} is already finalized; cannot abort`,
          runId,
        ),
      );
    }
    record.status = "aborted";
    record.endedAtMs = this.clock.now();
    record.finalizeStatus = "aborted";
    if (opts.reason !== undefined) record.finalizeReason = opts.reason;
    return runView(record);
  }

  // `passed` requires at least one session, every session ended cleanly, and an
  // explicit `passed` or `skipped` verdict on each. A run that attached nothing,
  // or a session with no verdict or `unknown`, was never verified, so the
  // derivation is `failed` rather than a false green (ADR-003).
  private deriveFinalizeStatus(record: RunRecord): RunFinalizeStatus {
    if (record.sessionIds.length === 0) return "failed";
    for (const sid of record.sessionIds) {
      const s = this.sessions.get(sid);
      if (!s) return "failed";
      if (s.status !== "ended") return "failed";
      if (s.scenarioOutcome === "failed") return "failed";
      if (s.scenarioOutcome === undefined || s.scenarioOutcome === "unknown") return "failed";
    }
    return "passed";
  }

  private computeRunSummary(record: RunRecord): RunSummary {
    let total = 0;
    let cleanlyEnded = 0;
    let failed = 0;
    for (const sid of record.sessionIds) {
      total += 1;
      const s = this.sessions.get(sid);
      if (!s || s.status === "failed") failed += 1;
      else if (s.status === "ended") cleanlyEnded += 1;
      else failed += 1; // defensive — finalize precondition is "all terminal"
    }
    const durationMs = (record.endedAtMs ?? this.clock.now()) - record.createdAtMs;
    return { scenarios: { total, cleanlyEnded, failed }, durationMs };
  }

  /** Request one session. A single session is a gang of one. */
  async requestSession(opts: RequestSessionOptions): Promise<RequestSessionOutcome> {
    const sessionId = this.mintId(SESSION_ID_PREFIX, this.sessions);

    // Without a shared key each member would form its own 1-of-N gang that can
    // never assemble and head-blocks the queue for the whole assembly window.
    if ((opts.gangSize ?? 1) > 1 && opts.scenarioInstanceId === undefined) {
      return {
        ok: false,
        sessionId,
        code: "INVALID_GANG_REQUEST",
        reason: "scenarioInstanceId is required when gangSize > 1 (the gang rendezvous key)",
      };
    }

    // Only a programmatic caller can declare both postures, and no posture may
    // be chosen for it.
    if (opts.allowAllHosts === true && (opts.allowHosts?.length ?? 0) > 0) {
      return {
        ok: false,
        sessionId,
        code: "INVALID_NETWORK_REQUEST",
        reason: contradictoryNetworkPostureMessage(opts.allowHosts ?? []),
      };
    }

    // Refuse rather than provision with unrestricted egress under a report that
    // lists the declared hosts (ADR-004 decision 6). Checked before admission so
    // a misconfigured run takes no pool slot.
    if (
      (opts.allowHosts?.length ?? 0) > 0 &&
      !backendCapabilitiesOf(this.provider).enforcesNetworkAllowlist
    ) {
      return {
        ok: false,
        sessionId,
        code: "BACKEND_CANNOT_ENFORCE_ALLOWLIST",
        reason: networkEnforcementGapMessage(opts.allowHosts ?? []),
      };
    }

    // The report records the grant as enforced, which a backend that enforces
    // nothing cannot claim.
    if (
      opts.allowAllHosts === true &&
      !backendCapabilitiesOf(this.provider).enforcesNetworkAllowlist
    ) {
      return {
        ok: false,
        sessionId,
        code: "BACKEND_CANNOT_ENFORCE_ALLOWLIST",
        reason: allowAllHostsEnforcementGapMessage(),
      };
    }

    // A real-mode request against a backend with only the dry-run stub would
    // report scenarios green while simulating.
    if (opts.browser !== undefined && !backendCapabilitiesOf(this.provider).supportsRealBrowser) {
      return {
        ok: false,
        sessionId,
        code: "BACKEND_CANNOT_LAUNCH_REAL_BROWSER",
        reason: realBrowserGapMessage(this.provider.name),
      };
    }

    if (
      opts.executorPackages !== undefined &&
      opts.executorPackages.length > 0 &&
      !backendCapabilitiesOf(this.provider).supportsExecutorPackages
    ) {
      return {
        ok: false,
        sessionId,
        code: "BACKEND_CANNOT_STAGE_EXECUTOR_PACKAGES",
        reason: executorPackagesGapMessage(
          opts.executorPackages.map((pkg) => pkg.name),
          this.provider.name,
        ),
      };
    }

    if (
      opts.files?.some((file) => file.role === "fixture") &&
      !backendCapabilitiesOf(this.provider).supportsSessionFixtures
    ) {
      return {
        ok: false,
        sessionId,
        code: "BACKEND_CANNOT_STAGE_FIXTURES",
        reason: `backend ${this.provider.name ?? "unnamed"} does not support read-only session fixtures`,
      };
    }

    if (opts.runId !== undefined) {
      const run = this.runs.get(opts.runId);
      if (run === undefined) {
        return {
          ok: false,
          sessionId,
          code: "RUN_NOT_FOUND",
          reason: `runId ${opts.runId} does not exist`,
        };
      }
      if (run.status !== "running") {
        return {
          ok: false,
          sessionId,
          code: "RUN_NOT_ACCEPTING",
          reason: `run ${opts.runId} is not accepting sessions (status=${run.status})`,
        };
      }
    }

    const record: SessionRecord = {
      sessionId,
      status: "pending",
      persona: opts.persona,
      baseUrl: opts.baseUrl,
      createdAtMs: this.clock.now(),
      tornDown: false,
      slotReleased: false,
    };
    if (opts.runId !== undefined) record.runId = opts.runId;
    if (opts.scenarioInstanceId !== undefined) record.scenarioInstanceId = opts.scenarioInstanceId;
    if (opts.scenarioName !== undefined) record.scenarioName = opts.scenarioName;
    if (opts.feature !== undefined) record.feature = opts.feature;
    this.sessions.set(sessionId, record);

    // Attach to the run before the slot wait, so a session that never gets a
    // slot is still counted as a failed scenario at finalize.
    if (opts.runId !== undefined) this.runs.get(opts.runId)?.sessionIds.push(sessionId);

    const admitOpts: Parameters<SessionPool["admit"]>[0] = {
      sessionId,
      gangSize: opts.gangSize ?? 1,
    };
    if (opts.scenarioInstanceId !== undefined) admitOpts.gangId = opts.scenarioInstanceId;
    if (opts.signal !== undefined) admitOpts.signal = opts.signal;

    const admitted = await this.pool.admit(admitOpts);
    if (!admitted.ok) {
      record.slotReleased = true;
      // A concurrent delete may have moved the record to `ended` while queued.
      if (record.status === "pending") {
        record.status = "failed";
        record.endedAtMs = this.clock.now();
        record.failureReason = `did not admit a session slot (${admitted.reason}): ${admitted.message}`;
      }
      return {
        ok: false,
        sessionId,
        code: mapAdmitFailure(admitted.reason),
        reason: admitted.message,
      };
    }

    // Stamped before the delete race below, so a session that takes a slot and
    // immediately returns it is still measured from acquisition.
    record.slotAcquiredAtMs = this.clock.now();

    // A concurrent delete may have ended this record while queued; return the
    // slot so a deleted session cannot be provisioned.
    if (record.status !== "pending") {
      this.releaseSlotOnce(record);
      return { ok: true, sessionId, session: sessionView(record) };
    }

    // Recheck after the await: admission removes the member's abort listener, so
    // an abort or a run closed while queued is only visible here.
    const requestAborted = opts.signal?.aborted === true;
    const runClosedBeforeProvision =
      record.runId !== undefined && this.runs.get(record.runId)?.status !== "running";
    if (requestAborted || runClosedBeforeProvision) {
      record.status = "failed";
      record.endedAtMs = this.clock.now();
      record.failureReason = requestAborted
        ? "request aborted before the session started"
        : `run ${record.runId} closed before the session started`;
      this.releaseSlotOnce(record);
      return {
        ok: false,
        sessionId,
        code: requestAborted ? "REQUEST_ABORTED" : "RUN_CLOSED",
        reason: record.failureReason,
      };
    }
    record.status = "starting";
    record.startedAtMs = this.clock.now();

    // A provision failure fails this member and releases this slot only; gang
    // all-or-nothing covers admission, not bootstrap.
    let provisioned: ProvisionedSession;
    const spec = this.sessionSpec(record, opts);
    // Retained before provision: a provider that throws mid-standup may still
    // have left something to tear down, and teardown reasons are redacted
    // against this spec.
    record.spec = spec;
    try {
      provisioned = await this.provisionWithBootRetry(record, spec, opts.signal);
    } catch (e) {
      const failureReason = adapterFailureReason(e, spec, "provisioning");
      this.releaseSlotOnce(record);
      // A concurrent delete may have moved the record to `ended` while provision
      // was in flight; overwriting that with `failed` would flip the
      // caller-asserted verdict at finalize.
      if (record.status !== "starting") {
        return { ok: true, sessionId, session: sessionView(record) };
      }
      record.status = "failed";
      record.endedAtMs = this.clock.now();
      record.failureReason = failureReason;
      return {
        ok: false,
        sessionId,
        code: "SESSION_PROVISION_FAILED",
        reason: failureReason,
      };
    }

    if (provisioned.diagnostics !== undefined && provisioned.diagnostics.length > 0) {
      // Appended: a retried boot has already recorded its diagnostic here.
      record.provisionDiagnostics = [
        ...(record.provisionDiagnostics ?? []),
        ...provisioned.diagnostics,
      ];
    }
    // Read from the daemon's health, never from the request, so "real" in a
    // report is a claim about the session.
    record.browser = { mode: provisioned.client.health().browser.mode };
    if (provisioned.baseRelease !== undefined) record.baseRelease = provisioned.baseRelease;

    // A concurrent delete or a run closed during provisioning strands the
    // just-provisioned session, so tear it down and release the slot.
    const runClosed =
      record.runId !== undefined && this.runs.get(record.runId)?.status !== "running";
    if (record.status !== "starting" || runClosed) {
      // Retain the handle before the teardown runs: `deleteSession`'s retry and
      // `substrateUnreaped` both key off `record.provisioned`, so a failed
      // teardown here stays visible and retryable.
      record.provisioned = provisioned;
      const teardownError = await this.teardownProvisioned(record);
      this.releaseSlotOnce(record);
      if (record.status === "starting") {
        record.status = "failed";
        record.endedAtMs = this.clock.now();
        record.failureReason =
          teardownError === undefined
            ? `run ${record.runId} closed before the session started`
            : `run ${record.runId} closed before the session started; teardown failed: ${teardownError}`;
        return { ok: false, sessionId, code: "RUN_CLOSED", reason: record.failureReason };
      }
      return { ok: true, sessionId, session: sessionView(record) };
    }

    record.provisioned = provisioned;
    record.status = "active";
    return { ok: true, sessionId, session: sessionView(record) };
  }

  /**
   * Delete a session with an optional caller-asserted scenario verdict, which
   * is stamped however the session ends (ADR-003). A queued session is
   * cancelled in the pool, so its gang can no longer start.
   */
  async deleteSession(sessionId: string, opts: DeleteSessionOptions = {}): Promise<SessionView> {
    const record = this.requireSession(sessionId);
    // Stamp the verdict first so it survives every terminal path. A new
    // `outcome` also resets the reason, so a stale failure reason cannot survive
    // a correction to `passed`; a reason-only update keeps the outcome.
    if (opts.outcome !== undefined) {
      record.scenarioOutcome = opts.outcome;
      record.scenarioOutcomeReason = opts.reason;
    } else if (opts.reason !== undefined) {
      record.scenarioOutcomeReason = opts.reason;
    }

    // `ending` means an earlier delete's teardown is in flight; a second delete
    // must not restart it.
    if (record.status === "ended" || record.status === "failed" || record.status === "ending") {
      // Idempotent, except while the substrate is still standing after a
      // teardown that threw: retry the reap. The settled verdict is not rewritten
      // by a later successful reap.
      if (record.status !== "ending" && record.provisioned && !record.tornDown) {
        const teardownError = await this.teardownProvisioned(record);
        if (teardownError !== undefined) record.failureReason = `teardown failed: ${teardownError}`;
      }
      return sessionView(record);
    }

    if (record.status === "pending") {
      // The awaiting requestSession sees `status !== pending` and returns
      // without a slot.
      record.status = "ended";
      record.endedAtMs = this.clock.now();
      this.pool.cancelMember(sessionId);
      return sessionView(record);
    }

    if (record.status === "starting" && !record.provisioned) {
      // Provision is still in flight. Do not tear down or release the slot
      // here: releasing now would let a queued gang provision while this
      // provision is still running, exceeding the cap. requestSession's
      // post-provision guard does the single teardown and release.
      record.status = "ended";
      record.endedAtMs = this.clock.now();
      return sessionView(record);
    }
    if (record.provisioned) {
      // Hold the record at `ending` across the await so a concurrent
      // finalizeRun cannot pass the run before a teardown failure flips this
      // session to `failed`.
      record.status = "ending";
      const teardownError = await this.teardownProvisioned(record);
      record.endedAtMs = this.clock.now();
      if (teardownError !== undefined) {
        // A teardown that threw is not a clean lifecycle, so the session is
        // `failed` and counts as a run failure. The caller-asserted verdict is
        // kept, and the slot is still released: the cap models live sessions.
        record.status = "failed";
        record.failureReason = `teardown failed: ${teardownError}`;
      } else {
        record.status = record.preparationFailure ? "failed" : "ended";
        if (record.preparationFailure) record.failureReason = record.preparationFailure;
      }
      this.releaseSlotOnce(record);
      return sessionView(record);
    }
    record.status = "ended";
    record.endedAtMs = this.clock.now();
    this.releaseSlotOnce(record);
    return sessionView(record);
  }

  getSession(sessionId: string): SessionView | undefined {
    const record = this.sessions.get(sessionId);
    return record ? sessionView(record) : undefined;
  }

  /**
   * Proxy one verb invocation to the session's daemon. A session whose daemon
   * reports `invalid` is torn down and its slot released; this invoke and every
   * later one reject.
   */
  async invoke(
    sessionId: string,
    address: CallAddress,
    body?: JsonObject,
    options?: InvokeOptions,
  ): Promise<RuntimeEnvelope> {
    const record = this.requireSession(sessionId);
    if (record.invalid) {
      throw new AttestError(
        [record.invalid],
        `session ${sessionId} is invalid and cannot accept invocations`,
      );
    }
    if (record.status !== "active" || !record.provisioned) {
      throw AttestError.of(
        offense(
          "attest.orchestrator.session-not-active",
          `session ${sessionId} is ${record.status} and cannot accept invocations`,
          sessionId,
        ),
      );
    }
    const client = record.provisioned.client;
    if (client.health().status === "invalid") {
      await this.invalidate(record, `session ${sessionId} daemon reported invalid before invoke`);
      const diagnostics = record.invalid ? [record.invalid] : [];
      throw new AttestError(
        diagnostics,
        `session ${sessionId} is invalid and cannot accept invocations`,
      );
    }
    let envelope: RuntimeEnvelope;
    try {
      envelope = await client.invoke(address, body, options);
    } catch (e) {
      // The client is adapter code with resolved credentials in scope, so its
      // message is redacted before it reaches `failureReason` or a step
      // diagnostic. Private inputs join the masking set: no spec channel knows
      // them.
      const reason = adapterFailureReason(e, record.spec, "invoke", options?.privateInputs);
      await this.invalidate(record, reason);
      // Throw the redacted reason, not the original: callers persist the
      // rejection, and nothing of the original (no `cause`, no stack) is carried
      // over, for the reason `redactAdapterError` documents.
      throw new AdapterInvokeError(reason);
    }
    // The daemon invalidates after responding: a timeout envelope ships while
    // the orphaned verb drains. Check here so the slot is reclaimed promptly.
    if (client.health().status === "invalid") {
      await this.invalidate(record, `session ${sessionId} daemon went invalid after invocation`);
    }
    return envelope;
  }

  inventory(sessionId: string): VerbInventoryEntry[] {
    const record = this.requireSession(sessionId);
    return record.provisioned ? record.provisioned.client.inventory() : [];
  }

  async prepareSessionForCollection(sessionId: string): Promise<{ diagnostics: Diagnostic[] }> {
    const record = this.requireSession(sessionId);
    if (!record.provisioned) return { diagnostics: [] };
    let result: { diagnostics: Diagnostic[] };
    try {
      result = await record.provisioned.client.prepareForCollection();
    } catch (error) {
      result = {
        diagnostics: [
          offense(
            "attest.session.prepare-failed",
            adapterFailureReason(error, record.spec, "prepare"),
            sessionId,
          ),
        ],
      };
    }
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    if (errors.length) record.preparationFailure = errors.map((d) => d.message).join("; ");
    return result;
  }

  /** List one session's artifacts. Read the bytes with
   *  {@link readSessionArtifact}. */
  sessionArtifacts(sessionId: string): DaemonArtifact[] {
    const record = this.requireSession(sessionId);
    return record.provisioned ? record.provisioned.client.artifacts() : [];
  }

  /**
   * Retrieve one artifact's bytes through the session's daemon connection. The
   * handle is kept after teardown, but a backend that reaps its storage on
   * teardown rejects here, so drain evidence during the session.
   */
  async readSessionArtifact(sessionId: string, artifactId: string): Promise<Uint8Array> {
    const record = this.requireSession(sessionId);
    if (!record.provisioned) {
      throw AttestError.of(
        offense(
          "attest.orchestrator.session-not-provisioned",
          `session ${sessionId} never provisioned, so it has no artifacts`,
          sessionId,
        ),
      );
    }
    return record.provisioned.client.readArtifact(artifactId);
  }

  /**
   * Open one session's live frame stream, or `null` when there is nothing to
   * watch. Does not throw for an unknown session: the caller is the dashboard,
   * and "no such session" is the same answer as "that session ended". Aborting
   * `signal` releases the substrate's stream.
   */
  async openSessionScreencast(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<AsyncIterable<ScreencastFrame> | null> {
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.status !== "active") return null;
    const client = record.provisioned?.client;
    if (client?.openScreencast === undefined) return null;
    return client.openScreencast(signal);
  }

  collectArtifacts(runId: string): { sessionId: string; artifacts: DaemonArtifact[] }[] {
    const record = this.requireRun(runId);
    return record.sessionIds.map((sid) => ({
      sessionId: sid,
      artifacts: this.sessions.get(sid)?.provisioned?.client.artifacts() ?? [],
    }));
  }

  /** Everything the dashboard polls. Side-effect free, so a poll loop cannot disturb a run. */
  snapshot(): OrchestratorSnapshot {
    const now = this.clock.now();
    const stats = this.pool.stats();
    const watchdog = this.pool.watchdogSnapshot(now);
    let longestHeldMs = 0;
    let longestHeldSessionId: string | null = null;
    for (const record of this.sessions.values()) {
      if (!SLOT_HOLDING_STATUSES.has(record.status)) continue;
      // Measured from slot acquisition: `createdAtMs` includes the queue wait,
      // which the queue watchdog already reports.
      const heldMs = now - (record.slotAcquiredAtMs ?? record.createdAtMs);
      if (heldMs > longestHeldMs) {
        longestHeldMs = heldMs;
        longestHeldSessionId = record.sessionId;
      }
    }
    return {
      pool: {
        cap: stats.cap,
        active: stats.active,
        queued: stats.queued,
        queuedSlots: watchdog.queuedSlots,
        gangsQueued: watchdog.gangsQueued,
        oldestWaitMs: watchdog.oldestWaitMs,
        queueWaitWarnMs: watchdog.queueWaitWarnMs,
        queueWaitExceeded: watchdog.queueWaitExceeded,
        longestHeldMs,
        longestHeldSessionId,
        slotHeldWarnMs: watchdog.slotHeldWarnMs,
        slotHeldExceeded: longestHeldMs > watchdog.slotHeldWarnMs,
      },
      runs: [...this.runs.values()].map(runView),
      sessions: [...this.sessions.values()].map(sessionView),
    };
  }

  private async invalidate(record: SessionRecord, reason: string): Promise<void> {
    if (record.invalid) return;
    record.invalid = offense(
      "attest.orchestrator.session-invalid",
      `session ${record.sessionId} was invalidated and torn down: ${reason}`,
      record.sessionId,
    );
    if (record.status !== "ended" && record.status !== "failed") {
      record.status = "failed";
      record.endedAtMs = this.clock.now();
      record.failureReason = reason;
    }
    if (record.provisioned) {
      const teardownError = await this.teardownProvisioned(record);
      // Append a teardown failure to the reason so it stays visible.
      if (teardownError !== undefined && record.status === "failed") {
        record.failureReason =
          record.failureReason !== undefined
            ? `${record.failureReason}; teardown failed: ${teardownError}`
            : `teardown failed: ${teardownError}`;
      }
    }
    this.releaseSlotOnce(record);
  }

  // Every teardown in this class goes through here. Returns the failure message
  // when the provider threw, and `undefined` on success or a no-op call; a
  // swallowed teardown failure is indistinguishable from a reaped substrate.
  private async teardownProvisioned(record: SessionRecord): Promise<string | undefined> {
    if (record.tornDown || !record.provisioned) return undefined;
    // A delete that arrives while one is running joins it.
    if (record.teardownInFlight !== undefined) return record.teardownInFlight;
    const attempt = this.runTeardown(record);
    record.teardownInFlight = attempt;
    try {
      return await attempt;
    } finally {
      record.teardownInFlight = undefined;
    }
  }

  private async runTeardown(record: SessionRecord): Promise<string | undefined> {
    const provisioned = record.provisioned;
    if (provisioned === undefined) return undefined;
    try {
      await provisioned.teardown(record.scenarioOutcome);
      // Set only after the provider returned: setting it first would make every
      // later teardown a no-op and turn a transient failure into a leak.
      record.tornDown = true;
      return undefined;
    } catch (e) {
      // The returned string is copied into `failureReason`, which reaches the
      // run report and the CLI, so it is redacted like a provision failure.
      return adapterFailureReason(e, record.spec, "teardown");
    }
  }

  private releaseSlotOnce(record: SessionRecord): void {
    if (record.slotReleased) return;
    record.slotReleased = true;
    this.pool.release();
  }

  // One retry, and only for a throw the adapter marked as a boot that died or
  // stalled: a refusal is deterministic, so a second attempt only doubles its
  // cost. No step can have been dispatched yet: `invoke` refuses a session
  // until provision returns, and a gang's steps wait for every member. The slot
  // is kept across the retry so another session cannot take it mid-boot. The
  // adapter reclaimed the failed attempt before throwing (the marker's
  // contract); a throwing provision leaves the orchestrator no handle to reap.
  private async provisionWithBootRetry(
    record: SessionRecord,
    spec: SessionSpec,
    signal: AbortSignal | undefined,
  ): Promise<ProvisionedSession> {
    try {
      return await this.provider.provision(spec);
    } catch (first) {
      // Read after the await: an abort, a closed run or a delete that landed
      // during the first boot means nobody wants the session any more.
      const stillWanted =
        record.status === "starting" &&
        signal?.aborted !== true &&
        (record.runId === undefined || this.runs.get(record.runId)?.status === "running");
      if (!isRetryableBootFailure(first) || !stillWanted) throw first;
      record.provisionDiagnostics = [
        {
          severity: "warning",
          code: "attest.session.boot-retried",
          // Redacted like a failure reason: it reaches the report the same way.
          message: `session ${record.sessionId} (${record.persona}) failed to boot and was retried once; first failure: ${adapterFailureReason(first, spec, "provisioning")}`,
          detail: { sessionId: record.sessionId, persona: record.persona },
        },
      ];
      return await this.provider.provision(spec);
    }
  }

  private sessionSpec(record: SessionRecord, opts: RequestSessionOptions): SessionSpec {
    const spec: SessionSpec = {
      sessionId: record.sessionId,
      persona: record.persona,
      baseUrl: record.baseUrl,
      // Always populated: an absent allowlist would leave each adapter to invent
      // its own default, and the contract guarantees deny-all (ADR-004 decision 6).
      allowHosts: opts.allowHosts ?? [],
      files: opts.files ?? [],
    };
    if (record.runId !== undefined) spec.runId = record.runId;
    if (record.scenarioInstanceId !== undefined)
      spec.scenarioInstanceId = record.scenarioInstanceId;
    if (record.scenarioName !== undefined) spec.scenarioName = record.scenarioName;
    if (opts.device !== undefined) spec.device = opts.device;
    if (opts.env !== undefined) spec.env = opts.env;
    if (opts.secretNames !== undefined) spec.secretNames = opts.secretNames;
    if (opts.allowAllHosts === true) spec.allowAllHosts = true;
    if (opts.browser !== undefined) spec.browser = opts.browser;
    if (opts.executorPackages !== undefined && opts.executorPackages.length > 0)
      spec.executorPackages = opts.executorPackages;
    return spec;
  }

  private requireRun(runId: string): RunRecord {
    const record = this.runs.get(runId);
    if (!record) {
      throw AttestError.of(
        offense("attest.orchestrator.run-not-found", `no run with id ${runId}`, runId),
      );
    }
    return record;
  }

  private requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (!record) {
      throw AttestError.of(
        offense(
          "attest.orchestrator.session-not-found",
          `no session with id ${sessionId}`,
          sessionId,
        ),
      );
    }
    return record;
  }

  // Under a frozen injected clock uniqueness rests on the random suffix alone,
  // and a collision would overwrite a live record and leak its pool slot, so
  // re-roll until the id is unused.
  private mintId(prefix: string, taken: ReadonlyMap<string, unknown>): string {
    const ts = this.clock.now().toString(36);
    for (;;) {
      const rand = randomBytes(ID_RANDOM_BYTES).toString("hex");
      const id = `${prefix}${ts}-${rand}`;
      if (!taken.has(id)) return id;
    }
  }
}

type AdapterPhase = "provisioning" | "teardown" | "invoke" | "prepare";

/**
 * The rejection {@link Orchestrator.invoke} raises when the adapter's daemon
 * client throws. It carries only the redacted reason.
 */
export class AdapterInvokeError extends Error {
  constructor(redactedReason: string) {
    super(redactedReason);
    this.name = "AdapterInvokeError";
  }
}

// Turns an adapter throw into the `failureReason` the run report and the CLI
// print. Nothing downstream redacts that string. The core exact-masks the
// plain env values it resolved and applies the credential-shape scrubber;
// secret values are known only to the adapter, which masks them with
// `redactAdapterError` (ADR-004 decision 5). The adapter's message is masked,
// never withheld: withholding makes every failure in a session that declares
// a secret unreadable.
function adapterFailureReason(
  thrown: unknown,
  // Undefined for a session that never reached provision; treated as empty
  // channels.
  spec: SessionSpec | undefined,
  phase: AdapterPhase,
  // One masking set with the env values: masking the env first would cut a
  // private value that contains an env value's text and expose the remainder.
  privateInputs: readonly string[] = [],
): string {
  const mask = createSecretRedactor([...Object.values(spec?.env ?? {}), ...privateInputs]);
  return mask(thrown instanceof Error ? thrown.message : String(thrown));
}

function mapAdmitFailure(reason: Extract<AdmitResult, { ok: false }>["reason"]): string {
  switch (reason) {
    case "timeout":
      return "SESSION_QUEUE_TIMEOUT";
    case "drained":
      return "SHUTDOWN_IN_PROGRESS";
    case "aborted":
      return "REQUEST_ABORTED";
    case "too_large":
      return "GANG_TOO_LARGE";
    case "assembly_timeout":
      return "GANG_ASSEMBLY_TIMEOUT";
    case "gang_conflict":
      return "GANG_CONFLICT";
  }
}

// The views are detached copies, so a reader cannot mutate orchestrator state.

function runView(record: RunRecord): RunView {
  const view: RunView = {
    runId: record.runId,
    status: record.status,
    createdAt: new Date(record.createdAtMs).toISOString(),
    sessionIds: [...record.sessionIds],
  };
  if (record.endedAtMs !== undefined) view.endedAt = new Date(record.endedAtMs).toISOString();
  if (record.features !== undefined) view.features = [...record.features];
  if (record.reason !== undefined) view.reason = record.reason;
  if (record.finalizeStatus !== undefined) view.finalizeStatus = record.finalizeStatus;
  if (record.finalizeReason !== undefined) view.finalizeReason = record.finalizeReason;
  if (record.summary !== undefined) view.summary = structuredClone(record.summary);
  return view;
}

function sessionView(record: SessionRecord): SessionView {
  const view: SessionView = {
    sessionId: record.sessionId,
    status: record.status,
    persona: record.persona,
    baseUrl: record.baseUrl,
    createdAt: new Date(record.createdAtMs).toISOString(),
    substrateUnreaped: record.provisioned !== undefined && !record.tornDown,
  };
  if (record.runId !== undefined) view.runId = record.runId;
  if (record.scenarioInstanceId !== undefined) view.scenarioInstanceId = record.scenarioInstanceId;
  if (record.scenarioName !== undefined) view.scenarioName = record.scenarioName;
  if (record.feature !== undefined) view.feature = record.feature;
  if (record.scenarioOutcome !== undefined) view.scenarioOutcome = record.scenarioOutcome;
  if (record.scenarioOutcomeReason !== undefined)
    view.scenarioOutcomeReason = record.scenarioOutcomeReason;
  if (record.startedAtMs !== undefined) view.startedAt = new Date(record.startedAtMs).toISOString();
  if (record.endedAtMs !== undefined) view.endedAt = new Date(record.endedAtMs).toISOString();
  if (record.failureReason !== undefined) view.failureReason = record.failureReason;
  if (record.provisionDiagnostics !== undefined) {
    view.provisionDiagnostics = record.provisionDiagnostics.map((d) => ({ ...d }));
  }
  if (record.browser !== undefined) view.browser = { ...record.browser };
  if (record.baseRelease !== undefined) view.baseRelease = record.baseRelease;
  return view;
}
