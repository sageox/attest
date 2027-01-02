export type {
  BundleModules,
  DriverBundleModule,
  AnyExecutorFactory,
} from "./bundle-modules.js";
export {
  type DriverBundleSource,
  type ExecutorBundleSource,
  type GenerateBundleOptions,
  type GeneratedBundle,
  generateBundle,
  loadBundle,
  readBundleManifest,
} from "./bundle.js";
export {
  type CancelTimer,
  type CreateDaemonSessionOptions,
  type DaemonArtifact,
  type DaemonClient,
  type DaemonHealth,
  type InvokeOptions,
  type RuntimeClock,
  type RuntimeScheduler,
  type VerbInventoryEntry,
  createDaemonSession,
} from "./daemon.js";
export {
  type ExecutorPackageSource,
  bindExecutorPackage,
  sessionRuntimePackages,
} from "./executor-package-binding.js";
export {
  type ExecutorPackage,
  type ExecutorPackageFile,
  assertExecutorPackageFilePath,
  collectExecutorPackages,
  executorPackagesDigest,
  isExecutorPackageSpecifier,
  resolveExecutorPackage,
} from "./executor-packages.js";
// ./fake-provider.js is deliberately not re-exported: it is a test double, and
// reachable from the package root it would be a default backend in all but
// name (ADR-004 decision 11). It is excluded from the published build.
export {
  createSecretRedactor,
  redactJsonlText,
  redactRecordedBody,
  redactText,
} from "./redaction.js";
export {
  FRAMEWORK_RUNTIME_MODULE,
  isFrameworkRuntimeModule,
  runtimeProvidedFactory,
} from "./runtime-executors.js";
export {
  type ResolveBundleFilesOptions,
  type SessionFile,
  type SessionFileContent,
  SESSION_BUNDLE_DIR,
  assertSessionFileLocation,
  coveringDirectories,
  hostPathFor,
  locationContains,
  materializeSessionFiles,
  resolveBundleSessionFiles,
  sessionBundleDirOf,
  // An adapter that caches a loaded bundle must key it by this digest, or it
  // serves a later session the earlier session's code.
  sessionFilesDigest,
} from "./session-files.js";
export {
  type AssertionResult,
  type ComparisonAssertion,
  AssertionParseError,
  type EvidencePullRetryPolicy,
  type EvidencePullSource,
  type PullScenarioEvidenceOptions,
  type PullScenarioEvidenceResult,
  type RunnerClock,
  type RunnerOptions,
  type RunnerResult,
  ACTUAL_JSON_CHAR_CAP,
  DEFAULT_EVIDENCE_PULL_RETRY,
  EVIDENCE_PULL_FAILED_CODE,
  GANG_BOOTSTRAP_FAILED_CODE,
  IMPLICIT_COMPLETION_CHECK,
  JOURNAL_WRITE_FAILED_CODE,
  SubstitutionError,
  abortiveTeardown,
  deepEqual,
  evaluateComparison,
  parseComparisonAssertion,
  pullScenarioEvidence,
  resolveExport,
  runPlans,
  substituteAssertionExpr,
  substituteBody,
} from "./runner/index.js";
export {
  type AcquireResult,
  AdapterInvokeError,
  type AdmitResult,
  type BackendCapabilities,
  type BackendCleanupResult,
  type DeleteSessionOptions,
  type FinalizeRunOptions,
  type FinalizeRunOutcome,
  Orchestrator,
  type OrchestratorOptions,
  type OrchestratorSnapshot,
  type PoolUtilization,
  type PoolClock,
  type PoolScheduler,
  type PoolWatchdogSnapshot,
  type ProvisionedSession,
  type ReapedGang,
  type RequestSessionOptions,
  type RequestSessionOutcome,
  type RunFinalizeStatus,
  type RunStatus,
  type RunSummary,
  type RunView,
  SessionPool,
  type SessionProvider,
  type SessionSpec,
  type SessionStatus,
  type SessionView,
  UNDECLARED_BACKEND_CAPABILITIES,
  allowAllHostsEnforcementGapMessage,
  backendCapabilitiesOf,
  executorPackagesGapMessage,
  networkEnforcementGapMessage,
  realBrowserGapMessage,
  redactAdapterError,
  withRedactedInvokeErrors,
} from "./orchestrator/index.js";
export { contradictoryNetworkPostureMessage } from "./network-posture.js";

export { type FixtureSnapshot, snapshotProjectFixtures } from "./project-fixtures.js";
export { transpileTypeScript } from "./ts-transpile.js";
