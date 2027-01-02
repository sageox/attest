import type { BrowserCookies } from "./browser-cookies.js";
import { SessionSecrets, bindSessionSecrets } from "./session-secrets.js";
// In-session daemon. It boots from a loaded bundle and never from the host
// app: this module's import graph must not reach the app config-loading path
// or `attest.server.ts` (a module-graph test enforces it).

import { lstatSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type DiagnosticSink,
  type EvidenceSink,
  type ExecutorInstances,
  type LlmUsageSink,
  type PrivateExportSink,
  type SubActionSink,
  createDiagnosticSink,
  createEvidenceSink,
  createLlmUsageSink,
  createPrivateExportSink,
  createSessionState,
  createSubActionSink,
  createVerbContext,
} from "../app/dispatch.js";
import type { DriverVerb, VerbFn } from "../app/drivers.js";
import { AttestError, offense } from "../app/errors.js";
import { DEVICE_PROFILES, type DeviceProfileName } from "../contracts/device-profile.js";
import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import type { ControlCapture, ControlIdentity } from "../contracts/inventory.js";
import {
  FORBIDDEN_JSON_KEYS,
  type JsonObject,
  type JsonValue,
  findForbiddenKey,
  findJsonViolation,
} from "../contracts/json.js";
import type { ProjectBundleManifest } from "../contracts/project-bundle-manifest.js";
import { type CallAddress, slugSchema } from "../contracts/run-spec.js";
import {
  type LlmUsage,
  type RuntimeEnvelope,
  type RuntimeEnvelopeStatus,
  type SubActionPage,
  type SubActionRecord,
  parseRuntimeEnvelope,
} from "../contracts/runtime-envelope.js";
import { isExecutorEvidenceFileName } from "../executor/evidence.js";
import { type SessionResources, createFixedSessionResources } from "../executor/resources.js";
import type {
  AnyInteractionAction,
  ExecutorContext,
  InteractionExecutor,
} from "../executor/types.js";
import type { BundleModules } from "./bundle-modules.js";
import { DISPOSE_DRAIN_HARD_CAP_MS } from "./cleanup-limits.js";
import { EXECUTOR_EVIDENCE_DIR, createExecutorEvidenceWriter } from "./executor-evidence.js";
import {
  type ExecutorPackageSource,
  bindExecutorPackage,
  sessionRuntimePackages,
} from "./executor-package-binding.js";
import { SECRET_MARKER } from "./redaction.js";
import {
  type BrowserSessionResource,
  type SupervisedResource,
  createBrowserResource,
  createSubprocessResource,
} from "./resources.js";
import { runtimeProvidedFactory } from "./runtime-executors.js";
import { DEFAULT_SUBPROC_TIMEOUT_MS } from "./subproc.js";

/** Wall-clock source. `now()` is epoch milliseconds. */
export interface RuntimeClock {
  now(): number;
}

export type CancelTimer = () => void;

/** Timer source for per-invocation timeouts. */
export interface RuntimeScheduler {
  schedule(delayMs: number, fn: () => void): CancelTimer;
}

const realClock: RuntimeClock = { now: () => Date.now() };

const realScheduler: RuntimeScheduler = {
  schedule(delayMs, fn) {
    const handle = setTimeout(fn, delayMs);
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};

// Headroom between the subprocess per-call cap and the invocation timeout: the
// SIGTERM-to-SIGKILL grace plus capture-and-return overhead must fit inside it.
const INNER_OUTER_TIMEOUT_BUFFER_MS = 60 * 1000;

// Must exceed the subprocess per-call cap: the inner cap has to fire first so
// a hung child is killed inside the verb and returns its captured output,
// instead of a null-data invocation timeout.
export const DEFAULT_INVOCATION_TIMEOUT_MS =
  DEFAULT_SUBPROC_TIMEOUT_MS + INNER_OUTER_TIMEOUT_BUFFER_MS;

// Keeps the subprocess cap strictly below any caller-supplied invocation
// budget, not just the default: a large budget keeps the fixed buffer, a small
// one takes half. A budget too small to hold a positive inner cap is rejected
// at boot rather than silently losing a hung child's output.
export function resolveTimeoutHierarchy(invocationTimeoutMs: number): {
  invocationTimeoutMs: number;
  subprocTimeoutMs: number;
} {
  const derived =
    invocationTimeoutMs > INNER_OUTER_TIMEOUT_BUFFER_MS * 2
      ? invocationTimeoutMs - INNER_OUTER_TIMEOUT_BUFFER_MS
      : Math.ceil(invocationTimeoutMs / 2);
  const subprocTimeoutMs = Math.min(DEFAULT_SUBPROC_TIMEOUT_MS, derived);
  if (!(subprocTimeoutMs > 0 && subprocTimeoutMs < invocationTimeoutMs)) {
    throw AttestError.of(
      offense(
        "attest.runtime.timeout-hierarchy",
        `per-invocation timeout ${invocationTimeoutMs}ms is too small to keep the subprocess per-call cap (${subprocTimeoutMs}ms) strictly inside it; a hung child would time out outside the diagnostic span and lose its captured stdout/stderr`,
        String(invocationTimeoutMs),
      ),
    );
  }
  return { invocationTimeoutMs, subprocTimeoutMs };
}

// After a timeout the orphaned verb can still mutate shared resources, so the
// dispatch queue is held until it settles. The cap stops a wedged verb from
// blocking teardown forever; hitting it invalidates the session.
const DRAIN_HARD_CAP_MS = 60 * 1000;

export interface DaemonHealth {
  sessionId: string;
  /** "ok" while the session accepts invokes; "invalid" once torn down. */
  status: "ok" | "invalid";
  executorCount: number;
  verbCount: number;
  /**
   * The browser this session actually stood up: `"real"` iff the launch seam
   * produced a live page, `"simulated"` for the dry-run stub.
   */
  browser: { mode: "real" | "simulated" };
}

export interface VerbInventoryEntry {
  surface: string;
  module: string;
  verb: string;
}

// `hold` is what the dispatch queue awaits before releasing the next invoke.
// On timeout the envelope ships immediately while `hold` drains the orphaned
// verb, so the caller is not delayed by the drain budget.
interface InvocationResult {
  envelope: RuntimeEnvelope;
  hold?: Promise<unknown>;
  // Set only on a `completed` envelope that exported something.
  privateExports?: Record<string, string>;
}

/**
 * Private export values passed with one invocation. Both fields carry
 * credential values, so an implementation must never log or persist them.
 */
export interface InvokeOptions {
  /**
   * Values the host substituted into `body` from private exports. The session
   * registers each as a secret before the verb runs; the body itself reaches
   * the verb unmasked.
   */
  readonly privateInputs?: readonly string[];
  /**
   * Receives what the verb handed over with `ctx.exportPrivate`, before the
   * invoke resolves and only when the envelope is `completed`. The values are
   * unmasked and are never part of the envelope.
   */
  readonly onPrivateExports?: (exports: Readonly<Record<string, string>>) => void;
}

/**
 * An artifact the session has written. It carries no host path (ADR-004
 * decision 9): `id` is an opaque handle for {@link DaemonClient.readArtifact}.
 */
export interface DaemonArtifact {
  id: string;
  kind: string;
  /** Display name; never resolvable as a host path. */
  name: string;
  /** Size at listing time; a still-growing log can exceed it later. */
  bytes: number;
}

/**
 * One frame of a session's live view. Not an artifact: nothing is written to
 * disk or pulled by the evidence sink, so the live view stays off the run's
 * record (ADR-007).
 */
export interface ScreencastFrame {
  /** ISO timestamp at frame receipt, on the session's clock. */
  ts: string;
  /** Monotone index within the stream; gaps mean dropped frames. */
  seq: number;
  /** Base64 JPEG body, without a `data:` prefix. */
  data: string;
  /** Source viewport, in CSS pixels. */
  width: number;
  height: number;
}

export interface DaemonClient {
  readonly sessionId: string;
  health(): DaemonHealth;
  inventory(): VerbInventoryEntry[];
  /**
   * Serialized against every other invoke on this session. Rejects with an
   * {@link AttestError} once the session is invalid. An adapter forwards
   * `options` to the session and must never log them.
   */
  invoke(
    address: CallAddress,
    body?: JsonObject,
    options?: InvokeOptions,
  ): Promise<RuntimeEnvelope>;
  artifacts(): DaemonArtifact[];
  /**
   * Retrieve one artifact's bytes through the daemon connection, the contract's
   * only transport for evidence (ADR-004 decision 9). Callable at any point in
   * the session's life. Rejects for an unknown id.
   */
  readArtifact(id: string): Promise<Uint8Array>;
  /**
   * Open this session's live frame stream, or answer `null` when it has none.
   * Optional: callers must treat an absent method like a `null` answer.
   * Aborting `signal` or leaving the `for await` must stop the upstream and
   * release whatever the substrate armed to produce frames.
   */
  openScreencast?(signal: AbortSignal): Promise<AsyncIterable<ScreencastFrame> | null>;
  /** Release resources and flush evidence while retaining artifact transport. */
  prepareForCollection(): Promise<{ diagnostics: Diagnostic[] }>;
  dispose(): Promise<void>;
  /**
   * Whether the session was given a secret name or has learned a private value
   * (a private input, a private export, a subprocess-learned secret). Optional:
   * a caller that decides on it must read an absent method as `true`.
   */
  holdsSecrets?(): boolean;
}

export interface CreateDaemonSessionOptions {
  sessionId: string;
  manifest: ProjectBundleManifest;
  modules: BundleModules;
  /** The system-under-test origin, exposed read-only to verbs as `ctx.session.baseUrl`. */
  baseUrl?: string;
  /**
   * The device profile this session presents as, exposed to verbs as
   * `ctx.device` and used to pick a per-device verb's path.
   */
  device?: DeviceProfileName;
  /** Names the scenario in an `attest.device.no-path` diagnostic. */
  scenarioName?: string;
  /**
   * Session-local directory artifacts are written to. The host is never
   * assumed to be able to read it (ADR-004 decision 9).
   */
  artifactsDir: string;
  /**
   * Plain environment values resolved by the core. They are delivered to every
   * subprocess child the session spawns and resolve `{ fromEnv }` executor
   * config; in-process driver code cannot read them from `process.env`. Their
   * values are masked out of captured evidence but not out of envelope `data`.
   */
  env?: Record<string, string>;
  /**
   * Approved secret names (ADR-004 decision 5). The adapter places each value
   * in the session's environment; the daemon looks each name up there via
   * {@link resolveSecret} and masks what it finds. A name the substrate did not
   * populate is covered only by generic credential-shape redaction.
   */
  secretNames?: readonly string[];
  /** Reads an approved secret name from the session environment. Defaults to `process.env`. */
  resolveSecret?: (name: string) => string | undefined;
  /** ADR-002 kill switch: false suppresses all on-disk artifacts. */
  diagnosticsEnabled?: boolean;
  perInvocationTimeoutMs?: number;
  clock?: RuntimeClock;
  scheduler?: RuntimeScheduler;
  /**
   * Where the manifest's executor packages were staged. Defaults to the
   * session runtime's own `node_modules`, where a backend adapter stages them;
   * a host-process harness points it at the tree it materialized.
   */
  executorPackages?: ExecutorPackageSource;
  /**
   * Builds a real browser page. When omitted the browser resource is the
   * ADR-002 dry-run stub. `renderOnly` marks a browser launched only to draw
   * screens: nothing may navigate it, and `web` refuses every action.
   */
  launchBrowser?: () => Promise<{
    page: unknown;
    filesystem?: "shared";
    cookies?: BrowserCookies;
    renderOnly?: true;
    close(): Promise<void>;
  }>;
}

// Surface, module and verb are slugs that cannot contain a space, so the
// joined key is unambiguous.
/**
 * The device's own key, else its family's (a laptop runs the desktop path).
 * `Object.hasOwn` so a device can never read an inherited property of the
 * verb's object. Undefined means the verb has no path for this device.
 */
function verbForDevice(
  verb: DriverVerb,
  device: DeviceProfileName | undefined,
): VerbFn | undefined {
  if (typeof verb === "function") return verb;
  if (device === undefined) return undefined;
  if (Object.hasOwn(verb, device)) return verb[device];
  const { family } = DEVICE_PROFILES[device];
  return Object.hasOwn(verb, family) ? verb[family] : undefined;
}

function addressKey(surface: string, module: string, verb: string): string {
  return `${surface} ${module} ${verb}`;
}

// Substituted for a back-reference so a cyclic value collapses to a finite tree.
const CYCLE_PLACEHOLDER = "[unserializable: circular reference]";

// Redacts keys as well as string leaves: a verb can return a map keyed by a
// secret.
function deepRedact(
  value: JsonValue,
  redact: (s: string) => string,
  // A number is masked only when it equals a secret whole (see numberMatcherWith).
  isSecretNumber: (value: number) => boolean,
  // Tracks ancestors only, so a value shared across sibling branches is still
  // redacted in full. A cyclic diagnostic detail would otherwise overflow the
  // stack before the envelope is parsed.
  seen: WeakSet<object> = new WeakSet(),
): JsonValue {
  if (typeof value === "string") return redact(value);
  if (typeof value === "number") return isSecretNumber(value) ? SECRET_MARKER : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return CYCLE_PLACEHOLDER;
    seen.add(value);
    const out = value.map((v) => deepRedact(v, redact, isSecretNumber, seen));
    seen.delete(value);
    return out;
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return CYCLE_PLACEHOLDER;
    seen.add(value);
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value))
      out[redact(k)] = deepRedact(v, redact, isSecretNumber, seen);
    seen.delete(value);
    return out;
  }
  return value;
}

function redactDiagnostic(
  d: Diagnostic,
  redact: (s: string) => string,
  isSecretNumber: (value: number) => boolean,
): Diagnostic {
  return {
    severity: d.severity,
    code: d.code,
    message: redact(d.message),
    ...(d.detail ? { detail: deepRedact(d.detail, redact, isSecretNumber) as JsonObject } : {}),
  };
}

// Only the label is prose. `kind` and `path` are framework-generated
// identifiers, and redacting them could break their grammar.
function redactEvidenceRef(ref: EvidenceRef, redact: (s: string) => string): EvidenceRef {
  return { ...ref, ...(ref.label !== undefined ? { label: redact(ref.label) } : {}) };
}

function redactPageRoute(route: string, redact: (s: string) => string): string {
  return redact(route)
    .split("/")
    .map((raw) => {
      // A route is a path, so a marker the redactor wrote (an encoded secret
      // matched as is) is spelled the way the decoding pass below spells it.
      const segment = raw.replace(/</g, "%3C").replace(/>/g, "%3E");
      let decoded = segment;
      while (decoded.includes("%")) {
        let next: string;
        try {
          next = decodeURIComponent(decoded);
        } catch {
          // A malformed escape must not hide an otherwise recoverable secret.
          return "%3Credacted%3E";
        }
        if (next === decoded) break;
        const masked = redact(next);
        if (masked !== next) return encodeURIComponent(masked);
        // Nested escapes are still recoverable; each pass shortens the segment.
        decoded = next;
      }
      return segment;
    })
    .join("/");
}

/**
 * The free-text leaves of a control capture take the pass: an accessible name,
 * a container label and a request key can all quote a secret an app rendered.
 * `page` and `sent.path` are URL paths, so they get the per-segment route pass.
 * Values are never collected, so this is the second layer, not the first. Keys
 * are re-sorted and re-deduped because masking can make two of them equal.
 */
export function redactControls(
  controls: ControlCapture,
  redact: (s: string) => string,
): ControlCapture {
  const identity = <T extends ControlIdentity>(control: T): T => ({
    ...control,
    page: control.page === "*" ? control.page : redactPageRoute(control.page, redact),
    container: redact(control.container),
    name: redact(control.name),
  });
  return {
    ...controls,
    ...(controls.offered === undefined
      ? {}
      : {
          offered: controls.offered.map((control) => {
            const masked = identity(control);
            return control.field?.key === undefined
              ? masked
              : { ...masked, field: { ...control.field, key: redact(control.field.key) } };
          }),
        }),
    used: controls.used.map(identity),
    sent: controls.sent.map((sent) => ({
      ...sent,
      path: redactPageRoute(sent.path, redact),
      keys: [...new Set(sent.keys.map(redact))].sort(),
    })),
  };
}

// Selectors take the pass too: they carry element text fragments.
// `executor`, `kind` and `cacheStatus` are framework vocabulary.
function redactSubAction(record: SubActionRecord, redact: (s: string) => string): SubActionRecord {
  return {
    ...record,
    label: redact(record.label),
    failureMessage: record.failureMessage === null ? null : redact(record.failureMessage),
    llm:
      record.llm === null
        ? null
        : {
            prompt: redact(record.llm.prompt),
            ...(record.llm.provider === undefined ? {} : { provider: redact(record.llm.provider) }),
            ...(record.llm.model === undefined ? {} : { model: redact(record.llm.model) }),
            actionDescription:
              record.llm.actionDescription === null ? null : redact(record.llm.actionDescription),
            actions: record.llm.actions.map((a) => ({
              method: a.method,
              arguments: a.arguments.map(redact),
              selector: a.selector === null ? null : redact(a.selector),
              description: a.description === null ? null : redact(a.description),
            })),
          },
    evidence: record.evidence.map((ref) => redactEvidenceRef(ref, redact)),
    // A secret value can sit in a path segment the route template kept. A
    // terminal's route is its command line, so it is masked whole: per-segment
    // URL decoding would rewrite a command's own `%` text.
    ...(record.page === undefined
      ? {}
      : {
          page: {
            ...record.page,
            route:
              record.page.surface === "tui"
                ? redact(record.page.route)
                : redactPageRoute(record.page.route, redact),
            title: redact(record.page.title),
          },
        }),
    ...(record.controls === undefined ? {} : { controls: redactControls(record.controls, redact) }),
    // Authored, but an attribute selector can quote a test value verbatim.
    ...(record.highlight === undefined
      ? {}
      : {
          highlight: record.highlight.map((h) => ({
            selector: redactSelector(h.selector, redact),
            matched: h.matched,
          })),
        }),
  };
}

// A selector can spell a value with CSS escapes, which the plain redactor
// never decodes. Mask the text as written first, then decode and mask again:
// a secret that itself holds a backslash would no longer match after decoding.
function redactSelector(selector: string, redact: (s: string) => string): string {
  const plain = redact(selector);
  const decoded = cssUnescape(plain);
  const masked = redact(decoded);
  return masked === decoded ? plain : masked;
}

/** CSS escapes, per https://www.w3.org/TR/css-syntax-3/#consume-escaped-code-point. */
function cssUnescape(text: string): string {
  return text.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
    (_match, hex: string | undefined, newline: string | undefined, char: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        const invalid = code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff;
        return invalid ? "\uFFFD" : String.fromCodePoint(code);
      }
      // A backslash before a newline continues a quoted string onto the next line.
      return newline !== undefined ? "" : (char ?? "");
    },
  );
}

function serializeThrown(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * Boot a session daemon from a loaded bundle. On any boot failure the created
 * executors are disposed in reverse order and the resources closed before the
 * error propagates.
 */
export async function createDaemonSession(
  options: CreateDaemonSessionOptions,
): Promise<DaemonClient> {
  const clock = options.clock ?? realClock;
  const scheduler = options.scheduler ?? realScheduler;
  // Runs before any resource is created, so a rejected budget has nothing to
  // unwind.
  const { invocationTimeoutMs, subprocTimeoutMs } = resolveTimeoutHierarchy(
    options.perInvocationTimeoutMs ?? DEFAULT_INVOCATION_TIMEOUT_MS,
  );
  // Plain values arrive on the spec; approved secret values are read from the
  // session's own environment, where the adapter put them (ADR-004 decision 5).
  const resolveSecret = options.resolveSecret ?? ((name: string) => process.env[name]);
  const sessionEnv: Record<string, string> = { ...options.env };
  const secretValues: string[] = [];
  for (const name of options.secretNames ?? []) {
    const value = resolveSecret(name);
    if (value !== undefined) {
      sessionEnv[name] = value;
      secretValues.push(value);
    }
  }
  // Evidence redaction covers plain config values as well as secrets.
  const secrets = Object.values(sessionEnv);
  // Env values and learned secrets are one set of literals: a learned value
  // that contains an env value's text is masked whole rather than cut in two.
  const learnedSecrets = new SessionSecrets();
  const redact = learnedSecrets.evidenceRedactorWith(secrets);
  // Envelope `data` is masked against secret values only. Value masking is
  // substring replacement, so low-entropy config (`TIER=pro`) would rewrite
  // business data the runner asserts and exports on.
  const redactValues = learnedSecrets.valueRedactorWith(secretValues);
  const isSecretValueNumber = learnedSecrets.numberMatcherWith(secretValues);
  const isSecretEvidenceNumber = learnedSecrets.numberMatcherWith(secrets);

  // Creation order; teardown and boot-failure unwind reverse it.
  const createdResources: SupervisedResource<{ kind: "browser" | "subprocess" }>[] = [];
  const createdExecutors: InteractionExecutor<AnyInteractionAction>[] = [];

  const cleanupDiagnostics: Diagnostic[] = [];
  async function unwind(): Promise<void> {
    for (const inst of [...createdExecutors].reverse()) {
      try {
        await inst.dispose?.();
      } catch (error) {
        cleanupDiagnostics.push({
          ...offense(
            "attest.session.cleanup-failed",
            `Executor ${String(inst.id)} disposal failed: ${redact(String(error))}`,
            options.sessionId,
          ),
          detail: {
            offender: options.sessionId,
            phase: "executor-dispose",
            executorId: String(inst.id),
          },
        });
        // Best-effort: one failed disposal must not block the rest.
      }
    }
    for (const r of [...createdResources].reverse()) {
      try {
        await r.close();
      } catch (error) {
        cleanupDiagnostics.push({
          ...offense(
            "attest.session.cleanup-failed",
            `Resource ${r.resource.kind} close failed: ${redact(String(error))}`,
            options.sessionId,
          ),
          detail: { offender: options.sessionId, phase: "resource-close", kind: r.resource.kind },
        });
      }
    }
  }

  try {
    const browser: SupervisedResource<BrowserSessionResource> = await createBrowserResource(
      options.launchBrowser,
      {
        artifactsDir: options.artifactsDir,
        redactText: redact,
        ...(options.diagnosticsEnabled !== undefined
          ? { diagnosticsEnabled: options.diagnosticsEnabled }
          : {}),
      },
    );
    createdResources.push(browser);
    const subprocess = createSubprocessResource({
      artifactsDir: options.artifactsDir,
      secrets,
      redactText: redact,
      learnedSecrets: () => learnedSecrets.values,
      learnSecrets: (values) => learnedSecrets.add(values),
      // Delivered to subprocess children, not only to the redactor.
      envBindings: sessionEnv,
      diagnosticsEnabled: options.diagnosticsEnabled,
      // Must fire strictly before the invocation timeout; see `resolveTimeoutHierarchy`.
      defaultTimeoutMs: subprocTimeoutMs,
    });
    createdResources.push(subprocess);

    const resources = createFixedSessionResources(
      {
        browser: browser.resource,
        subprocess: subprocess.resource,
      },
      // `{ fromEnv }` config references resolve against these bindings, not the
      // host process.env, which carries no declared binding under an in-process
      // substrate.
      sessionEnv,
      secretValues,
    );

    bindSessionSecrets(resources, learnedSecrets);

    // Page facts of the native screens executors wrote, by evidence path.
    const writtenScreens = new Map<string, SubActionPage>();
    // Each factory gets its own view, differing only in the evidence writer, so
    // an executor writes into its own channel and no other. The view shares the
    // session's learned-secret registry: a value one executor learns must mask
    // every executor's evidence.
    const executorResources = (executorId: string): SessionResources => {
      const view: SessionResources = {
        ...resources,
        evidence: createExecutorEvidenceWriter({
          executorId,
          artifactsDir: options.artifactsDir,
          ...(options.diagnosticsEnabled !== undefined
            ? { diagnosticsEnabled: options.diagnosticsEnabled }
            : {}),
          redact,
          isSecretNumber: isSecretEvidenceNumber,
          screens: writtenScreens,
        }),
      };
      bindSessionSecrets(view, learnedSecrets);
      return view;
    };

    const instances = new Map<string, InteractionExecutor<AnyInteractionAction>>();
    for (const entry of options.manifest.executors) {
      // Three provenances (ADR-004 D10). A declared executor package binds only
      // through its version-checked staged copy, never through a bundle module
      // of the same id. Otherwise a factory the bundle carries wins, and the
      // session runtime supplies the built-ins, whose `@sageox/attest` module is
      // not resolvable from a bundle directory. A bare specifier with no
      // provenance matches neither and is refused, never imported.
      const factory =
        entry.package !== undefined
          ? await bindExecutorPackage(
              { ...entry, package: entry.package },
              options.executorPackages ?? sessionRuntimePackages,
            )
          : (options.modules.executorFactories.get(entry.id) ??
            runtimeProvidedFactory(entry.runtime));
      if (factory === undefined) {
        throw AttestError.of(
          offense(
            "attest.runtime.missing-executor-factory",
            `bundle declares executor "${entry.id}" with runtime module "${entry.runtime.module}" (export "${entry.runtime.exportName}"), but neither the loaded bundle modules nor the session runtime provide a factory for it; the bundle is incomplete. A package module is loaded only when the bundle declares it as an executor package`,
            entry.id,
          ),
        );
      }
      const instance = await factory(entry.config, executorResources(entry.id));
      // Register for disposal before validating the id, so a wrong-id instance is
      // still disposed on unwind.
      createdExecutors.push(instance);
      // The dispatch map keys on id; a mislabeled factory fails here rather than
      // mis-routing at dispatch.
      if (instance.id !== entry.id) {
        throw AttestError.of(
          offense(
            "attest.runtime.executor-id-mismatch",
            `executor factory for "${entry.id}" produced an instance with id "${String(instance.id)}"; a factory must build the executor it is registered under`,
            entry.id,
            { produced: String(instance.id) },
          ),
        );
      }
      instances.set(entry.id, instance);
    }

    const verbIndex = new Map<string, DriverVerb>();
    // From the driver's `verbsMeta[verb].title`, keyed like verbIndex.
    const verbTitles = new Map<string, string>();
    const inventory: VerbInventoryEntry[] = [];
    for (const driver of options.modules.driverModules) {
      for (const [verb, fn] of Object.entries(driver.exports.verbs)) {
        const key = addressKey(driver.surface, driver.module, verb);
        // Two drivers claiming one address would silently shadow at dispatch.
        if (verbIndex.has(key)) {
          throw AttestError.of(
            offense(
              "attest.runtime.duplicate-verb-address",
              `two drivers registered the verb address "${key}"; each (surface, module, verb) must be unique`,
              driver.module,
              { surface: driver.surface, verb },
            ),
          );
        }
        verbIndex.set(key, fn);
        const title = driver.exports.verbsMeta?.[verb]?.title;
        if (title !== undefined && title.length > 0) verbTitles.set(key, title);
        inventory.push({ surface: driver.surface, module: driver.module, verb });
      }
    }
    inventory.sort((a, b) =>
      `${a.surface} ${a.module} ${a.verb}` < `${b.surface} ${b.module} ${b.verb}` ? -1 : 1,
    );

    const sessionState = createSessionState();
    const verbSessionInfo =
      options.baseUrl !== undefined && options.baseUrl.length > 0
        ? { baseUrl: options.baseUrl }
        : {};

    // A session leaves "ok" for one of two terminal reasons: `invalid` (a timed-out
    // verb could not drain within the hard cap) or `disposed`.
    let invalid: Diagnostic | null = null;
    let disposed = false;
    // Memoized promises, not booleans: a concurrent second caller must await the
    // same in-flight unwind rather than return before it completes.
    let teardownPromise: Promise<void> | null = null;
    let disposePromise: Promise<void> | null = null;
    let preparationPromise: Promise<{ diagnostics: Diagnostic[] }> | null = null;
    // Each invoke chains off the previous one's settlement.
    let queueTail: Promise<unknown> = Promise.resolve();

    function teardownOnce(): Promise<void> {
      if (!teardownPromise) teardownPromise = unwind();
      return teardownPromise;
    }

    // Gives up after `capMs` so a wedged promise cannot block teardown forever.
    function drainOrCap(work: Promise<unknown>, capMs: number): Promise<{ capped: boolean }> {
      return new Promise((resolve) => {
        let settled = false;
        const cancel = scheduler.schedule(capMs, () => {
          if (settled) return;
          settled = true;
          resolve({ capped: true });
        });
        const finish = () => {
          if (settled) return;
          settled = true;
          cancel();
          resolve({ capped: false });
        };
        work.then(finish, finish);
      });
    }

    // Waits for the invocation queue (or the hard cap) before closing shared
    // resources, so teardown never races a verb mid-flight. Setting `disposed`
    // first makes invokes queued after this reject.
    function prepareForCollection(): Promise<{ diagnostics: Diagnostic[] }> {
      if (!preparationPromise) {
        disposed = true;
        preparationPromise = (async () => {
          const drained = await drainOrCap(queueTail, DISPOSE_DRAIN_HARD_CAP_MS);
          if (drained.capped)
            cleanupDiagnostics.push(
              offense(
                "attest.session.cleanup-drain-timeout",
                "Invocation queue did not settle before resource cleanup",
                options.sessionId,
              ),
            );
          const unwound = await drainOrCap(teardownOnce(), DISPOSE_DRAIN_HARD_CAP_MS);
          if (unwound.capped)
            cleanupDiagnostics.push(
              offense(
                "attest.session.cleanup-timeout",
                "Resource cleanup did not finish within the session cleanup bound",
                options.sessionId,
              ),
            );
          return {
            diagnostics: [...cleanupDiagnostics, ...subprocess.resource.cleanupDiagnostics()],
          };
        })();
      }
      return preparationPromise;
    }
    function dispose(): Promise<void> {
      if (!disposePromise) disposePromise = prepareForCollection().then(() => undefined);
      return disposePromise;
    }

    function disposedDiagnostic(): Diagnostic {
      return offense(
        "attest.session.disposed",
        `session ${options.sessionId} has been disposed and cannot accept further invocations`,
        options.sessionId,
      );
    }

    function buildEnvelope(
      status: RuntimeEnvelopeStatus,
      data: JsonValue,
      diagnostics: Diagnostic[],
      startedAtMs: number,
      evidence: readonly EvidenceRef[] = [],
      llm: readonly LlmUsage[] = [],
      extras: { subActions?: readonly SubActionRecord[]; verbTitle?: string } = {},
    ): RuntimeEnvelope {
      const durationMs = Math.max(0, Math.round(clock.now() - startedAtMs));
      // Parse our own output so the emitted envelope is exactly what a wire reader
      // would deserialize.
      return parseRuntimeEnvelope({
        version: 1,
        status,
        // Value-only masking: a verb result is business data the runner asserts and
        // exports on, and shape-scrubbing would corrupt non-secret values.
        data: deepRedact(data, redactValues, isSecretValueNumber),
        diagnostics: diagnostics.map((d) => redactDiagnostic(d, redact, isSecretEvidenceNumber)),
        evidence: evidence.map((ref) => redactEvidenceRef(ref, redact)),
        // The model id is a config string; a key pasted into `web.model` must not
        // reach the report.
        llm: llm.map((usage) => ({ ...usage, model: redact(usage.model) })),
        subActions: (extras.subActions ?? []).map((r) => redactSubAction(r, redact)),
        ...(extras.verbTitle !== undefined ? { verbTitle: redact(extras.verbTitle) } : {}),
        timing: { startedAt: new Date(startedAtMs).toISOString(), durationMs },
      });
    }

    async function runInvocation(
      address: CallAddress,
      body: JsonObject | undefined,
      invokeOptions: InvokeOptions | undefined,
    ): Promise<InvocationResult> {
      const startedAtMs = clock.now();
      // Private inputs become session secrets before anything can echo them. A
      // refused registration fails closed: the verb does not run with a value
      // nothing would mask.
      const privateInputs = invokeOptions?.privateInputs ?? [];
      if (privateInputs.length > 0) {
        try {
          // Single-line only, for the reason createPrivateExportSink states.
          if (privateInputs.some((value) => /[\r\n]/.test(value)))
            throw new Error("multi-line private input");
          learnedSecrets.add(privateInputs);
        } catch {
          return {
            envelope: buildEnvelope(
              "failed",
              null,
              [
                offense(
                  "attest.runtime.private-input-refused",
                  `${address.surface}/${address.module}/${address.verb} did not run: this session refused its private inputs (a multi-line value, or a full secret registry)`,
                  `${address.surface}/${address.module}/${address.verb}`,
                ),
              ],
              startedAtMs,
            ),
          };
        }
      }
      const invocationKey = addressKey(address.surface, address.module, address.verb);
      const declared = verbIndex.get(invocationKey);
      const verbTitle = verbTitles.get(invocationKey);
      const verb = declared === undefined ? undefined : verbForDevice(declared, options.device);
      if (declared !== undefined && verb === undefined) {
        const where = `${address.surface}/${address.module}/${address.verb}`;
        const paths = Object.keys(declared).join(", ");
        // No fallback outside the device's family: a desktop path that happens
        // to pass on a phone would hide that the phone has none of its own.
        return {
          envelope: buildEnvelope(
            "failed",
            null,
            [
              offense(
                "attest.device.no-path",
                `verb ${where} has no path for ${options.device === undefined ? "a session with no device" : `device "${options.device}"`}${options.scenarioName === undefined ? "" : ` in scenario "${options.scenarioName}"`}; it declares paths for: ${paths}. ${options.device === undefined ? "A per-device verb needs a device: set browser.runOn or browser.device." : `Add a ${options.device} key to the verb, or limit the scenario's devices with browser.limits.`}`,
                where,
              ),
            ],
            startedAtMs,
          ),
        };
      }
      if (verb === undefined) {
        return {
          envelope: buildEnvelope(
            "failed",
            null,
            [
              offense(
                "attest.runtime.unknown-verb",
                `no verb registered at ${address.surface}/${address.module}/${address.verb} in this session`,
                `${address.surface}/${address.module}/${address.verb}`,
              ),
            ],
            startedAtMs,
          ),
        };
      }

      const abort = new AbortController();
      let fireTimeout!: () => void;
      const timeoutSignal = new Promise<"timeout">((res) => {
        fireTimeout = () => res("timeout");
      });
      const cancel = scheduler.schedule(invocationTimeoutMs, () => {
        abort.abort();
        fireTimeout();
      });

      const ctx: ExecutorContext = { signal: abort.signal };
      // Diagnostics collected here take the envelope's value-and-shape-scrubbed
      // channel, whether or not the verb echoes them into its own data.
      const evidenceSink: EvidenceSink = createEvidenceSink();
      const diagnosticSink: DiagnosticSink = createDiagnosticSink();
      // The usage, sub-action and private-export sinks are collected on every
      // settlement path: a verb that timed out or threw still spent its tokens.
      const llmSink: LlmUsageSink = createLlmUsageSink();
      const subActionSink: SubActionSink = createSubActionSink(() => clock.now());
      // Each private export is a session secret from the moment it is added. The
      // sink's own copy leaves beside the envelope, past the value masking.
      const privateExportSink: PrivateExportSink = createPrivateExportSink((value) =>
        learnedSecrets.add([value]),
      );
      const verbCtx = createVerbContext({
        executors: instances as ExecutorInstances,
        ctx,
        state: sessionState,
        sessionInfo: verbSessionInfo,
        ...(options.device !== undefined ? { device: options.device } : {}),
        evidence: evidenceSink,
        diagnostics: diagnosticSink,
        llm: llmSink,
        subActions: subActionSink,
        privateExports: privateExportSink,
        writtenScreen: (path) => writtenScreens.get(path),
      });
      const envelopeExtras = (): { subActions: SubActionRecord[]; verbTitle?: string } => ({
        subActions: subActionSink.collected(),
        ...(verbTitle !== undefined ? { verbTitle } : {}),
      });

      // A throw becomes a value to race, never an unhandled rejection if the
      // timeout wins first.
      const verbRun: Promise<{ kind: "value"; raw: unknown } | { kind: "error"; error: unknown }> =
        (async () => {
          try {
            return { kind: "value", raw: await verb(verbCtx, body) };
          } catch (error) {
            return { kind: "error", error };
          }
        })();

      const outcome = await Promise.race([verbRun, timeoutSignal]);

      if (outcome === "timeout") {
        cancel(); // the invocation timer already fired; release its handle
        const timeoutEnvelope = buildEnvelope(
          "timeout",
          null,
          [
            offense(
              "attest.runtime.invocation-timeout",
              `invocation of ${address.surface}/${address.module}/${address.verb} exceeded its ${invocationTimeoutMs}ms timeout`,
              `${address.surface}/${address.module}/${address.verb}`,
            ),
            // Actions that completed before the timeout still report their diagnostics
            // and evidence.
            ...diagnosticSink.collected(),
          ],
          startedAtMs,
          evidenceSink.collected(),
          llmSink.collected(),
          envelopeExtras(),
        );
        // The caller gets its timeout envelope now; the queue tail holds this
        // continuation so the next invoke cannot race the orphaned verb. A verb that
        // hits the cap invalidates the session and tears it down.
        const hold = (async () => {
          const { capped } = await drainOrCap(verbRun, DRAIN_HARD_CAP_MS);
          if (capped) {
            invalid = offense(
              "attest.session.invalid",
              `session ${options.sessionId} was invalidated: invocation of ${address.surface}/${address.module}/${address.verb} exceeded its ${invocationTimeoutMs}ms timeout and could not drain within ${DRAIN_HARD_CAP_MS}ms`,
              options.sessionId,
            );
            await teardownOnce();
            return;
          }
          // The settled orphan's subprocess log write is fire-and-forget and may
          // still be in flight. Hold the queue until it lands so the next
          // invocation's flush and dispose's drain both see the file. The capped
          // branch needs no equivalent: closing the subprocess resource drains it.
          await drainOrCap(subprocess.resource.drain(), DRAIN_HARD_CAP_MS);
        })();
        return { envelope: timeoutEnvelope, hold };
      }

      cancel();

      // The subprocess runner writes its per-invocation log fire-and-forget, and
      // the host lists artifacts the moment an invoke returns; an artifact missing
      // from that listing produces no diagnostic. So the envelope waits for the
      // log writes, capped so a wedged filesystem cannot hold it, and a capped
      // flush is reported on the envelope.
      const flush = await drainOrCap(subprocess.resource.drain(), DRAIN_HARD_CAP_MS);
      if (flush.capped) {
        diagnosticSink.add([
          {
            severity: "warning",
            code: "attest.runtime.evidence-flush-capped",
            message: `subprocess log flush for ${address.surface}/${address.module}/${address.verb} did not complete within ${DRAIN_HARD_CAP_MS}ms; the artifact listing may be missing this invocation's subprocess log`,
            detail: { offender: `${address.surface}/${address.module}/${address.verb}` },
          },
        ]);
      }

      if (outcome.kind === "error") {
        return {
          envelope: buildEnvelope(
            "failed",
            null,
            [
              offense(
                "attest.runtime.verb-threw",
                `verb ${address.surface}/${address.module}/${address.verb} threw: ${serializeThrown(outcome.error)}`,
                `${address.surface}/${address.module}/${address.verb}`,
              ),
              // After the runtime offense, so diagnostics[0] stays the verb-threw code.
              ...diagnosticSink.collected(),
            ],
            startedAtMs,
            evidenceSink.collected(),
            llmSink.collected(),
            envelopeExtras(),
          ),
        };
      }

      const violation = findJsonViolation(outcome.raw);
      if (violation) {
        return {
          envelope: buildEnvelope(
            "failed",
            null,
            [
              offense(
                "attest.runtime.non-json-result",
                `verb ${address.surface}/${address.module}/${address.verb} returned a non-JSON value (${violation.reason} at ${violation.path}); driver results must be JSON-serializable`,
                `${address.surface}/${address.module}/${address.verb}`,
                { path: violation.path },
              ),
              ...diagnosticSink.collected(),
            ],
            startedAtMs,
            evidenceSink.collected(),
            llmSink.collected(),
            envelopeExtras(),
          ),
        };
      }

      // Prototype-pollution keys are legal JSON, so findJsonViolation passes them,
      // but the envelope's forbidden-key sweep would throw inside buildEnvelope and
      // reject the invoke with a raw error instead of a `failed` envelope.
      const forbiddenKeyPath = findForbiddenKey(outcome.raw, "$");
      if (forbiddenKeyPath) {
        return {
          envelope: buildEnvelope(
            "failed",
            null,
            [
              offense(
                "attest.runtime.forbidden-result-key",
                `verb ${address.surface}/${address.module}/${address.verb} returned a result with a prototype-pollution key at ${forbiddenKeyPath} (keys ${[...FORBIDDEN_JSON_KEYS].join(", ")} are rejected on the wire); driver results must not use them`,
                `${address.surface}/${address.module}/${address.verb}`,
                { path: forbiddenKeyPath },
              ),
              ...diagnosticSink.collected(),
            ],
            startedAtMs,
            evidenceSink.collected(),
            llmSink.collected(),
            envelopeExtras(),
          ),
        };
      }

      const privateExports = privateExportSink.collected();
      return {
        envelope: buildEnvelope(
          "completed",
          (outcome.raw ?? null) as JsonValue,
          diagnosticSink.collected(),
          startedAtMs,
          evidenceSink.collected(),
          llmSink.collected(),
          envelopeExtras(),
        ),
        ...(Object.keys(privateExports).length > 0 ? { privateExports } : {}),
      };
    }

    function invoke(
      address: CallAddress,
      body?: JsonObject,
      invokeOptions?: InvokeOptions,
    ): Promise<RuntimeEnvelope> {
      // Chain off the previous settlement, success or failure.
      const started = queueTail.then(
        () => gate(address, body, invokeOptions),
        () => gate(address, body, invokeOptions),
      );
      // The tail also waits for the optional post-response `hold`, while the
      // caller gets the envelope as soon as `started` resolves. Chained twice so
      // queueTail never rejects.
      queueTail = started
        .then(
          (result) => result.hold,
          () => undefined,
        )
        .then(
          () => undefined,
          () => undefined,
        );
      return started.then((result) => {
        if (result.privateExports !== undefined)
          invokeOptions?.onPrivateExports?.(result.privateExports);
        return result.envelope;
      });
    }

    // The checks run inside the queued task, not at enqueue time, so an invoke
    // queued before the session was invalidated or disposed still rejects.
    async function gate(
      address: CallAddress,
      body: JsonObject | undefined,
      invokeOptions: InvokeOptions | undefined,
    ): Promise<InvocationResult> {
      if (disposed) {
        throw new AttestError(
          [disposedDiagnostic()],
          `session ${options.sessionId} has been disposed and cannot accept further invocations`,
        );
      }
      if (invalid) {
        throw new AttestError(
          [invalid],
          `session ${options.sessionId} is invalid and cannot accept further invocations`,
        );
      }
      return runInvocation(address, body, invokeOptions);
    }

    return {
      sessionId: options.sessionId,
      health() {
        return {
          sessionId: options.sessionId,
          status: invalid || disposed ? "invalid" : "ok",
          executorCount: instances.size,
          verbCount: verbIndex.size,
          browser: { mode: browser.resource.dryRun ? "simulated" : "real" },
        };
      },
      inventory() {
        return inventory.map((e) => ({ ...e }));
      },
      invoke,
      // A point-in-time view. The completeness barrier is the invoke path: a
      // listing taken after an invoke returned carries that invocation's
      // subprocess evidence.
      artifacts() {
        return listArtifacts(options.artifactsDir);
      },
      async readArtifact(id: string): Promise<Uint8Array> {
        return readArtifact(options.artifactsDir, id);
      },
      prepareForCollection,
      dispose,
      // Names, not resolved values: a named secret the environment lacks is
      // still a session that was meant to hold one.
      holdsSecrets: () =>
        (options.secretNames ?? []).length > 0 || learnedSecrets.values.length > 0,
    };
  } catch (bootError) {
    await unwind();
    // A boot error can embed a secret value in its message, and the daemon is
    // the only layer holding the values; the orchestrator and runner persist the
    // message verbatim.
    throw redactBootError(bootError, redact, isSecretEvidenceNumber);
  }
}

// Preserves the error type so downstream `instanceof` checks hold: an
// AttestError is rebuilt, any other Error has its message scrubbed in place.
function redactBootError(
  e: unknown,
  redact: (s: string) => string,
  isSecretNumber: (value: number) => boolean,
): unknown {
  if (e instanceof AttestError) {
    return new AttestError(
      e.diagnostics.map((d) => redactDiagnostic(d, redact, isSecretNumber)),
      redact(e.message),
    );
  }
  if (e instanceof Error) {
    e.message = redact(e.message);
    return e;
  }
  return redact(String(e));
}

// Which session-local directory and extension pairs are served over the
// daemon connection. Listing resolves only through this table and
// `readArtifact` only through the listing, so a file outside a channel or an
// id with a traversal segment is not addressable (ADR-004 decision 9).
const ARTIFACT_CHANNELS = [
  { dir: "subproc", ext: ".log", kind: "subproc-log" },
  { dir: "subproc", ext: ".json", kind: "subproc" },
  { dir: "web", ext: ".png", kind: "web-screenshot" },
  { dir: "web", ext: ".html", kind: "web-dom" },
  { dir: "web", ext: ".log", kind: "web-console" },
  // One `web/network.jsonl` per session. No EvidenceRef names it, so listing is
  // the only thing that makes it reachable.
  { dir: "web", ext: ".jsonl", kind: "web-network" },
  { dir: "screen", ext: ".png", kind: "screen-render" },
] as const;

// `dir` and `name` stay off the wire shape so an id is never reinterpreted
// as a path fragment.
interface ListedArtifact {
  artifact: DaemonArtifact;
  dir: string;
  name: string;
}

// Executor channels (ADR-008 D2): `x/<executor-id>/<name>.<format>`, one level
// deep. A folder that is not an executor-id slug, a name the writer could not
// have made, a subfolder and a link are all left out, so the listing serves
// only what an evidence writer wrote. `lstat`, because a link in a channel
// would serve a file from outside the session's evidence.
function listExecutorChannels(artifactsDir: string): ListedArtifact[] {
  const out: ListedArtifact[] = [];
  const root = join(artifactsDir, EXECUTOR_EVIDENCE_DIR);
  let ids: string[];
  try {
    ids = readdirSync(root);
  } catch {
    // No executor has written evidence yet.
    return out;
  }
  for (const id of ids.filter((name) => slugSchema.safeParse(name).success).sort()) {
    const dir = join(root, id);
    let names: string[];
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.filter(isExecutorEvidenceFileName).sort()) {
      let bytes = 0;
      try {
        const stat = lstatSync(join(dir, name));
        if (!stat.isFile()) continue;
        bytes = stat.size;
      } catch {
        // Raced with removal: listed at zero bytes, as the fixed channels do.
      }
      const channel = `${EXECUTOR_EVIDENCE_DIR}/${id}`;
      out.push({
        artifact: { id: `${channel}/${name}`, name, kind: "executor-evidence", bytes },
        dir: channel,
        name,
      });
    }
  }
  return out;
}

function listArtifactEntries(artifactsDir: string): ListedArtifact[] {
  const out: ListedArtifact[] = [];
  for (const channel of ARTIFACT_CHANNELS) {
    const dir = join(artifactsDir, channel.dir);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      // Nothing written on this channel yet.
      continue;
    }
    for (const name of names.filter((n) => n.endsWith(channel.ext)).sort()) {
      let bytes = 0;
      try {
        bytes = statSync(join(dir, name)).size;
      } catch {
        // Raced with removal: report it at zero bytes rather than drop evidence the
        // caller can still try to read.
      }
      out.push({
        artifact: { id: `${channel.dir}/${name}`, name, kind: channel.kind, bytes },
        dir: channel.dir,
        name,
      });
    }
  }
  out.push(...listExecutorChannels(artifactsDir));
  return out;
}

/** Exported for tests: what a session can hand back is exactly what this lists. */
export function listArtifacts(artifactsDir: string): DaemonArtifact[] {
  return listArtifactEntries(artifactsDir).map((e) => e.artifact);
}

async function readArtifact(artifactsDir: string, id: string): Promise<Uint8Array> {
  // Resolve through the listing rather than joining the id onto the dir: the
  // id crosses a transport, and as a path fragment `../../etc/passwd` would
  // be readable.
  const match = listArtifactEntries(artifactsDir).find((e) => e.artifact.id === id);
  if (match === undefined) {
    throw AttestError.of(
      offense("attest.runtime.unknown-artifact", `session has no artifact with id "${id}"`, id),
    );
  }
  return readFile(join(artifactsDir, match.dir, match.name));
}
