export {
  type AttestApp,
  type FinalizedExecutor,
  type FinalizedRegistry,
  createAttestApp,
} from "./app.js";
export {
  type AttestConfig,
  type SessionConfig,
  type SuiteConfig,
  type SystemUnderTestConfig,
  type WarmupPlan,
  type WarmupStep,
  attestConfigSchema,
  parseAttestConfig,
  warmupPlanSchema,
} from "./config.js";
export {
  type DispatchDeps,
  type ExecutorInstances,
  type LlmUsageSink,
  type PrivateExportSink,
  type SessionState,
  type SubActionHandle,
  type SubActionSink,
  type TimelineWriter,
  type VerbContext,
  type VerbSessionInfo,
  createDispatch,
  createLlmUsageSink,
  createPrivateExportSink,
  createSessionState,
  createSubActionSink,
  createTimeline,
  createVerbContext,
} from "./dispatch.js";
export {
  type DeviceVerbs,
  type DriverModule,
  type DriverVerb,
  type DriverRegistration,
  type ResolvedDriver,
  type VerbFn,
  type VerbMeta,
  deriveModuleId,
  resolveDriverRegistration,
} from "./drivers.js";
export { AttestError, offense } from "./errors.js";
export {
  type DefineSurfaceInput,
  SURFACE_CALLERS,
  SURFACE_VISIBILITIES,
  type SurfaceDefinition,
  type SurfaceId,
  type SurfaceRef,
  defineSurface,
  surfaceDefinitionSchema,
} from "./surface.js";

export type { ProjectFixture } from "./fixtures.js";
