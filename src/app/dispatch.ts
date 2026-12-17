import type { DeviceProfileName } from "../contracts/device-profile.js";
import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import type { JsonObject, JsonValue } from "../contracts/json.js";
import { verbIdSchema } from "../contracts/run-spec.js";
import type { LlmUsage, SubActionPage, SubActionRecord } from "../contracts/runtime-envelope.js";
import type {
  AnyInteractionAction,
  ExecutorContext,
  ExecutorId,
  ExecutorOutcomeFor,
  InteractionExecutor,
} from "../executor/types.js";
import { AttestError, offense } from "./errors.js";

// Routing consults only `action.executor`: a verb's surface and the executor id
// of an action it dispatches are independent (a "web" verb may dispatch a "cli"
// action).

/** Per-scenario key/value store shared across a session's verbs. */
export interface SessionState {
  get(key: string): JsonValue | undefined;
  set(key: string, value: JsonValue): void;
}

export function createSessionState(initial?: JsonObject): SessionState {
  const store = new Map<string, JsonValue>(initial ? Object.entries(initial) : []);
  return {
    get: (key) => store.get(key),
    set: (key, value) => {
      store.set(key, value);
    },
  };
}

/** Append-only log of what a scenario did. Events are plain JSON with no host clock. */
export interface TimelineWriter {
  write(event: JsonObject): void;
  entries(): readonly JsonObject[];
}

export function createTimeline(): TimelineWriter {
  const events: JsonObject[] = [];
  return {
    // Cloned on write and on read so a verb cannot mutate an event that is
    // already written.
    write: (event) => {
      events.push(structuredClone(event));
    },
    entries: () => events.map((e) => structuredClone(e)),
  };
}

/**
 * Session facts a verb may read: environment configuration, which comes from
 * the config's `session` block and not from L2 bodies or persona defaults.
 */
export interface VerbSessionInfo {
  /** The system-under-test origin (`session.baseUrl` / `--base-url`), if declared. */
  readonly baseUrl?: string;
}

/** The context a driver verb receives. */
export interface VerbContext {
  dispatch<A extends AnyInteractionAction>(action: A): Promise<ExecutorOutcomeFor<A>>;
  state: SessionState;
  timeline: TimelineWriter;
  /** Read-only session configuration (see {@link VerbSessionInfo}). */
  session: VerbSessionInfo;
  /**
   * The device profile this session's browser presents as: the scenario
   * instance's device under `browser.runOn`, or the persona's pinned device.
   * Undefined when the suite declares no device.
   */
  readonly device?: DeviceProfileName;
  /**
   * Hand `value` to a later step, of this persona or another, WITHOUT it
   * entering this verb's result: a RunSpec binds it with
   * `exports: { NAME: { private: key } }` and a later body uses `$NAME`.
   * The value is registered as a secret of this session at once, so every
   * output this session produces from here on masks it. Output captured
   * before the call is not masked: read a credential through a sensitive
   * channel (`sensitiveResponse: true`) first. The last call for a key wins;
   * nothing is exported unless the verb completes.
   */
  exportPrivate(key: string, value: string): void;
}

/**
 * The values one invocation handed over with {@link VerbContext.exportPrivate}.
 * The daemon returns them beside the envelope, never inside it, so a private
 * value cannot reach a report through `data`.
 */
export interface PrivateExportSink {
  add(key: string, value: string): void;
  collected(): Record<string, string>;
}

export function createPrivateExportSink(
  /** Called before the value is stored; a throw fails the verb. */
  protect: (value: string) => void = () => {},
): PrivateExportSink {
  const values = new Map<string, string>();
  return {
    add: (key, value) => {
      // Messages name the key only: the value is the secret being protected.
      if (!verbIdSchema.safeParse(key).success)
        throw new Error(`exportPrivate: key "${key}" is not a camelCase identifier`);
      if (typeof value !== "string" || value.trim().length === 0)
        throw new Error(`exportPrivate: value for "${key}" must be a non-empty string`);
      // Line-framed captures (live process logs) would cut a multi-line value
      // and leave it unmasked. Relaxing this later is additive; tightening is not.
      if (/[\r\n]/.test(value))
        throw new Error(`exportPrivate: value for "${key}" must be a single line`);
      protect(value);
      values.set(key, value);
    },
    collected: () => Object.fromEntries(values),
  };
}

/** The live per-session executor instances, by executor id. */
export type ExecutorInstances = ReadonlyMap<ExecutorId, InteractionExecutor<AnyInteractionAction>>;

/**
 * Collects the evidence refs of every action dispatched within one verb
 * invocation, so they reach the envelope without the verb copying them.
 */
export interface EvidenceSink {
  add(refs: readonly EvidenceRef[]): void;
  collected(): EvidenceRef[];
}

export function createEvidenceSink(): EvidenceSink {
  const refs: EvidenceRef[] = [];
  return {
    add: (incoming) => {
      for (const ref of incoming) refs.push(ref);
    },
    collected: () => [...refs],
  };
}

/**
 * Collects the diagnostics of every action dispatched within one verb
 * invocation. Diagnostics routed through a verb's `data` would get value-only
 * masking, not the shape scrubber the diagnostics channel applies.
 */
export interface DiagnosticSink {
  add(diagnostics: readonly Diagnostic[]): void;
  collected(): Diagnostic[];
}

export function createDiagnosticSink(): DiagnosticSink {
  const collected: Diagnostic[] = [];
  return {
    add: (incoming) => {
      for (const d of incoming) collected.push(d);
    },
    collected: () => [...collected],
  };
}

/** Collects the LLM usage of every action dispatched within one verb invocation. */
export interface LlmUsageSink {
  add(usage: readonly LlmUsage[]): void;
  collected(): LlmUsage[];
}

export function createLlmUsageSink(): LlmUsageSink {
  const collected: LlmUsage[] = [];
  return {
    add: (incoming) => {
      for (const usage of incoming) collected.push(usage);
    },
    collected: () => [...collected],
  };
}

/**
 * Collects one {@link SubActionRecord} per dispatched action within a verb
 * invocation. The sink assigns the 1-based `seq`.
 */
export interface SubActionSink {
  /**
   * Reserves a row when a dispatch starts. `seq` is therefore dispatch order,
   * not completion order, and an action still in flight when the invocation
   * times out keeps its row.
   */
  reserve(started: { executor: string; kind: string; label: string }): SubActionHandle;
  collected(): SubActionRecord[];
}

export interface SubActionHandle {
  settle(outcome: Omit<SubActionRecord, "seq" | "executor" | "kind" | "durationMs">): void;
}

export function createSubActionSink(now: () => number = Date.now): SubActionSink {
  const rows: { record: SubActionRecord; settled: boolean; startedAt: number }[] = [];
  return {
    reserve: (started) => {
      const startedAt = now();
      const entry: { record: SubActionRecord; settled: boolean; startedAt: number } = {
        // A row is only read unsettled when the verb did not finish and the
        // daemon is building a timeout envelope, hence `timeout`.
        record: {
          seq: rows.length + 1,
          executor: started.executor,
          kind: started.kind,
          label: started.label,
          status: "timeout" as const,
          durationMs: 0,
          failureMessage: null,
          cacheStatus: null,
          llm: null,
          evidence: [],
        },
        settled: false,
        startedAt,
      };
      rows.push(entry);
      return {
        settle: (outcome) => {
          entry.record = {
            ...entry.record,
            ...outcome,
            durationMs: Math.max(0, now() - startedAt),
          };
          entry.settled = true;
        },
      };
    },
    // An unsettled row reports the time it has been running so far, not 0ms.
    collected: () =>
      rows.map((entry) =>
        entry.settled
          ? { ...entry.record }
          : { ...entry.record, durationMs: Math.max(0, now() - entry.startedAt) },
      ),
  };
}

export interface DispatchDeps {
  executors: ExecutorInstances;
  ctx: ExecutorContext;
  timeline?: TimelineWriter;
  /** Omitted by unit callers; the daemon supplies all four sinks. */
  subActions?: SubActionSink;
  evidence?: EvidenceSink;
  diagnostics?: DiagnosticSink;
  llm?: LlmUsageSink;
  /** The native screen an executor's evidence writer wrote at a path, if any. */
  writtenScreen?: (path: string) => SubActionPage | undefined;
}

/**
 * A screen written through an executor's evidence writer places the row when
 * the executor stated no page itself. Every screenshot of the row must be one
 * screen: a row has one page, and the run map files each of its screenshots
 * under it, so a second screen or a screenshot written with none leaves the
 * row unplaced. Evidence that is not a screenshot has no say.
 */
function writtenPage(
  evidence: readonly EvidenceRef[],
  lookup: DispatchDeps["writtenScreen"],
): SubActionPage | undefined {
  if (lookup === undefined) return undefined;
  const pages = evidence.filter((ref) => ref.kind === "screenshot").map((ref) => lookup(ref.path));
  const first = pages[0];
  return first !== undefined && pages.every((page) => page?.route === first.route)
    ? first
    : undefined;
}

/** Builds the `dispatch` function that routes actions to executor instances. */
export function createDispatch(deps: DispatchDeps): VerbContext["dispatch"] {
  return async function dispatch<A extends AnyInteractionAction>(
    action: A,
  ): Promise<ExecutorOutcomeFor<A>> {
    const instance = deps.executors.get(action.executor);
    if (instance === undefined) {
      // Checked before any interaction runs, so an unroutable action never
      // half-executes.
      throw AttestError.of(
        offense(
          "attest.dispatch.unknown-executor",
          `cannot dispatch action "${action.kind}": no executor is registered under id ` +
            `"${action.executor}". Register it with app.registerExecutor before dispatch.`,
          action.executor,
          { actionKind: action.kind },
        ),
      );
    }
    // Reserved before the executor runs, so `seq` is dispatch order and an
    // in-flight action has a row. The label comes from the action's payload so
    // that row carries the authored text.
    const payloadLabel = (action.payload as { label?: unknown }).label;
    const reservedLabel =
      typeof payloadLabel === "string" && payloadLabel.length > 0
        ? payloadLabel
        : `${action.executor} ${action.kind}`;
    const handle = deps.subActions?.reserve({
      executor: action.executor,
      kind: action.kind,
      label: reservedLabel,
    });
    let outcome: ExecutorOutcomeFor<A>;
    try {
      outcome = (await instance.execute(action, deps.ctx)) as ExecutorOutcomeFor<A>;
    } catch (error) {
      // Settle on throw too, or the action that failed is missing from the timeline.
      handle?.settle({
        label: reservedLabel,
        status: "failed",
        failureMessage: error instanceof Error ? error.message : String(error),
        cacheStatus: null,
        llm: null,
        evidence: [],
      });
      throw error;
    }
    if (outcome.evidence && outcome.evidence.length > 0) deps.evidence?.add(outcome.evidence);
    if (outcome.diagnostics && outcome.diagnostics.length > 0)
      deps.diagnostics?.add(outcome.diagnostics);
    if (outcome.llm && outcome.llm.length > 0) deps.llm?.add(outcome.llm);
    // `llm` is null unless the executor declared the action model-driven.
    if (handle !== undefined) {
      const detail = outcome.subAction;
      const page = detail?.page ?? writtenPage(outcome.evidence ?? [], deps.writtenScreen);
      handle.settle({
        label: detail?.label ?? reservedLabel,
        status: outcome.status,
        failureMessage: detail?.failureMessage ?? null,
        cacheStatus: detail?.cacheStatus ?? null,
        llm:
          detail?.llm === undefined
            ? null
            : {
                prompt: detail.llm.prompt,
                ...(detail.llm.provider === undefined ? {} : { provider: detail.llm.provider }),
                ...(detail.llm.model === undefined ? {} : { model: detail.llm.model }),
                actionDescription: detail.llm.actionDescription ?? null,
                actions: (detail.llm.actions ?? []).map((a) => ({
                  method: a.method,
                  arguments: a.arguments,
                  selector: a.selector ?? null,
                  description: a.description ?? null,
                })),
              },
        evidence: outcome.evidence ?? [],
        ...(page === undefined ? {} : { page }),
        ...(detail?.highlight === undefined ? {} : { highlight: detail.highlight }),
        ...(detail?.controls === undefined ? {} : { controls: detail.controls }),
      });
    }
    deps.timeline?.write({
      event: "dispatch",
      executor: action.executor,
      kind: action.kind,
      status: outcome.status,
    });
    return outcome;
  };
}

export function createVerbContext(
  deps: DispatchDeps & {
    state?: SessionState;
    sessionInfo?: VerbSessionInfo;
    /** The daemon's per-invocation sink; unit callers get a local one. */
    privateExports?: PrivateExportSink;
    device?: DeviceProfileName;
  },
): VerbContext {
  const timeline = deps.timeline ?? createTimeline();
  const privateExports = deps.privateExports ?? createPrivateExportSink();
  return {
    exportPrivate: (key, value) => privateExports.add(key, value),
    session: deps.sessionInfo ?? {},
    ...(deps.device !== undefined ? { device: deps.device } : {}),
    dispatch: createDispatch({
      executors: deps.executors,
      ctx: deps.ctx,
      timeline,
      ...(deps.evidence !== undefined ? { evidence: deps.evidence } : {}),
      ...(deps.diagnostics !== undefined ? { diagnostics: deps.diagnostics } : {}),
      ...(deps.llm !== undefined ? { llm: deps.llm } : {}),
      ...(deps.subActions !== undefined ? { subActions: deps.subActions } : {}),
      ...(deps.writtenScreen !== undefined ? { writtenScreen: deps.writtenScreen } : {}),
    }),
    state: deps.state ?? createSessionState(),
    timeline,
  };
}
