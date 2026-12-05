import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { withTrimmed } from "./process-output.js";
import { createProcessSupervisor } from "./process-supervisor.js";
import type { ProcessSupervisor, ProgramObservation } from "./process-types.js";
import { programObservation } from "./program-observation.js";
import { readProgramEvents } from "./program-status.js";
import { createSecretRedactor, stripTerminalStyling } from "./redaction.js";

export interface SubprocRunOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Optional stdin payload. Written in one shot then EOF — not for streaming. */
  stdin?: string;
  /** Per-call timeout. Falls back to the runner's `defaultTimeoutMs` when omitted. */
  timeoutMs?: number;
  /** Short label used in diagnostic logs and the on-disk filename. */
  tag?: string;
  /**
   * External abort, wired into the same kill path as the per-call timeout so
   * an outer abort kills the child instead of leaving it running as an orphan.
   */
  signal?: AbortSignal;
}

export interface SubprocResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True iff killed by the per-call timeout. `exitCode` is 124 in that case. */
  timedOut: boolean;
  /**
   * True iff the child never ran: `spawn` threw, or `error` fired before the
   * `spawn` event. `exitCode` is 127 then, but a command that did start may
   * also exit 127, so "not on PATH" wording must key on this flag, not the code.
   */
  spawnFailed: boolean;
  /**
   * The errno code when `spawnFailed`, else null. ENOENT is a missing binary
   * or cwd; EACCES is a present file the session may not execute.
   */
  spawnErrorCode: string | null;
  tag?: string;
  command: string;
  args: string[];
  /** Monotonic 1-based invocation index across the runner's lifetime. */
  ordinal: number;
  /** What the program reported about itself over OSC 7501 / 7577. */
  program: ProgramObservation;
  /**
   * Values Attest put in the child's environment (its OSC 7577 token). The
   * transcript masks them, and so must a caller that draws this run. Never
   * copied into a public result.
   */
  drawSecrets?: string[];
  /**
   * Which streams lost their head to the capture cap, for a caller that draws
   * this run to drop the cut first line as the transcript does. Never copied
   * into a public result.
   */
  truncated?: { stdout: boolean; stderr: boolean };
}

export interface SubprocRecordInput {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  tag?: string;
  cwd?: string;
  /** Recorded keys-only (never values) in the persistent log, same as `run`. */
  env?: Record<string, string>;
}

export interface SubprocRunner extends ProcessSupervisor {
  configureLimits(limits: { maxLiveProcesses: number; maxRetainedProcesses: number }): void;
  run(opts: SubprocRunOptions): Promise<SubprocResult>;
  /** Thread an externally-spawned invocation into the ring (streaming-stdout case). */
  record(input: SubprocRecordInput): SubprocResult;
  /** Most-recent invocations, oldest-first. `n` defaults to the full ring. */
  recent(n?: number): SubprocResult[];
  /** Total invocations seen; survives ring eviction. */
  totalCount(): number;
  recentSince(sinceOrdinal: number): SubprocResult[];
  /**
   * Await every in-flight persistent log write. Writes are fire-and-forget (a
   * `run`/`record` result resolves before its log is on disk), so a caller
   * that needs all evidence flushed must drain first. Never rejects.
   */
  drain(): Promise<void>;
}

export interface CreateSubprocRunnerOptions {
  maxLiveProcesses?: number;
  maxRetainedProcesses?: number;
  secrets?: string[];
  /** Values learned after creation, read live at each flush (see resources.ts). */
  learnedSecrets?: () => Iterable<string>;
  /**
   * Adds to the store `learnedSecrets` reads: each process's OSC 7577 token
   * joins it at launch. Throws when the store cannot hold more.
   */
  learnSecrets?: (values: readonly string[]) => void;
  /** Where per-invocation log files land: `<artifactsDir>/subproc/<ts>-<tag>.log`. */
  artifactsDir: string;
  /** Default per-call timeout. Falls back to {@link DEFAULT_SUBPROC_TIMEOUT_MS}. */
  defaultTimeoutMs?: number;
  recentRingSize?: number;
  /**
   * Session-scoped env merged into every spawned child, under process.env and
   * a per-call `env`. Values must also be passed as `redact` inputs so they
   * are scrubbed from the persisted log.
   */
  defaultEnv?: Record<string, string>;
  /** Redactor applied to args/stdout/stderr before they hit the persistent log. */
  redact?: (raw: string) => string;
  /** When true, skip ALL persistent log writes (diagnostics kill switch). */
  suppressLogs?: boolean;
}

// Per-stream cap on captured output: a runaway command would otherwise OOM the
// long-lived daemon. 2 MiB is well above any legitimate CLI output.
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const DEFAULT_RECENT_RING_SIZE = 50;
const SUBPROC_LOG_SUBDIR = "subproc";

export const DEFAULT_SUBPROC_TIMEOUT_MS = 5 * 60 * 1000;

// 124 = GNU `timeout` exit code; 127 = shell "command not found" (ENOENT).
const TIMEOUT_EXIT_CODE = 124;
const NOT_FOUND_EXIT_CODE = 127;

function logEvent(event: string, details?: Record<string, unknown>): void {
  // stderr, not stdout: the CLI reserves stdout for its machine-read output.
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), event, ...(details ?? {}) })}\n`,
  );
}

// The slug feeds the log filename and the stderr truncation warning, neither
// of which passes through writeLogFile's content redactor. A tag may derive
// from resources.env, so redact before slugifying.
function slugifyTag(
  tag: string | undefined,
  command: string,
  redact: (s: string) => string,
): string {
  const chosen = tag && tag.length > 0 ? tag : path.basename(command);
  const raw = redact(chosen);
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : "subproc";
}

function logFilePath(artifactsDir: string, ordinal: number, slug: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  // The ordinal disambiguates same-tag runs that land in the same millisecond,
  // where the second writeFile would clobber the first's evidence. Zero-padded
  // so the directory listing sorts in invocation order.
  const seq = String(ordinal).padStart(6, "0");
  return path.join(artifactsDir, SUBPROC_LOG_SUBDIR, `${ts}-${seq}-${slug}.log`);
}

function capTailUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let start = buf.length - maxBytes;
  while (start < buf.length && ((buf[start] as number) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/**
 * A stream that lost its head to the cap can open with the rest of a secret
 * whose start went with it, which no redactor can match: its first line is
 * left out. The persisted log applies this to the REDACTED text, so a whole
 * multi-line secret that opens on that line is masked before the line goes.
 */
export function withoutCutLine(text: string, cut: boolean): string {
  if (!cut) return text;
  const lineEnd = text.indexOf("\n");
  return `[earlier output omitted]\n${lineEnd < 0 ? "" : text.slice(lineEnd + 1)}`;
}

export function createSubprocRunner(opts: CreateSubprocRunnerOptions): SubprocRunner {
  const ringSize = opts.recentRingSize ?? DEFAULT_RECENT_RING_SIZE;
  const recentBuf: SubprocResult[] = [];
  let totalCounter = 0;

  // Tracked so `drain()` can await them. `writeLogFile` never rejects.
  const pendingWrites = new Set<Promise<void>>();
  function trackWrite(p: Promise<void>): void {
    pendingWrites.add(p);
    void p.finally(() => pendingWrites.delete(p));
  }
  async function drain(): Promise<void> {
    await Promise.all([...pendingWrites, supervisor.drain()]);
  }

  function pushRecent(result: SubprocResult): void {
    recentBuf.push(result);
    if (recentBuf.length > ringSize) recentBuf.splice(0, recentBuf.length - ringSize);
  }

  const redact = opts.redact ?? ((s: string): string => s);

  // Fail-closed wrapper: a throwing redactor logs once and the field falls back
  // to a placeholder rather than persisting the raw (possibly secret) value.
  function safeRedact(raw: string | (() => string)): string {
    try {
      return redact(typeof raw === "string" ? raw : raw());
    } catch (e) {
      logEvent("subproc_redact_failed", { message: e instanceof Error ? e.message : String(e) });
      return "<redaction-failed>";
    }
  }

  // A stream as the log holds it: colour codes off, then masked. A sequence
  // that runs into a known secret is left, so the value is still matched
  // whole. Reading the secrets is inside the same fail-closed boundary as
  // masking: a log write never rejects, and never falls back to raw output.
  // `own` are values only this run knows (its OSC 7577 token): they are masked
  // in one pass with the session's literals, so a session secret inside one
  // cannot cut it first and leave the rest of it in the log.
  function safeEvidence(raw: string, own: readonly string[] = []): string {
    return safeRedact(() => {
      const literals = [...(opts.secrets ?? []), ...(opts.learnedSecrets?.() ?? []), ...own];
      const plain = stripTerminalStyling(raw, withTrimmed(literals));
      return own.length === 0 ? plain : createSecretRedactor(literals)(plain);
    });
  }

  async function writeLogFile(
    targetPath: string,
    runOpts: {
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
      tag?: string;
    },
    result: SubprocResult,
    cut: { stdout: boolean; stderr: boolean },
  ): Promise<void> {
    // env KEYS only (never values) so in-session secrets never reach disk here.
    const envKeys = runOpts.env ? Object.keys(runOpts.env).sort() : [];
    const lines = [
      "# subproc invocation",
      // Redacted like every other persisted field: an executor deriving a tag
      // from resources.env would otherwise write that secret to disk.
      `tag: ${safeRedact(result.tag ?? "(none)")}`,
      `command: ${safeRedact(result.command)} ${result.args.map(safeRedact).join(" ")}`,
      `cwd: ${safeRedact(runOpts.cwd ?? process.cwd())}`,
      `env_keys: ${envKeys.join(", ")}`,
      `exit_code: ${result.exitCode}`,
      `timed_out: ${result.timedOut}`,
      `duration_ms: ${result.durationMs}`,
      "",
      "--- stdout ---",
      withoutCutLine(safeEvidence(result.stdout, result.drawSecrets), cut.stdout),
      "--- stderr ---",
      withoutCutLine(safeEvidence(result.stderr, result.drawSecrets), cut.stderr),
    ];
    try {
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, lines.join("\n"));
    } catch (e) {
      logEvent("subproc_log_write_failed", {
        path: targetPath,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const supervisor = createProcessSupervisor(opts, () => ++totalCounter);

  async function run(runOpts: SubprocRunOptions): Promise<SubprocResult> {
    const startedAt = performance.now();
    const result = await supervisor.runLegacy(runOpts);
    const completion = result.entry.completion;
    const truncated = {
      stdout: result.entry.ranges.stdout.truncated,
      stderr: result.entry.ranges.stderr.truncated,
    };
    const legacy: SubprocResult = {
      command: runOpts.command,
      args: [...runOpts.args],
      ordinal: result.ordinal,
      stdout: result.entry.stdout,
      stderr: result.entry.stderr,
      exitCode: result.timedOut
        ? TIMEOUT_EXIT_CODE
        : result.spawnErrorCode
          ? NOT_FOUND_EXIT_CODE
          : (completion?.exitCode ?? (completion?.signal ? 128 : 1)),
      durationMs: completion?.durationMs ?? Math.round(performance.now() - startedAt),
      timedOut: result.timedOut,
      spawnFailed: result.spawnErrorCode !== null,
      spawnErrorCode: result.spawnErrorCode,
      program: result.entry.program,
      drawSecrets: result.drawSecrets,
      truncated,
      ...(runOpts.tag !== undefined ? { tag: runOpts.tag } : {}),
    };
    pushRecent(legacy);
    if (!opts.suppressLogs) {
      const slug = slugifyTag(runOpts.tag, runOpts.command, safeRedact);
      trackWrite(
        writeLogFile(
          logFilePath(opts.artifactsDir, result.ordinal, slug),
          runOpts,
          legacy,
          truncated,
        ),
      );
    }
    return legacy;
  }

  function recent(n?: number): SubprocResult[] {
    const want = n ?? ringSize;
    if (want <= 0) return [];
    const start = Math.max(0, recentBuf.length - want);
    return recentBuf.slice(start);
  }

  function totalCount(): number {
    return totalCounter;
  }

  function recentSince(sinceOrdinal: number): SubprocResult[] {
    return recentBuf.filter((r) => r.ordinal > sinceOrdinal);
  }

  function record(input: SubprocRecordInput): SubprocResult {
    totalCounter += 1;
    const result: SubprocResult = {
      exitCode: input.exitCode,
      stdout: capTailUtf8(input.stdout, MAX_STREAM_BYTES),
      stderr: capTailUtf8(input.stderr, MAX_STREAM_BYTES),
      durationMs: input.durationMs,
      timedOut: input.timedOut ?? false,
      // A recorded invocation did run: the caller has its streams.
      spawnFailed: false,
      spawnErrorCode: null,
      tag: input.tag,
      command: input.command,
      args: [...input.args],
      ordinal: totalCounter,
      // Read from the full streams before the cap: a report near the start
      // of a long log still counts.
      program: programObservation(readProgramEvents(input.stdout, input.stderr)),
    };
    pushRecent(result);
    if (!opts.suppressLogs) {
      const slug = slugifyTag(input.tag, input.command, safeRedact);
      const targetLogPath = logFilePath(opts.artifactsDir, result.ordinal, slug);
      trackWrite(
        writeLogFile(
          targetLogPath,
          {
            command: input.command,
            args: [...input.args],
            cwd: input.cwd,
            env: input.env ? { ...input.env } : undefined,
            tag: input.tag,
          },
          result,
          {
            stdout: result.stdout.length < input.stdout.length,
            stderr: result.stderr.length < input.stderr.length,
          },
        ),
      );
    }
    return result;
  }

  return {
    ...supervisor,
    run,
    record,
    recent,
    totalCount,
    recentSince,
    drain,
    close: async () => {
      await supervisor.close();
      await drain();
    },
  };
}
