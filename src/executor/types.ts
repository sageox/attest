import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import type { ControlCapture } from "../contracts/inventory.js";
import type { JsonObject } from "../contracts/json.js";
import type {
  LlmUsage,
  RuntimeEnvelopeStatus,
  SubActionPage,
} from "../contracts/runtime-envelope.js";

/**
 * An action is plain JSON data: constructing one performs no I/O. Dispatch
 * routes it by `action.executor` to a live executor instance.
 */

export type ExecutorId = string;

/**
 * Phantom key carrying each action family's result type. A real runtime symbol
 * so ESM re-exports stay real bindings, but it is never assigned on an action.
 */
export const executorResult: unique symbol = Symbol("attest.executorResult");

export interface InteractionAction<
  E extends ExecutorId,
  K extends string,
  Payload extends JsonObject,
  Raw,
> {
  executor: E;
  kind: K;
  payload: Payload;
  /** Type-only; never serialized (see {@link executorResult}). */
  readonly [executorResult]?: Raw;
}

export type AnyInteractionAction = InteractionAction<ExecutorId, string, JsonObject, unknown>;

/** The result type an action family's dispatch resolves to. */
export type RawOf<A> = A extends InteractionAction<ExecutorId, string, JsonObject, infer Raw>
  ? Raw
  : never;

// `never[]` params so any concrete constructor signature is assignable.
export type ActionConstructor<A> = (...args: never[]) => A;
export type ActionConstructors<A> = Record<string, ActionConstructor<A>>;

export type MaybePromise<T> = T | Promise<T>;

/** Evidence kinds an executor captures around interactions. Kinds are open
 *  kebab-case slugs that each executor declares. */
export interface EvidencePolicy {
  before?: readonly string[];
  after?: readonly string[];
  onFailure?: readonly string[];
}

export type CapturePhase = keyof EvidencePolicy;

/**
 * Infrastructure lifecycle only: a `completed` outcome whose raw data encodes
 * an HTTP 404 is normal; assertions decide pass or fail.
 */
export type ExecutorOutcomeStatus = RuntimeEnvelopeStatus;

/**
 * The executor's half of a sub-action timeline row. The dispatch router adds
 * seq, status, duration and evidence attribution.
 */
export interface SubActionDetail {
  /** Human description; the router falls back to the action's key text. */
  label?: string;
  /** Plan-cache decision ("hit" | "miss" | "bypass"), when one was made. */
  cacheStatus?: string;
  /** Redaction-safe prose. */
  failureMessage?: string;
  /** Present only for LLM-driven actions. `prompt` is the authored instruction,
   *  unsubstituted; the executor must variable-redact (`%name%`) the `actions`
   *  arguments before they enter this record. */
  llm?: {
    prompt: string;
    provider?: string;
    model?: string;
    actionDescription?: string;
    actions?: { method: string; arguments: string[]; selector?: string; description?: string }[];
  };
  /** Page facts read beside the action's screenshot; best-effort. */
  page?: SubActionPage;
  /** What a web `inspect` outlined in its screenshot, per selector; best-effort. */
  highlight?: { selector: string; matched: number }[];
  /** Controls offered, used and sent by a web action; only with `browser.runOn`. */
  controls?: ControlCapture;
}

export interface ExecutorOutcome<Raw> {
  status: ExecutorOutcomeStatus;
  raw: Raw;
  diagnostics?: Diagnostic[];
  evidence?: EvidenceRef[];
  subAction?: SubActionDetail;
  /** One record per LLM-capable call the action made, all-zero records
   *  included. Absent and `[]` mean the same. */
  llm?: LlmUsage[];
}

export type ExecutorOutcomeFor<A extends AnyInteractionAction> = ExecutorOutcome<RawOf<A>>;

/** Per-invocation context handed to `execute`. */
export interface ExecutorContext {
  /** Aborted when the invocation times out; executors should stop work. */
  readonly signal: AbortSignal;
}

export interface InteractionExecutor<Action extends AnyInteractionAction> {
  id: Action["executor"];
  execute<A extends Action>(action: A, ctx: ExecutorContext): Promise<ExecutorOutcome<RawOf<A>>>;
  capture?(phase: CapturePhase, ctx: ExecutorContext): Promise<EvidenceRef[]>;
  /** Releases only executor-owned resources — never borrowed session ones. */
  dispose?(): MaybePromise<void>;
}
