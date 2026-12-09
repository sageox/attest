// ADR-002: redaction, artifact routing, and the diagnostics kill switch live
// inside these resource constructors, never in executors.

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BrowserCookies } from "./browser-cookies.js";

import type { BrowserResource, SubprocessResource } from "../executor/resources.js";
import { createSecretRedactor, redactJsonlText } from "./redaction.js";
import { type SubprocRunner, createSubprocRunner } from "./subproc.js";

/** A constructed resource plus the daemon's forcible teardown handle. */
export interface SupervisedResource<R> {
  resource: R;
  close(): Promise<void>;
}

/**
 * Under dry-run, `page` is a Proxy that throws an actionable error on any real
 * property access; no browser is launched.
 */
export interface BrowserSessionResource extends BrowserResource {
  readonly dryRun: boolean;
  /** Shared by every web executor leasing this resource, including queued dispatches. */
  readonly operations?: BrowserOperations;
  /** Explicit launch capability: Chromium and the executor share session paths.
   * Absence refuses path selection, including remote/borrowed browsers. */
  readonly filesystem?: "shared";
  readonly cookies?: BrowserCookies;
  /**
   * Chromium launched only to draw screens (`browser: "render"`). Navigating
   * it would skip every check a real-browser session passes, so `web` refuses
   * every action against it.
   */
  readonly renderOnly?: true;
  readonly page: unknown;
  /**
   * Absent when the session was built without an artifacts directory; the
   * executor then captures nothing and emits no refs.
   */
  readonly evidence?: BrowserEvidenceWriter;
}

/**
 * `write` resolves `"written"` only after the bytes are durably in place, so
 * an EvidenceRef can enter the envelope strictly after its file exists. An I/O
 * failure rejects.
 *
 * - `"suppressed"`: the diagnostics kill switch is on. Checked first; the
 *   caller emits no ref and no warning.
 * - `"empty"`: the capture produced zero bytes. Nothing is written, because
 *   the runner's evidence sink reads a zero-byte artifact as a failed pull.
 *   The caller emits no ref and decides whether the channel owes a warning.
 */
export interface BrowserEvidenceWriter {
  write(
    relPath: string,
    payload: Uint8Array | string,
    format?: EvidencePayloadFormat,
  ): Promise<"written" | "suppressed" | "empty">;
}

/**
 * How a text payload is redacted on its way to disk; binary payloads ignore it.
 *
 * - `"text"` (default): the redactor runs over the whole payload.
 * - `"jsonl"`: the redactor runs per decoded string leaf and each record is
 *   re-serialized, because the free-text shape rules can run past a JSON
 *   string's closing quote and emit unparseable lines. See `redactJsonlText`.
 */
export type EvidencePayloadFormat = "text" | "jsonl";

export interface BrowserEvidenceOptions {
  /** Absolute directory evidence is written under; refs' relative paths resolve here. */
  artifactsDir: string;
  /** Diagnostics kill switch (ADR-002): false suppresses all on-disk writes. */
  diagnosticsEnabled?: boolean;
  /** Applied to text payloads before they land on disk. Binary payloads pass through. */
  redactText?: (text: string) => string;
}

/**
 * Write-then-rename, because `web/network.jsonl` is rewritten on every action
 * while the runner's evidence sink may be pulling it: a plain write would let
 * a reader see a truncated snapshot.
 *
 * The temp name ends in `.tmp` because the daemon's artifact channel table
 * matches by extension, so a temp file left by a crash is never listed or
 * pulled as a session artifact.
 */
export async function writeFileAtomically(
  target: string,
  bytes: Uint8Array | string,
): Promise<void> {
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

function createBrowserEvidenceWriter(opts: BrowserEvidenceOptions): BrowserEvidenceWriter {
  return {
    async write(relPath, payload, format) {
      // The kill switch is checked before the capture outcome.
      if (opts.diagnosticsEnabled === false) return "suppressed";
      if (payload.length === 0) return "empty";
      const target = join(opts.artifactsDir, relPath);
      await mkdir(dirname(target), { recursive: true });
      const redact = opts.redactText;
      const bytes =
        typeof payload !== "string" || redact === undefined
          ? payload
          : format === "jsonl"
            ? redactJsonlText(payload, redact)
            : redact(payload);
      await writeFileAtomically(target, bytes);
      return "written";
    },
  };
}

function createDryRunPageStub(): unknown {
  return new Proxy(
    { __dryRun: true as const },
    {
      get(_t, prop) {
        if (prop === "__dryRun") return true;
        // Symbols and `then` return undefined: throwing there breaks
        // console.log and await chains.
        if (typeof prop === "symbol") return undefined;
        if (prop === "then") return undefined;
        // Coercion and inspection hooks stay silent too: a throw here would
        // mask the real verb failure the caller is trying to log.
        if (
          prop === "toString" ||
          prop === "toJSON" ||
          prop === "valueOf" ||
          prop === "constructor"
        ) {
          return undefined;
        }
        throw new Error(
          `dry-run browser stub: no real browser in this session; a verb tried to access page.${String(prop)}. Web execution against a real browser lands in a later epic; run web scenarios through the dry-run seam until then.`,
        );
      },
    },
  );
}

/** Resource invalidation is permanent: a raced promise is not a drained browser. */
export interface BrowserOperations {
  readonly invalid: boolean;
  run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T>;
  track<T>(operation: Promise<T>): Promise<T>;
  invalidate(): void;
}

function browserOperations(close: () => Promise<void>): BrowserOperations {
  let invalid = false;
  let tail: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  return {
    get invalid() {
      return invalid;
    },
    async run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
      const previous = tail;
      let release = () => {};
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      let removeAbort = () => {};
      try {
        if (previous)
          await Promise.race([
            previous,
            new Promise<never>((_, reject) => {
              const aborted = () => reject(new Error("web queued operation aborted"));
              signal.addEventListener("abort", aborted, { once: true });
              removeAbort = () => signal.removeEventListener("abort", aborted);
              if (signal.aborted) aborted();
            }),
          ]);
        signal.throwIfAborted();
        if (invalid)
          throw new Error("web browser resource is invalid after an abandoned operation");
        return await operation();
      } finally {
        removeAbort();
        // An aborted waiter cannot let its successor overtake the current owner.
        if (previous) void previous.then(release);
        else release();
      }
    },
    track<T>(operation: Promise<T>): Promise<T> {
      pending.add(operation);
      // Keeps the operation tracked until it settles, independently of the
      // timeout wrapper returned to the daemon's verb drain.
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return operation;
    },
    invalidate() {
      invalid = true;
      // `invalid` is set synchronously before close yields, so queued actions
      // and a second dispatch in the same verb both refuse this resource.
      void close().catch(() => undefined);
    },
  };
}

/**
 * `launch` builds the real page and its teardown; when omitted the resource is
 * the dry-run stub with a no-op close.
 */
export function createBrowserResource(
  launch?: () => Promise<{
    page: unknown;
    filesystem?: "shared";
    cookies?: BrowserCookies;
    renderOnly?: true;
    close(): Promise<void>;
  }>,
  evidenceOpts?: BrowserEvidenceOptions,
): Promise<SupervisedResource<BrowserSessionResource>> {
  const evidence =
    evidenceOpts !== undefined ? { evidence: createBrowserEvidenceWriter(evidenceOpts) } : {};
  if (launch) {
    return launch().then(({ page, close, filesystem, cookies, renderOnly }) => {
      let closing: Promise<void> | undefined;
      const closeOnce = () => {
        closing ??= Promise.resolve().then(close);
        return closing;
      };
      const operations = browserOperations(closeOnce);
      return {
        resource: {
          kind: "browser" as const,
          dryRun: false,
          page,
          filesystem,
          cookies,
          ...(renderOnly === true ? { renderOnly } : {}),
          operations,
          ...evidence,
        },
        close: closeOnce,
      };
    });
  }
  return Promise.resolve({
    resource: { kind: "browser", dryRun: true, page: createDryRunPageStub(), ...evidence },
    close: async () => undefined,
  });
}

export interface SubprocessSessionResource extends SubprocessResource, SubprocRunner {}

export interface CreateSubprocessResourceOptions {
  /** Absolute directory the runner writes per-invocation logs under. */
  artifactsDir: string;
  /** Approved env-binding secret values, masked in every artifact the runner writes. */
  secrets?: Iterable<string>;
  redactText?: (text: string) => string;
  /** Secret values learned after resource creation, read live at every flush. */
  learnedSecrets?: () => Iterable<string>;
  /** Adds to the store `learnedSecrets` reads (each child's OSC 7577 token). */
  learnSecrets?: (values: readonly string[]) => void;
  /**
   * Approved env bindings delivered to every spawned child's `process.env`.
   * In-process driver and executor code does not get a session-scoped
   * `process.env` from this.
   */
  envBindings?: Record<string, string>;
  diagnosticsEnabled?: boolean;
  defaultTimeoutMs?: number;
}

export function createSubprocessResource(
  opts: CreateSubprocessResourceOptions,
): SupervisedResource<SubprocessSessionResource> {
  // Materialize once: an iterable may be a single-use secret generator.
  const secrets = [...(opts.secrets ?? [])];
  // The fallback redactor must also mask values learned later.
  const learned = opts.learnedSecrets;
  const redact =
    opts.redactText ??
    (learned === undefined
      ? createSecretRedactor(secrets)
      : (text: string) => createSecretRedactor([...secrets, ...learned()])(text));
  const runner = createSubprocRunner({
    artifactsDir: opts.artifactsDir,
    redact,
    secrets,
    ...(opts.learnedSecrets !== undefined ? { learnedSecrets: opts.learnedSecrets } : {}),
    ...(opts.learnSecrets !== undefined ? { learnSecrets: opts.learnSecrets } : {}),
    suppressLogs: opts.diagnosticsEnabled === false,
    ...(opts.envBindings !== undefined ? { defaultEnv: opts.envBindings } : {}),
    ...(opts.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: opts.defaultTimeoutMs } : {}),
  });
  return {
    resource: { kind: "subprocess", ...runner },
    // Stops children the resource still owns before evidence collection.
    close: () => runner.close(),
  };
}
