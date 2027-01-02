export {
  type WebAction,
  type WebBrowserLog,
  type WebClickAction,
  type WebDialog,
  type WebGotoOptions,
  type WebPressAction,
  type WebPressRaw,
  type WebSettledDocument,
  type WebFillAction,
  type WebFillOptions,
  type WebClickOptions,
  type WebAwaitResponse,
  type WebClickRaw,
  type WebFillRaw,
  type WebSetInputFilesAction,
  type WebSetInputFilesRaw,
  type WebInspectAction,
  type WebInspectOptions,
  type WebInspectRaw,
  type WebActInput,
  type WebActionOptions,
  type WebActRaw,
  type WebCacheDecision,
  type WebCacheStatus,
  webConfigSchema,
  type WebConfig,
  WEB_DRYRUN_FAIL,
  WEB_DRYRUN_TIMEOUT,
  webExecutor,
  type WebExtractRaw,
  type WebExtractOptions,
  type WebGotoAction,
  type WebGotoRaw,
  type WebWaitForAction,
  type WebWaitForInput,
  type WebWaitForRaw,
  type WebURLPattern,
  type WebWaitForURLAction,
  type WebWaitForURLRaw,
  type WebWaitForURLTerminalCode,
  webSurface,
  createWebExecutor,
  resolveWebConfig,
  stableGoto,
} from "./web.js";

// Host-side half of the web executor: the real-mode preflight the CLI runs
// before any VM boots.
export {
  PROVIDER_API_HOSTS,
  PROVIDER_API_KEY_ENV_VARS,
  PROVIDERS_WITHOUT_ONE_API_HOST,
  type WebPlainHttpPreflight,
  type WebPreflightPlan,
  type WebRealModePreflight,
  modelProviderOf,
  providerApiHostOf,
  providerApiKeyEnvVarsOf,
  sessionReachesHost,
  webPlainHttpRefusal,
  webRealModeRefusal,
} from "./web-preflight.js";

export {
  cliConfigSchema,
  cliExecutor,
  cliSurface,
  type CliConfig,
  type CliAction,
  type CliRunAction,
  type CliRunInput,
  type CliRunRaw,
  createCliExecutor,
  resolveCliConfig,
} from "./cli.js";

export {
  createTuiExecutor,
  type TuiAction,
  type TuiConfig,
  type TuiExit,
  type TuiKey,
  type TuiMatch,
  type TuiObservation,
  type TuiPressAction,
  type TuiPressPayload,
  type TuiResizeAction,
  type TuiResizePayload,
  type TuiScreenAction,
  type TuiScreenPayload,
  type TuiScreenRaw,
  type TuiStartAction,
  type TuiStartPayload,
  type TuiStatusWait,
  type TuiStopAction,
  type TuiStopPayload,
  type TuiTypeAction,
  type TuiTypePayload,
  type TuiWait,
  type TuiWaitForAction,
  type TuiWaitForPayload,
  type TuiWaitRaw,
  tuiConfigSchema,
  tuiExecutor,
} from "./tui/index.js";

export {
  createRestApiExecutor,
  type RestApiConfig,
  type RestBodyBytes,
  restApiConfigSchema,
  restApiExecutor,
  restApiSurface,
  type RestCallAction,
  type RestCallInput,
  type RestCallRaw,
  resolveRestApiConfig,
} from "./rest.js";

// Config overrides replace arrays, so a suite that extends a selector list
// spreads these defaults into it.
export { DEFAULT_BUSY_SELECTORS, DEFAULT_HIDE_SELECTORS } from "./web-capture.js";

export {
  createScreenCapturer,
  createScreenExecutor,
  type EmailScreen,
  type RenderedScreen,
  screenExecutor,
  type ScreenAction,
  type ScreenCaptureAction,
  type ScreenCaptureOutcome,
  type ScreenCaptureRaw,
  type ScreenPayload,
  type TerminalScreen,
  type TerminalStatus,
} from "./screen.js";

// For executors in other packages that read a program's OSC 7501 / 7577
// reports: the same reader, observation shape and status waits the cli and
// tui executors use, so every executor reports status identically.
export {
  ProgramStatusReader,
  type ProgramStatusReaderOptions,
  newProgramResumeToken,
} from "../runtime/program-status.js";
export {
  PROGRAM_RESUME_TOKEN_ENV,
  findProgramStatus,
  maskProgramObservation,
  matchesStatusWait,
  programObservation,
} from "../runtime/program-observation.js";

export * from "./cli-actions.js";
export {
  judgeExecutor,
  createJudgeExecutor,
  judgeConfigSchema,
  judgePayloadSchema,
  judgeRawSchema,
  buildSemanticJudgePrompt,
  SEMANTIC_JUDGE_RUBRIC,
  type JudgeConfig,
  type JudgeInput,
  type JudgeAction,
  type JudgeRaw,
} from "./judge.js";
export {
  actPlansPathIn,
  collectActPlans,
  mergeActPlans,
  readActPlans,
  writeActPlans,
} from "./web-act-plans.js";
