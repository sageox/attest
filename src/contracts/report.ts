import { z } from "zod";
import { deviceProfileNameSchema } from "./device-profile.js";
import { diagnosticSchema, evidenceRefSchema } from "./diagnostic.js";
import { controlInventorySchema, runDevicesSchema, seatSchema } from "./inventory.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  pathSegmentSchema,
  relativePathSchema,
} from "./json.js";
import { callAddressSchema } from "./run-spec.js";
import { runtimeEnvelopeSchema, runtimeEnvelopeStatusSchema } from "./runtime-envelope.js";
// Zod-only, so this contract stays isomorphic (the reducer that imports it is
// bundled into the dashboard SPA).
import { contentHashSchema } from "./selection-manifest.js";
import { fixtureMetadataListSchema } from "./session-fixture.js";
import { parseVersioned } from "./version.js";

/**
 * ScenarioReport v2, the per-scenario evidence document.
 *
 * `outcome` is the caller-asserted business verdict (`unknown` when the caller
 * asserted nothing) and `sessionStatus` is infrastructure lifecycle (ADR-003):
 * a session can end `completed` while the scenario `failed`.
 *
 * The report is the write-once terminal fold of the run's event journal
 * (ADR-007); its presence is the run's finality marker.
 */

export const SCENARIO_REPORT_VERSION = 2;

export const stepStatusSchema = z.enum(["passed", "failed", "skipped"]);

export type StepStatus = z.infer<typeof stepStatusSchema>;

/** And/But/* are resolved to one of these three at compile time. */
export const stepPhaseSchema = z.enum(["given", "when", "then"]);

export type ReportStepPhase = z.infer<typeof stepPhaseSchema>;

/**
 * One evaluated assertion verdict. `expr` is the comparison actually evaluated
 * (session-time exports substituted), or `null` for the implicit completion
 * gate (`status == "completed"`). `actual` is recorded on failure only and
 * capped at the producer; a passing actual is recoverable from the stored
 * envelope.
 */
export const checkResultSchema = z
  .strictObject({
    /** The author's human-readable intent — what this check verifies. */
    check: z.string().min(1),
    expr: z.string().min(1).nullable(),
    outcome: z.enum(["passed", "failed"]),
    actual: jsonValueSchema.nullable(),
  })
  // A passing check carrying an actual would duplicate what the envelope stores.
  .refine((c) => c.outcome === "failed" || c.actual === null, {
    message: "checks record `actual` on failure only (R2); a passed check must carry actual: null",
  });

export type CheckResult = z.infer<typeof checkResultSchema>;

/** One executed RunSpec operation with its per-assertion `checks`. */
export const operationSchema = z.strictObject({
  call: callAddressSchema,
  status: stepStatusSchema,
  durationMs: z.number().int().nonnegative(),
  /**
   * The request half of the record: the body the verb was invoked with, after
   * substitution and credential-redacted at the producer (redaction.ts
   * `redactRecordedBody`). Absent when the operation never dispatched or the
   * step carries none.
   */
  body: jsonObjectSchema.optional(),
  diagnostics: z.array(diagnosticSchema),
  evidence: z.array(evidenceRefSchema),
  /**
   * The daemon-to-runner transport envelope this invocation produced. Absent
   * for a skipped or blocked operation. Its `data` is already secret-redacted
   * at the daemon.
   */
  envelope: runtimeEnvelopeSchema.optional(),
  /**
   * Assertion verdicts in evaluation order; empty when the operation never
   * evaluated. Evaluation is fail-fast, so a failed check is always last and
   * later authored assertions do not appear.
   */
  checks: z.array(checkResultSchema),
});

export type Operation = z.infer<typeof operationSchema>;

/** L2 source provenance for one Gherkin step: which corpus file
 *  witnessed the match, and whether it is a business action or a verification. */
export const stepSourceSchema = z.strictObject({
  l2File: z.string().min(1),
  kind: z.enum(["action", "verification"]),
});

export type StepSource = z.infer<typeof stepSourceSchema>;

/**
 * One Gherkin step of the executed scenario. The runner emits these from the
 * compiled plan walk, so no reader attributes operations to steps by
 * timestamps (ADR-007).
 */
export const gherkinStepSchema = z.strictObject({
  /** The step text, Examples-row substituted (what the author reads). */
  stepText: z.string().min(1),
  phase: stepPhaseSchema,
  /** The acting persona whose session executed this step. Segment-shaped: a
   *  reader resolves this step's evidence under `…/<scenarioInstanceId>/<persona>/`. */
  persona: pathSegmentSchema,
  source: stepSourceSchema,
  status: stepStatusSchema,
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  operations: z.array(operationSchema),
  /** The device this step's seat ran on (ADR-009 D9); absent unless named. */
  device: deviceProfileNameSchema.optional(),
  /** The seat when it differs from `persona` (`persona@device`); evidence lives under `seat ?? persona`. */
  seat: seatSchema.optional(),
  /** Controls the step's page offered, used and sent (ADR-009 D5); only with `browser.runOn`. */
  inventory: controlInventorySchema.optional(),
});

export type GherkinStep = z.infer<typeof gherkinStepSchema>;

/** One session that acted in the scenario: the persona it drove,
 *  its orchestrator session id, and the substrate release it ran on
 *  (`baseRelease`, null when the backend reports none — e.g. a test double). */
export const scenarioSessionSchema = z.strictObject({
  persona: pathSegmentSchema,
  sessionId: z.string().min(1),
  baseRelease: z.string().min(1).nullable(),
  device: deviceProfileNameSchema.optional(),
  seat: seatSchema.optional(),
});

export type ScenarioSession = z.infer<typeof scenarioSessionSchema>;

/**
 * One evidence ref whose bytes the runner pulled into the run directory.
 * `path` resolves under `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/`;
 * the persona is carried because a gang's members repeat identical relative paths.
 */
export const pulledEvidenceRefSchema = z.strictObject({
  persona: pathSegmentSchema,
  path: relativePathSchema,
  /** Set when the ref sits under a seat folder other than the persona's (ADR-009 D9). */
  seat: seatSchema.optional(),
  device: deviceProfileNameSchema.optional(),
});

export type PulledEvidenceRef = z.infer<typeof pulledEvidenceRefSchema>;

/**
 * Aggregate LLM usage over one scope (scenario or whole run). Zeros, never
 * absent. Filled only by the reducer's fold over per-operation usage records
 * (`src/events/reducer.ts sumLlmUsage`), so it is recomputable from the journal.
 *
 * Reading the numbers:
 *  - `costUsd` is derived from the rate table in src/events/pricing.ts; a model
 *    the table does not name contributes 0. `llmCallCount > 0` with
 *    `costUsd === 0` means unpriced, not free.
 *  - A dry run reaches no model: every spend field is 0, and `verbCallCount`
 *    alone may be nonzero because the LLM-capable calls were still made.
 *  - Whether `cachedInputTokens` is contained in `promptTokens` is
 *    provider-dependent (Anthropic disjoint, OpenAI nested). Do not subtract
 *    one from the other or render their ratio.
 *  - Cache-hit rate is `(meteredCallCount - llmCallCount) / meteredCallCount`.
 *    The denominator is not `verbCallCount`: a call with no usage record (dry
 *    run, unmetered driver) is evidence of nothing.
 */
export const llmRollupSchema = z
  .strictObject({
    /** Summed as the providers reported them. Not guaranteed to contain
     *  `cachedInputTokens`. */
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    inferenceTimeMs: z.number().nonnegative(),
    /** 0 with `llmCallCount > 0` means unpriced (unknown model), not free. */
    costUsd: z.number().nonnegative(),
    /** LLM-capable calls made (act/extract), cache hits included. cli/rest
     *  verbs reach no model and are not counted. */
    verbCallCount: z.number().int().nonnegative(),
    /** The subset of those calls that wrote a usage record, which needs a
     *  driver with token counters and a configured model
     *  (`src/executors/web.ts meterLlm`). `meteredCallCount - llmCallCount` is
     *  the cache-hit count. */
    meteredCallCount: z.number().int().nonnegative(),
    /** The subset of the metered calls that reached the model. */
    llmCallCount: z.number().int().nonnegative(),
  })
  // The reducer produces these counts nested by construction, but a hand-edited
  // or third-party report reaches this parse too, and an inverted relation
  // would render negative cache hits downstream.
  .refine((r) => r.llmCallCount <= r.meteredCallCount, {
    error: "llmCallCount must not exceed meteredCallCount (it is a subset of the metered calls)",
    path: ["llmCallCount"],
  })
  .refine((r) => r.meteredCallCount <= r.verbCallCount, {
    error:
      "meteredCallCount must not exceed verbCallCount (it is a subset of the LLM-capable calls)",
    path: ["meteredCallCount"],
  });

export type LlmRollup = z.infer<typeof llmRollupSchema>;

/** The all-zero rollup: what a scope that spent nothing states, and the
 *  identity the reducer's sums start from. */
export const ZERO_LLM_ROLLUP: LlmRollup = Object.freeze({
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cachedInputTokens: 0,
  inferenceTimeMs: 0,
  costUsd: 0,
  verbCallCount: 0,
  meteredCallCount: 0,
  llmCallCount: 0,
});

export const scenarioOutcomeSchema = z.enum(["passed", "failed", "skipped", "unknown"]);

export type ScenarioOutcome = z.infer<typeof scenarioOutcomeSchema>;

export const scenarioReportSchema = z.strictObject({
  version: z.literal(SCENARIO_REPORT_VERSION),
  scenario: z.string().min(1),
  /** Enclosing Gherkin Rule name; null when the scenario sits under none. */
  rule: z.string().min(1).nullable(),
  /**
   * The device profile this instance ran on. Present only for a scenario the
   * suite expanded per device (`browser.runOn`); absent otherwise.
   */
  device: deviceProfileNameSchema.optional(),
  outcome: scenarioOutcomeSchema,
  sessionStatus: runtimeEnvelopeStatusSchema,
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  /** The sessions that acted this scenario, in first-appearance persona order.
   *  Empty when no gang member provisioned (bootstrap failure). */
  sessions: z.array(scenarioSessionSchema),
  steps: z.array(gherkinStepSchema),
  /**
   * Evidence refs whose bytes landed under the run directory, in pull order. A
   * ref recorded on an operation's `evidence` but absent here did not land; an
   * `attest.runner.evidence-pull-failed` diagnostic names the gap. Empty, never
   * absent.
   */
  pulledEvidence: z.array(pulledEvidenceRefSchema),
  diagnostics: z.array(diagnosticSchema),
  llm: llmRollupSchema,
});

export type ScenarioReport = z.infer<typeof scenarioReportSchema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseScenarioReport(input: unknown): ScenarioReport {
  return parseVersioned("ScenarioReport", SCENARIO_REPORT_VERSION, scenarioReportSchema, input);
}

/**
 * The flat operation list: each Gherkin step's operations concatenated in
 * order. The grouped form is the stored truth.
 */
export function flattenScenarioOperations(report: ScenarioReport): Operation[] {
  return report.steps.flatMap((step) => step.operations);
}

// RunReport aggregates every scenario instance of one run, wrapping each
// ScenarioReport unchanged. The schema is strict and version-gated, and readers
// and writers ship together pre-1.0: older versions are refused, never
// dual-parsed.

export const RUN_REPORT_VERSION = 4;

/**
 * Which browser mode the run's web scenarios executed under: `real` (Stagehand
 * drove Chromium inside the session) or `simulated` (the ADR-002 dry-run stub
 * decided every web outcome).
 */
export const runBrowserModeSchema = z.strictObject({
  mode: z.enum(["real", "simulated"]),
});

export type RunBrowserMode = z.infer<typeof runBrowserModeSchema>;

/** Caller-asserted run verdict (ADR-003). Declared here, mirroring the
 *  orchestrator's RunFinalizeStatus, because contracts never import from the
 *  runtime layer. */
export const runFinalizeStatusSchema = z.enum(["passed", "failed", "mixed", "aborted"]);

export type RunFinalizeStatus = z.infer<typeof runFinalizeStatusSchema>;

export const runScenarioResultSchema = z.strictObject({
  /** Feature-qualified scenario instance key, unique across the run. It is the
   *  evidence directory this scenario's refs resolve under
   *  (`<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/`). */
  scenarioInstanceId: pathSegmentSchema,
  /** Acceptance-relative feature path. */
  feature: z.string().min(1),
  report: scenarioReportSchema,
});

export type RunScenarioResult = z.infer<typeof runScenarioResultSchema>;

/**
 * The network restriction this run actually had (ADR-004 decision 6). Both
 * halves are recorded because a declared allowlist proves nothing if the
 * backend could not enforce it. A local in-process run reads `enforced: false`
 * with an empty `allowHosts`.
 */
export const runNetworkRestrictionSchema = z
  .strictObject({
    /** Hosts the user declared for this run; empty means none were declared. */
    allowHosts: z.array(z.string()),
    /** Whether the backend adapter declared it enforces that list. A run whose
     *  backend does not is refused before it starts when `allowHosts` is
     *  non-empty, so `false` here always pairs with an empty list. */
    enforced: z.boolean(),
    /**
     * Whether the run declared `session.allowAllHosts` (ADR-005). Required
     * because an allow-all run and a deny-all run both read `allowHosts: []`.
     * An allow-all run reads `{allowHosts: [], enforced: true, unrestricted: true}`.
     */
    unrestricted: z.boolean(),
  })
  // Mutually exclusive everywhere upstream; no configuration produces both.
  .refine((n) => !(n.unrestricted && n.allowHosts.length > 0), {
    message:
      "network.unrestricted and a non-empty network.allowHosts are mutually exclusive: no run has both a restricted list and unrestricted egress",
  })
  // Every producer gate refuses the allow-all grant against a non-enforcing
  // backend.
  .refine((n) => !(n.unrestricted && !n.enforced), {
    message:
      "network.unrestricted requires network.enforced: the allow-all grant is refused against a backend that enforces no posture, so no run reads unrestricted-but-unenforced",
  })
  // A declared list against a non-enforcing backend is refused before the run
  // starts, so a report pairing them asserts a boundary the run never had.
  .refine((n) => !(!n.enforced && n.allowHosts.length > 0), {
    message:
      "a non-empty network.allowHosts requires network.enforced: a backend that cannot enforce the declared list is refused before the run starts, so enforced: false always pairs with an empty list",
  });

export type RunNetworkRestriction = z.infer<typeof runNetworkRestrictionSchema>;

/**
 * The engine package's semver string. Pinned to the semver grammar so a reader
 * comparing versions across published reports gets an orderable version, never
 * the `"unknown"` a runtime package.json read degrades to.
 */
export const engineVersionSchema = z
  .string()
  .regex(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    "engine.version is the engine package's semver string",
  );

/**
 * Which engine produced this report and which compiled corpus it ran, stamped
 * by the runner at run start. Publisher facts (who, when, git commit, machine)
 * are deliberately absent; a reader wanting "which commit" joins on `corpusHash`.
 *
 * A null corpus field is a stated fact:
 *  - freshness gate on: both set;
 *  - gate off, manifest committed: `corpusHash` is the hash of the bytes as
 *    they are, possibly stale;
 *  - gate off, never compiled: `corpusHash: null`, `corpusRoot` set;
 *  - no project named to the runner (programmatic `runPlans`, exec warm-up,
 *    dry-run parity capture): both null.
 */
export const runEngineSchema = z
  .strictObject({
    /**
     * The engine's npm package name. A string, not a literal, so a reader of
     * many published runs can tell engines and forks apart.
     */
    name: z.string().min(1),
    version: engineVersionSchema,
    /**
     * sha256 of the committed `selection.manifest.json` bytes as they were on
     * disk when the run started. Equal hashes mean equal manifest bytes; they
     * mean the same executed artifacts only when the freshness gate verified
     * the artifacts against the manifest.
     */
    corpusHash: contentHashSchema.nullable(),
    /** Literal inputs staged for this run, without host source paths or bodies. */
    fixtures: fixtureMetadataListSchema.optional(),
    /**
     * The acceptance root relative to the directory holding `attest.server.ts`,
     * POSIX separators (`.` when the app directory is the root), so
     * `<corpusRoot>/<compiledRoot>/selection.manifest.json` resolves from a
     * checkout. Null for a run with no project.
     */
    corpusRoot: relativePathSchema.nullable(),
  })
  // The hash only means something relative to
  // `<corpusRoot>/<compiledRoot>/selection.manifest.json`.
  .refine((e) => e.corpusHash === null || e.corpusRoot !== null, {
    message:
      "engine.corpusHash requires engine.corpusRoot: a corpus identity must name the root it was compiled under",
    path: ["corpusRoot"],
  });

export type RunEngine = z.infer<typeof runEngineSchema>;

export const runReportSchema = z.strictObject({
  version: z.literal(RUN_REPORT_VERSION),
  /** Segment, not a free string: the run directory is `<runsRoot>/<runId>/`. */
  runId: pathSegmentSchema,
  /**
   * Sits right after `runId` because key order here is what the committed
   * golden bytes serialize (the reducer's literal mirrors it).
   */
  engine: runEngineSchema,
  createdAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  finalizeStatus: runFinalizeStatusSchema,
  scenarios: z.array(runScenarioResultSchema),
  /** Required: a reader must never guess whether an unstamped run was
   *  restricted (ADR-005). */
  network: runNetworkRestrictionSchema,
  /** Present iff the run's plans carry web-surface steps. */
  browser: runBrowserModeSchema.optional(),
  /** Step comparisons and the uncovered-control gate (ADR-009 D6, D7); only when judged. */
  devices: runDevicesSchema.optional(),
  /**
   * Run-level diagnostics: faults of the run's own recording machinery that
   * charge no scenario and flip no verdict, e.g.
   * `attest.runner.journal-write-failed`. Empty, never absent.
   */
  diagnostics: z.array(diagnosticSchema),
  /** The sum of every scenario's `llm`. */
  llmTotals: llmRollupSchema,
});

export type RunReport = z.infer<typeof runReportSchema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseRunReport(input: unknown): RunReport {
  return parseVersioned("RunReport", RUN_REPORT_VERSION, runReportSchema, input);
}
