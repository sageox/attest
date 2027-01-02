// The backend-adapter seam (ADR-004). Core references no adapter, and nothing
// here may assume a shared filesystem: evidence returns through the
// DaemonClient, not through a host directory the session writes into.

import { z } from "zod";
import { AttestError } from "../../app/errors.js";
import type { DeviceProfileName } from "../../contracts/device-profile.js";
import { type Diagnostic, diagnosticSchema } from "../../contracts/diagnostic.js";
import type { JsonObject } from "../../contracts/json.js";
import type { ScenarioOutcome } from "../../contracts/report.js";
import type { RuntimeEnvelope } from "../../contracts/runtime-envelope.js";
import type { DaemonClient } from "../daemon.js";
import type { ExecutorPackage } from "../executor-packages.js";
import { createSecretValueRedactor } from "../redaction.js";
import type { SessionFile } from "../session-files.js";

/**
 * Everything a backend needs to stand up one session. It carries no host path,
 * no credential value and no derived address, so a backend running off this
 * machine can satisfy it (ADR-004 decisions 3–5, 9).
 */
export interface SessionSpec {
  /** Orchestrator-minted; the daemon reports it back on `health()`. */
  sessionId: string;
  persona: string;
  /**
   * The system-under-test address, passed through verbatim (decision 4). It is
   * for adapters whose substrate must route to it, and for the session record.
   * Executors take their address from their own config, never from this field.
   */
  baseUrl: string;
  runId?: string;
  /** Shared across the co-running sessions of one multi-persona scenario. */
  scenarioInstanceId?: string;
  scenarioName?: string;
  /**
   * The device profile this session's scenario instance runs on, set only when
   * the suite runs scenarios per device (`browser.runOn`). A persona the web
   * executor pins in `browser.devices` keeps its own device over this one.
   */
  device?: DeviceProfileName;
  /**
   * Plain environment values resolved by the core. The daemon redacts these
   * values from captured evidence but not from verb results: a low-entropy
   * value (`TIER=pro`) would rewrite unrelated business values there.
   */
  env?: Record<string, string>;
  /**
   * Approved secret names, never values (decision 5). The adapter resolves each
   * name through its substrate's own secret mechanism and places it in the
   * session environment, where the daemon reads it for redaction.
   */
  secretNames?: readonly string[];
  /**
   * Hosts the session may reach, enforced by the adapter (decision 6). Required:
   * an empty list denies all network access on an enforcing backend, so an
   * adapter that forgets the field cannot fail open. A non-empty list is only
   * handed to an adapter that declares
   * {@link BackendCapabilities.enforcesNetworkAllowlist}. Blocked requests are
   * not reported back; they surface as connection errors inside a test.
   */
  allowHosts: readonly string[];
  /**
   * Grant unrestricted egress (ADR-005), needed for a plain-HTTP app because
   * the allowlist matches TLS SNI. `true` or absent, never `false`. Mutually
   * exclusive with a non-empty {@link SessionSpec.allowHosts}, and only handed
   * to an adapter that declares
   * {@link BackendCapabilities.enforcesNetworkAllowlist}.
   */
  allowAllHosts?: true;
  /**
   * Ask for a browser in this session; absence means simulated, and
   * `"simulated"` is never serialized. `"real"` drives pages (web scenarios).
   * `"render"` only draws screens for an executor that declares
   * `browser: "render"`: no page is navigated and nothing about the network
   * changes, so an adapter applies none of its web-only checks. Either is only
   * handed to an adapter that declares
   * {@link BackendCapabilities.supportsRealBrowser}.
   */
  browser?: { mode: "real" | "render" };
  /**
   * Everything the session must be able to read, resolved by the core from the
   * bundle manifest (decision 3): content, session location, and writability.
   * Never a host path; the adapter picks the mechanism (bind mount, copy,
   * upload). Read the bundle root with
   * {@link import("../session-files.js").sessionBundleDirOf} rather than assuming
   * a fixed location.
   */
  files: readonly SessionFile[];
  /**
   * The executor packages the bundle manifest declares, as literal content
   * resolved by the core from the project's install (ADR-004 decisions 3 and
   * 10). The adapter stages each one so the daemon can import it by name from
   * the session runtime, beside an `@sageox/attest` that is that runtime.
   * Omitted or empty when the project registers none. Only handed to an
   * adapter that declares {@link BackendCapabilities.supportsExecutorPackages}.
   */
  executorPackages?: readonly ExecutorPackage[];
}

/**
 * A live session handle. `teardown` must be idempotent. Errors thrown by
 * `teardown` and by `client` reach reports, so the adapter must pass them
 * through {@link redactAdapterError} and wrap the client with
 * {@link withRedactedInvokeErrors}.
 */
export interface ProvisionedSession {
  client: DaemonClient;
  /**
   * `outcome` is the scenario's verdict, when the caller has one. Checks run on
   * the host after every invocation completed, so a backend that keeps a
   * substrate for a later session cannot learn of a failed one any other way,
   * and must treat anything but `"passed"` as unfit to keep.
   */
  teardown(outcome?: ScenarioOutcome): Promise<void>;
  /**
   * The substrate release the session runs on, in the backend's own vocabulary.
   * `null` when the substrate answered "unknown"; omit when the backend has no
   * such concept.
   */
  baseRelease?: string | null;
  /**
   * Facts recorded while provisioning, folded into the scenario report's
   * diagnostics. Informational only: anything above `info` belongs in a
   * provision throw.
   */
  diagnostics?: readonly Diagnostic[];
}

/**
 * What an adapter's substrate can do, declared by the adapter and never
 * inferred by the core (ADR-004 decision 6).
 */
export interface BackendCapabilities {
  /** Stages literal project fixtures at their declared paths read-only before dispatch. Silence refuses fixtures. */
  readonly supportsSessionFixtures?: boolean;
  /**
   * Stages {@link SessionSpec.executorPackages} into the session runtime, where
   * the daemon imports them by name. Silence refuses a project that registers
   * an executor package, before any session is provisioned.
   */
  readonly supportsExecutorPackages?: boolean;
  /**
   * Whether the adapter enforces {@link SessionSpec.allowHosts} as a real
   * network boundary. An adapter that only records or logs the list, or whose
   * sessions run in the host process, declares `false`.
   */
  readonly enforcesNetworkAllowlist: boolean;
  /**
   * Whether the adapter can stand up a real browser when
   * {@link SessionSpec.browser} asks for one. An adapter whose sessions get
   * only the dry-run stub declares `false`.
   */
  readonly supportsRealBrowser: boolean;
}

/** Assumed of an adapter that declares none: every capability is off. */
export const UNDECLARED_BACKEND_CAPABILITIES: BackendCapabilities = Object.freeze({
  enforcesNetworkAllowlist: false,
  supportsRealBrowser: false,
});

/**
 * The backend adapter. `provision` either returns a usable session handle or
 * throws. A throw marked {@link RetryableBootFailure} is followed by one more
 * `provision` with the same spec, so the same session id can be stood up twice.
 */
export interface SessionProvider {
  /** Adapter identity, used verbatim in refusal diagnostics. */
  readonly name?: string;
  /** Absent means {@link UNDECLARED_BACKEND_CAPABILITIES}. */
  readonly capabilities?: BackendCapabilities;
  provision(spec: SessionSpec): Promise<ProvisionedSession>;
  /**
   * Reclaim substrate this backend left behind. Only `attest prune` calls it,
   * never provider construction or a run: leftovers cannot be told apart from a
   * concurrent run's live sessions, so cleanup on the hot path would kill them.
   * Omit it when the substrate has nothing to reclaim.
   */
  cleanup?(): Promise<BackendCleanupResult>;
}

/** What an adapter reclaimed, in its substrate's own words. */
export interface BackendCleanupResult {
  report: string;
}

/** The adapter's declared capabilities, or the fail-closed default. */
export function backendCapabilitiesOf(provider: SessionProvider): BackendCapabilities {
  return provider.capabilities ?? UNDECLARED_BACKEND_CAPABILITIES;
}

/**
 * A `provision` throw that a fresh boot can survive: the substrate died or
 * stalled while booting. The orchestrator retries such a throw once and never
 * an unmarked one, so a refusal (config, image, capability, staging, secrets)
 * fails on its first attempt. Mark a throw only once the adapter has reclaimed
 * everything the attempt stood up: a throwing `provision` hands back no handle,
 * so nothing else can.
 *
 * The literal `"boot"` rather than `true`: SDK errors (the AWS SDK's among them)
 * carry a boolean `retryable` of their own, and an adapter that wraps one must
 * not opt into a retry it never declared.
 */
export interface RetryableBootFailure extends Error {
  readonly retryable: "boot";
}

/** Mark an adapter's provision throw as a {@link RetryableBootFailure}. */
export function retryableBootFailure<E extends Error>(error: E): E & RetryableBootFailure {
  return Object.assign(error, { retryable: "boot" as const });
}

/** Read structurally: `instanceof` fails across duplicated module instances. */
export function isRetryableBootFailure(thrown: unknown): thrown is RetryableBootFailure {
  return thrown instanceof Error && (thrown as { retryable?: unknown }).retryable === "boot";
}

// Defined in ../network-posture.js because the runner may import this layer
// as types only.
export {
  allowAllHostsEnforcementGapMessage,
  networkEnforcementGapMessage,
} from "../network-posture.js";

/** Refusal for a project that registers executor packages on a backend that cannot stage them. */
export function executorPackagesGapMessage(
  packages: readonly string[],
  backendName?: string,
): string {
  const backend =
    backendName !== undefined && backendName !== ""
      ? `the configured backend adapter "${backendName}"`
      : "the configured backend adapter (it declares no name)";
  return `this project registers executors from the package${packages.length === 1 ? "" : "s"} ${packages.join(", ")}, but ${backend} does not declare \`capabilities.supportsExecutorPackages\`, so its sessions could not import them. remedy: configure a backend that stages executor packages (the Shuru adapter does).`;
}

/** Refusal for a real-browser request against a backend that cannot honor it. */
export function realBrowserGapMessage(backendName?: string): string {
  const backend =
    backendName !== undefined && backendName !== ""
      ? `the configured backend adapter "${backendName}"`
      : "the configured backend adapter (it declares no name)";
  return `this run asks for a real browser (web scenarios run against real Chromium by default), but ${backend} cannot stand one up: it does not declare \`capabilities.supportsRealBrowser\`, so its sessions would silently simulate scenarios the report claimed ran for real. remedy: either configure a backend that supports the real browser (the Shuru adapter does), or pass --dry-run to run the web scenarios through the deterministic simulator explicitly.`;
}

/**
 * Mask the secret values this adapter resolved out of an arbitrary throw.
 * Only the adapter holds those values (ADR-004 decision 5), so it must apply
 * this to every throw the core can surface: `provision`, `teardown` and
 * client rejections. `resolvedSecrets` may be empty.
 */
export function redactAdapterError(thrown: unknown, resolvedSecrets: Iterable<string>): Error {
  // Value masking only; the core applies the credential-shape scrubber itself.
  const maskResolved = createSecretValueRedactor(resolvedSecrets);
  const message = maskResolved(thrown instanceof Error ? thrown.message : String(thrown));
  // The original throw must not become `.cause`: loggers and `util.inspect`
  // walk the chain and would reach the unmasked literal. Rebuild it masked.
  const cause = redactCauseChain(thrown, maskResolved);
  const redacted = new Error(message, cause !== undefined ? { cause } : undefined);
  // V8 embeds the unmasked message in `stack`, so the stack is masked too.
  if (thrown instanceof Error && typeof thrown.stack === "string") {
    redacted.stack = maskResolved(thrown.stack);
  }
  // The one property carried over: a literal holds no secret, and the boot
  // retry reads it after this wrapper.
  if (isRetryableBootFailure(thrown)) retryableBootFailure(redacted);
  return redacted;
}

// Deeper causes are dropped rather than follow an unbounded chain.
const MAX_CAUSE_DEPTH = 8;

// Builds fresh errors rather than copying: an arbitrary Error may carry the
// credential in properties this function cannot know (`stderr`, `response`,
// `config`). Only `name`, `message` and `stack` cross, each masked; `name`
// is an ordinary writable string that an SDK may have set from a credential.
function redactCauseChain(
  thrown: unknown,
  mask: (raw: string) => string,
  depth = 0,
  seen: Set<unknown> = new Set(),
): unknown {
  if (!(thrown instanceof Error)) return undefined;
  const original = (thrown as Error & { cause?: unknown }).cause;
  if (original === undefined || original === null) return undefined;
  if (depth >= MAX_CAUSE_DEPTH || seen.has(original)) return undefined;
  seen.add(original);
  if (!(original instanceof Error)) {
    // A non-Error cause is reduced to its masked string form so no unknown
    // properties are carried.
    return new Error(mask(typeof original === "string" ? original : String(original)));
  }
  const nested = redactCauseChain(original, mask, depth + 1, seen);
  const copy = new Error(mask(original.message), nested !== undefined ? { cause: nested } : {});
  copy.name = mask(original.name);
  if (typeof original.stack === "string") copy.stack = mask(original.stack);
  return copy;
}

const IMAGE_ARTIFACT = /\.(?:png|jpe?g|webp|gif)$/i;

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Envelope fields a reader routes on; `maskEnvelope` leaves them unmasked.
const PROTOCOL_FIELDS = new Set([
  "version",
  "status",
  "severity",
  "code",
  "kind",
  "path",
  "executor",
  "cacheStatus",
  "surface",
  "structHash",
  "method",
  "startedAt",
]);
// A page's host is page data, so it is masked, but whole: a marker spliced into
// a name near its 255-character schema bound could overflow it.
const MASKED_HOST = "redacted.invalid";

/**
 * Wrap a daemon client so adapter rejections and results that reach persisted
 * text are masked with the secrets this adapter resolved. Successes are masked
 * too: the guest's own redactor knows only the placeholder of a bound secret,
 * so a bound host that echoes the real value is masked only here. Image
 * artifacts pass through unmasked.
 */
export function withRedactedInvokeErrors(
  client: DaemonClient,
  resolvedSecrets: Iterable<string>,
): DaemonClient {
  const secrets = [...resolvedSecrets];
  const mask = createSecretValueRedactor(secrets);
  // A long digit-only secret echoed as a JSON number prints differently (it is
  // rounded past 2^53, or written in exponent form), so it is matched by value.
  const numericSecrets = new Map(
    // No leading zero: `000003` would map to 3 and mask every unrelated 3.
    secrets
      .filter((secret) => /^[1-9]\d{5,}$/.test(secret))
      .map((secret) => [Number(secret), secret]),
  );
  // Keys too: a host can echo a credential as an object key, and a key that
  // holds a secret names nothing a reader depends on.
  const maskJson = (value: unknown): unknown => {
    if (typeof value === "string") return mask(value);
    if (Array.isArray(value)) return value.map(maskJson);
    if (typeof value === "number") {
      // These are bound credentials, never short learned strings, so matching a
      // number's text masks no ordinary value; an unmatched number keeps its type.
      const numeric = numericSecrets.get(value);
      if (numeric !== undefined) return mask(numeric);
      const text = String(value);
      const masked = mask(text);
      return masked === text ? value : masked;
    }
    if (typeof value !== "object" || value === null) return value;
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) out[mask(key)] = maskJson(item);
    return out;
  };
  // Field names and protocol fields are never rewritten (a secret that spells
  // `completed` must not fail a passed verb). Every other string is masked, so
  // a free-text field added to the schema later is covered by default.
  const maskEnvelope = (value: unknown, field?: string): unknown => {
    if (typeof value === "string") {
      if (field !== undefined && PROTOCOL_FIELDS.has(field)) return value;
      if (field === "host") return mask(value) === value ? value : MASKED_HOST;
      return mask(value);
    }
    if (Array.isArray(value)) return value.map((item) => maskEnvelope(item, field));
    if (typeof value !== "object" || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      out[key] = key === "data" || key === "detail" ? maskJson(item) : maskEnvelope(item, key);
    return out;
  };
  // JSON is masked as text first, in each secret's JSON-escaped spelling too,
  // which keeps the artifact byte for byte. Only a numeric secret needs the
  // parsed form.
  const hasSecretNumber = (value: unknown): boolean =>
    typeof value === "number"
      ? numericSecrets.has(value)
      : Array.isArray(value)
        ? value.some(hasSecretNumber)
        : typeof value === "object" && value !== null && Object.values(value).some(hasSecretNumber);
  const maskJsonText = (text: string): string => {
    const masked = mask(text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return masked; // Not JSON to begin with: text masking is all there is.
    }
    // Re-serialized when text masking is not enough: a secret compared by value,
    // or a marker landing inside a bare number and breaking the JSON.
    if (hasSecretNumber(parsed) || !parsesAsJson(masked)) return JSON.stringify(maskJson(parsed));
    return masked;
  };
  const maskArtifact = (id: string, bytes: Uint8Array): Uint8Array => {
    if (secrets.length === 0) return bytes;
    const name = client.artifacts().find((artifact) => artifact.id === id)?.name ?? "";
    // Anything that is not an image is treated as text; invalid UTF-8 is decoded
    // with replacement characters and masked rather than trusted.
    if (IMAGE_ARTIFACT.test(name)) return bytes;
    const text = new TextDecoder("utf-8").decode(bytes);
    const masked = name.endsWith(".jsonl")
      ? text
          .split("\n")
          .map((line) => (line === "" ? line : maskJsonText(line)))
          .join("\n")
      : name.endsWith(".json")
        ? maskJsonText(text)
        : mask(text);
    return masked === text ? bytes : new TextEncoder().encode(masked);
  };
  return {
    sessionId: client.sessionId,
    health: () => client.health(),
    inventory: () => client.inventory(),
    artifacts: () => client.artifacts(),
    dispose: () => client.dispose(),
    prepareForCollection: async () => {
      try {
        const result = await client.prepareForCollection();
        return {
          diagnostics: result.diagnostics.map(
            (d): Diagnostic => ({
              severity: d.severity,
              code: d.code,
              message: mask(d.message),
              ...(d.detail !== undefined
                ? { detail: maskJsonKeys(d.detail, mask) as JsonObject }
                : {}),
            }),
          ),
        };
      } catch (thrown) {
        throw redactAdapterError(thrown, secrets);
      }
    },
    ...(client.openScreencast !== undefined
      ? // Forwarded only when present: always defining it would make every
        // backend claim a live view. Bound, not re-wrapped: the adapter's
        // implementation reads its own instance state.
        { openScreencast: client.openScreencast.bind(client) }
      : {}),
    readArtifact: async (id) => {
      let bytes: Uint8Array;
      try {
        bytes = await client.readArtifact(id);
      } catch (thrown) {
        throw redactArtifactReadError(thrown, secrets);
      }
      return maskArtifact(id, bytes);
    },
    invoke: async (address, body, options) => {
      let envelope: RuntimeEnvelope;
      try {
        envelope = await client.invoke(address, body, options);
      } catch (thrown) {
        // The call's private inputs are credentials the adapter held too.
        throw redactAdapterError(thrown, [...secrets, ...(options?.privateInputs ?? [])]);
      }
      return secrets.length === 0 ? envelope : (maskEnvelope(envelope) as RuntimeEnvelope);
    },
  };
}

// Keys are masked too: a key can carry an echoed credential.
function maskJsonKeys(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((item) => maskJsonKeys(item, mask));
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value)) out[mask(key)] = maskJsonKeys(item, mask);
  return out;
}

// Unlike `redactAdapterError`, this keeps the structured diagnostics: the
// evidence sink's retry policy routes on each `code`, and flattening would
// make it retry an artifact the session said it does not have. `code` and
// `severity` carry over verbatim; every other string is masked. Detection is
// structural because `instanceof` fails across duplicated module instances.
function redactArtifactReadError(thrown: unknown, resolvedSecrets: Iterable<string>): Error {
  const structured = structuredDiagnosticsOf(thrown);
  if (structured === undefined) return redactAdapterError(thrown, resolvedSecrets);
  const maskResolved = createSecretValueRedactor(resolvedSecrets);
  const redacted = new AttestError(
    // Rebuilt field by field, over an entry the schema has already stripped of
    // unknown keys: an adapter's diagnostic object may carry properties this
    // contract does not name, and copying those forward is exactly the leak
    // masking the message just closed (`redactCauseChain`'s rule, one layer up).
    structured.map((diagnostic) => ({
      severity: diagnostic.severity,
      code: diagnostic.code,
      message: maskResolved(diagnostic.message),
      ...(diagnostic.detail !== undefined
        ? // Strings and keys; the shape is kept, so the JsonObject stays one.
          { detail: maskJsonKeys(diagnostic.detail, maskResolved) as JsonObject }
        : {}),
    })),
    maskResolved(thrown instanceof Error ? thrown.message : String(thrown)),
  );
  // Keep the frames, masked, and attach no `cause`.
  if (thrown instanceof Error && typeof thrown.stack === "string") {
    redacted.stack = maskResolved(thrown.stack);
  }
  return redacted;
}

// Validated because the value crossed an adapter boundary. `.strip()` rather
// than strict: an entry with an extra property keeps its routable `code`, and
// the unmasked extra is dropped.
function structuredDiagnosticsOf(thrown: unknown): Diagnostic[] | undefined {
  const raw = (thrown as { diagnostics?: unknown })?.diagnostics;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const parsed = z.array(diagnosticSchema.strip()).safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
