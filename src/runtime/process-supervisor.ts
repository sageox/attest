import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { processSnapshotSchema } from "../contracts/cli-process.js";
import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import { ProcessFault, ProcessOutputHistory, compileProcessPattern } from "./process-output.js";
import type {
  ProcessActionOptions,
  ProcessActionResult,
  ProcessObservation,
  ProcessStartOptions,
  ProcessStatusWait,
  ProcessSupervisor,
  ProcessWait,
  ProcessWriteRaw,
} from "./process-types.js";
import {
  PROGRAM_RESUME_TOKEN_ENV,
  describeStatusWait,
  findProgramStatus,
  maskProgramObservation,
  matchesStatusWait,
  programObservation,
} from "./program-observation.js";
import {
  type ProgramEvent,
  type ProgramStatusEvent,
  ProgramStatusReader,
  newProgramResumeToken,
} from "./program-status.js";
import { createSecretRedactor } from "./redaction.js";
import type { CreateSubprocRunnerOptions } from "./subproc.js";

// Give cooperative shutdown one second, then bound even broken pipe cleanup.
const TERMINATE_GRACE_MS = 1000;
const CLEANUP_CAP_MS = 5000;
// Responsive cleanup observation without a busy loop during the TERM grace.
const GROUP_POLL_MS = 20;
const DEFAULT_TIMEOUT_MS = 300_000;
interface Entry {
  handle: string;
  ordinal: number;
  options: ProcessStartOptions;
  child: ChildProcessWithoutNullStreams | null;
  pid: number | null;
  groupPending: boolean;
  cleanupWarned: boolean;
  startedAt: number;
  spawned: boolean;
  exit: { code: number | null; signal: string | null } | null;
  spawnError: NodeJS.ErrnoException | null;
  stdout: ProcessOutputHistory;
  stderr: ProcessOutputHistory;
  /** OSC 7501 / 7577 reports read from both streams as they arrive. */
  program: ProgramStatusReader;
  /** This process's OSC 7577 token; "" when the caller opted out. */
  resumeToken: string;
  /** The session's redactor with this process's token in the same pass. */
  redact: (text: string) => string;
  /** Status waits in progress; the reader hands each accepted report to them. */
  statusWaiters: Set<StatusWaiter>;
  completion: ProcessObservation["completion"];
  listeners: Set<() => void>;
  revision: number;
  terminalEvidence?: Promise<EvidenceRef[]>;
  startEvidence: EvidenceRef[];
  lifetime?: NodeJS.Timeout;
  stopping?: Promise<void>;
  terminationReason: string | null;
  writeTail: Promise<unknown>;
  stdinBytes: number;
  legacy: boolean;
}
interface StatusWaiter {
  wait: ProcessStatusWait["status"];
  found: ProgramStatusEvent | null;
}
export interface InternalProcessSupervisor extends ProcessSupervisor {
  drain(): Promise<void>;
  configureLimits(limits: { maxLiveProcesses: number; maxRetainedProcesses: number }): void;
  runLegacy(options: ProcessStartOptions): Promise<{
    entry: ProcessObservation;
    ordinal: number;
    spawnErrorCode: string | null;
    timedOut: boolean;
    /** Values only Attest put in the child's environment (its OSC 7577 token). */
    drawSecrets: string[];
  }>;
}
export function createProcessSupervisor(
  opts: CreateSubprocRunnerOptions,
  reserveOrdinal: () => number,
): InternalProcessSupervisor {
  const generation = randomUUID();
  const entries = new Map<string, Entry>();
  const writes = new Set<Promise<unknown>>();
  const diagnostics: Diagnostic[] = [];
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let maxLive = opts.maxLiveProcesses ?? 8;
  let maxRetained = opts.maxRetainedProcesses ?? 50;
  const secrets = (opts.secrets ?? []).filter(Boolean);
  // Live: a value learned while a process runs must frame its later output.
  const learned = opts.learnedSecrets;
  const knownSecrets =
    learned === undefined
      ? () => secrets
      : () => [...new Set([...secrets, ...learned()])].filter(Boolean);
  const redact = (text: string): string => {
    try {
      return opts.redact?.(text) ?? text;
    } catch {
      return "<redaction-failed>";
    }
  };
  /**
   * The session's literals plus values only one process knows (its OSC 7577
   * token), compiled as ONE set over the original text. Chained after the
   * session's redactor, the token pass would find a token that holds a
   * session value (`amber` in `amber-quartz-violet-cobalt`) already cut and
   * leave the rest of it. The session's redactor is these same rules over
   * `secrets` and the learned values, so this replaces it rather than
   * following it.
   */
  function withSecrets(extra: readonly string[]): (text: string) => string {
    if (extra.length === 0) return redact;
    let compiledFor: readonly string[] = [];
    let compiled: ((text: string) => string) | undefined;
    return (text) => {
      try {
        const literals = [...knownSecrets(), ...extra];
        // Rebuilt only when a value was learned since: histories mask on
        // every flushed line, and compiling expands every secret's spellings.
        if (
          compiled === undefined ||
          literals.length !== compiledFor.length ||
          literals.some((value, index) => value !== compiledFor[index])
        ) {
          compiled = createSecretRedactor(literals);
          compiledFor = literals;
        }
        return compiled(text);
      } catch {
        return "<redaction-failed>";
      }
    };
  }
  const diagnostic = (
    code: string,
    message: string,
    severity: Diagnostic["severity"] = "error",
  ): Diagnostic => ({ code: `attest.cli.${code}`, message: redact(message), severity });
  function fault(error: unknown): Diagnostic {
    return diagnostic(
      error instanceof ProcessFault ? error.code : "process-error",
      error instanceof Error ? error.message : String(error),
    );
  }
  function track<T>(promise: Promise<T>): Promise<T> {
    writes.add(promise);
    void promise.finally(() => writes.delete(promise));
    return promise;
  }
  function notify(e: Entry): void {
    for (const fn of [...e.listeners]) fn();
  }
  function observation(e?: Entry): ProcessObservation {
    return {
      handle: e && !e.spawnError ? e.handle : null,
      completion: e?.completion ? structuredClone(e.completion) : null,
      stdout: e?.stdout.text ?? "",
      stderr: e?.stderr.text ?? "",
      ranges: {
        stdout: e?.stdout.range() ?? { start: 0, end: 0, truncated: false },
        stderr: e?.stderr.range() ?? { start: 0, end: 0, truncated: false },
      },
      program: programObservation(e?.program),
    };
  }
  function lookup(handle: string): Entry {
    const e = entries.get(handle);
    if (!e) throw new ProcessFault("invalid-handle", "Unknown, foreign, or expired process handle");
    return e;
  }
  function snapshot(e: Entry, operation: string): Promise<EvidenceRef[]> {
    if (opts.suppressLogs || e.legacy) return Promise.resolve([]);
    if (e.completion && e.terminalEvidence) return e.terminalEvidence;
    const relative = `subproc/process-${e.handle}-${String(++e.revision).padStart(6, "0")}.json`;
    const target = path.join(opts.artifactsDir, relative);
    const data = {
      format: "attest.cli.process.v1",
      handle: e.handle,
      ordinal: e.ordinal,
      revision: e.revision,
      operation,
      command: redact(e.options.command),
      args: e.options.args?.map(redact) ?? [],
      cwd: redact(e.options.cwd ?? process.cwd()),
      tag: redact(e.options.tag ?? ""),
      envKeys: Object.keys(e.options.env ?? {}).sort(),
      stdinBytes: e.stdinBytes,
      completion: e.completion
        ? { ...e.completion, stdout: e.stdout.evidenceText(), stderr: e.stderr.evidenceText() }
        : null,
      stdout: e.stdout.evidenceText(),
      stderr: e.stderr.evidenceText(),
      // Read straight from the histories: observation() would clone the
      // program history only to keep its ranges.
      ranges: { stdout: e.stdout.range(), stderr: e.stderr.range() },
      program: maskProgramObservation(programObservation(e.program), e.redact),
    };
    // Checked before it is written: the evidence contract is strict, and a
    // snapshot that breaks it must never reach disk as if it were valid.
    const checked = processSnapshotSchema.safeParse(data);
    if (!checked.success) {
      diagnostics.push(
        diagnostic(
          "evidence-write-failed",
          "Process evidence did not match its contract and was not published",
          "warning",
        ),
      );
      return Promise.resolve([]);
    }
    // Freeze bytes before the first await: subsequent output cannot rewrite history.
    const bytes = JSON.stringify(data, null, 2);
    const pending = track(
      (async (): Promise<EvidenceRef[]> => {
        try {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(`${target}.tmp`, bytes);
          await rename(`${target}.tmp`, target);
          return [{ kind: "subproc", path: relative, label: `CLI ${operation}` }];
        } catch (error) {
          diagnostics.push(
            diagnostic(
              "evidence-write-failed",
              `Could not publish process evidence: ${String(error)}`,
              "warning",
            ),
          );
          return [];
        }
      })(),
    );
    if (e.completion) e.terminalEvidence = pending;
    return pending;
  }
  function evict(): void {
    const finished = [...entries.values()].filter(
      (e) => !e.groupPending && (e.completion || e.spawnError),
    );
    // Completion insertion order, rather than start order, defines oldest final.
    while (finished.length > maxRetained) {
      const first = finished.shift();
      if (first) entries.delete(first.handle);
    }
  }
  function send(e: Entry, signal: NodeJS.Signals): void {
    if (!e.pid) return;
    try {
      if (process.platform === "win32") e.child?.kill(signal);
      else process.kill(-e.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  function groupAlive(e: Entry): boolean {
    if (!e.pid || process.platform === "win32") return !e.completion && !e.spawnError;
    try {
      process.kill(-e.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
  function terminate(e: Entry, reason: string): Promise<void> {
    if (e.spawnError || (e.completion && !groupAlive(e))) return Promise.resolve();
    if (e.stopping) return e.stopping;
    e.terminationReason = reason;
    e.groupPending = true;
    if (e.completion) e.completion = { ...e.completion, terminationReason: reason };
    e.stopping = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(escalation);
        clearTimeout(cap);
        clearInterval(poll);
        e.listeners.delete(check);
        if (!error) {
          e.groupPending = false;
          e.pid = null;
          evict();
        }
        if (error) reject(error);
        else resolve();
      };
      const check = (): void => {
        if ((e.completion || e.spawnError) && !groupAlive(e)) finish();
      };
      // Descendants can close their pipes and ignore TERM. Keep the group ID
      // until signal-zero confirms the group is gone, even after root close.
      const escalation = setTimeout(() => {
        try {
          send(e, "SIGKILL");
        } catch (error) {
          finish(error);
        }
      }, TERMINATE_GRACE_MS);
      const cap = setTimeout(
        () =>
          finish(
            new ProcessFault(
              "cleanup-unconfirmed",
              `Could not confirm process-group cleanup within ${CLEANUP_CAP_MS}ms (${e.handle})`,
            ),
          ),
        CLEANUP_CAP_MS,
      );
      // Poll only during bounded cleanup: descendants do not emit root events.
      const poll = setInterval(check, GROUP_POLL_MS);
      e.listeners.add(check);
      try {
        send(e, "SIGTERM");
      } catch (error) {
        finish(error);
      }
      check();
    });
    return e.stopping;
  }
  function launch(options: ProcessStartOptions, legacy = false): Entry {
    if (closing) throw new ProcessFault("resource-closing", "Subprocess resource is closing");
    if (options.signal?.aborted)
      throw new ProcessFault("aborted", "Invocation was already aborted");
    if (!legacy && process.platform !== "darwin" && process.platform !== "linux")
      throw new ProcessFault("unsupported-platform", "Live CLI processes require macOS or Linux");
    if (
      [...entries.values()].filter((e) => (!e.completion || e.groupPending) && !e.spawnError)
        .length >= maxLive
    )
      throw new ProcessFault("process-limit", `Session already owns ${maxLive} live processes`);
    // Every process gets its own OSC 7577 token, replacing any the host
    // inherited from a real terminal (Rex sets one): a program under test
    // must never be able to register a resume command with the terminal
    // Attest itself runs in. A caller's own value is kept, and "" opts out.
    const given = options.env?.[PROGRAM_RESUME_TOKEN_ENV];
    const resumeToken = given ?? newProgramResumeToken();
    // The spec lets the token exist only in the child's environment, so a
    // child that prints its environment must not put it in evidence either.
    const tokenSecrets = resumeToken ? [resumeToken] : [];
    // It also becomes a session secret, so a driver that returns what the
    // child printed has it masked in the envelope's data; the raw output the
    // driver reads keeps it. A registry too full to take it refuses the
    // launch, as a refused private input refuses its verb: the child never
    // gets a value nothing would mask.
    if (resumeToken && opts.learnSecrets !== undefined) {
      try {
        opts.learnSecrets(tokenSecrets);
      } catch {
        throw new ProcessFault(
          "secret-registry-full",
          "The session's secret registry cannot hold this process's OSC 7577 token",
        );
      }
    }
    const ordinal = reserveOrdinal();
    const historyRedact = withSecrets(tokenSecrets);
    const historySecrets = () => [...knownSecrets(), ...tokenSecrets];
    const statusWaiters = new Set<StatusWaiter>();
    const onAccept = (event: ProgramEvent): void => {
      // Checked per report, not per chunk: one chunk can carry more reports
      // than the reader's log keeps, and the match must not be evicted first.
      for (const waiter of statusWaiters)
        if (
          waiter.found === null &&
          (waiter.wait.after === undefined || event.seq > waiter.wait.after) &&
          matchesStatusWait(event, waiter.wait)
        )
          waiter.found = event;
    };
    const e: Entry = {
      handle: `${generation}-${ordinal}`,
      ordinal,
      options: {
        ...options,
        args: [...(options.args ?? [])],
        ...(options.env ? { env: { ...options.env } } : {}),
      },
      child: null,
      pid: null,
      groupPending: false,
      cleanupWarned: false,
      startedAt: performance.now(),
      spawned: false,
      exit: null,
      spawnError: null,
      stdout: new ProcessOutputHistory(
        historyRedact,
        historySecrets,
        !legacy && !opts.suppressLogs,
      ),
      stderr: new ProcessOutputHistory(
        historyRedact,
        historySecrets,
        !legacy && !opts.suppressLogs,
      ),
      program: new ProgramStatusReader(resumeToken ? { resumeToken, onAccept } : { onAccept }),
      resumeToken,
      redact: historyRedact,
      statusWaiters,
      completion: null,
      listeners: new Set(),
      revision: 0,
      startEvidence: [],
      terminationReason: null,
      writeTail: Promise.resolve(),
      stdinBytes: 0,
      legacy,
    };
    entries.set(e.handle, e);
    const failed = (error: NodeJS.ErrnoException): void => {
      e.spawnError = error;
      e.stderr.append(Buffer.from(error.message));
      e.stdout.finish();
      e.stderr.finish();
      clearTimeout(e.lifetime);
      notify(e);
      evict();
    };
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, ...opts.defaultEnv, ...options.env };
      // Windows environment names ignore case, so an inherited `osc7577_token`
      // is the same variable: every spelling goes before the one Attest sets.
      for (const name of Object.keys(env))
        if (
          name === PROGRAM_RESUME_TOKEN_ENV ||
          (process.platform === "win32" && name.toUpperCase() === PROGRAM_RESUME_TOKEN_ENV)
        )
          delete env[name];
      if (e.resumeToken) env[PROGRAM_RESUME_TOKEN_ENV] = e.resumeToken;
      const child = spawn(options.command, options.args ?? [], {
        cwd: options.cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      e.child = child;
      e.pid = child.pid ?? null;
      child.once("spawn", () => {
        e.spawned = true;
        notify(e);
      });
      child.on("error", (error) => {
        if (!e.spawned) failed(error);
        else {
          e.stderr.append(
            Buffer.from(`${(error as NodeJS.ErrnoException).code ?? "ESPAWN"}: ${error.message}`),
          );
          diagnostics.push(fault(error));
          notify(e);
        }
      });
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream].on("data", (chunk: Buffer) => {
          e[stream].append(chunk);
          e.program.feed(stream, chunk);
          notify(e);
        });
        child[stream].once("end", () => {
          e[stream].finish();
          e.program.end(stream);
          notify(e);
        });
        child[stream].on("error", () => {
          e[stream].finish();
          e.program.end(stream);
          notify(e);
        });
      }
      // All writes also watch errors individually; this permanent listener covers
      // EPIPE arriving between calls so it cannot become an unhandled exception.
      child.stdin.on("error", () => undefined);
      // Root exit and pipe closure differ when descendants inherit output.
      child.once("exit", (code, signal) => {
        e.exit = { code, signal };
        notify(e);
      });
      child.once("close", (exitCode, signal) => {
        if (e.spawnError) return;
        if (!e.stdout.ended) e.stdout.finish();
        if (!e.stderr.ended) e.stderr.finish();
        clearTimeout(e.lifetime);
        e.child = null;
        const { stdout, stderr, ranges } = observation(e);
        e.completion = {
          stdout,
          stderr,
          ranges,
          exitCode,
          signal,
          terminationReason: e.terminationReason,
          durationMs: Math.round(performance.now() - e.startedAt),
        };
        // Normal legacy completion may intentionally leave a background helper.
        // Cancellation still owns the whole group until cleanup is confirmed.
        if (e.legacy && !e.stopping) {
          e.pid = null;
        } else if (groupAlive(e)) {
          if (!e.stopping) {
            void terminate(e, "descendants-after-exit").then(
              () => {
                if (e.cleanupWarned) return;
                e.cleanupWarned = true;
                diagnostics.push(
                  diagnostic(
                    "unfinished-process-cleaned",
                    `Exited CLI left descendants; cleaned process group ${e.handle}`,
                    "warning",
                  ),
                );
              },
              (error) => diagnostics.push(fault(error)),
            );
          }
        } else {
          e.pid = null;
          e.groupPending = false;
        }
        entries.delete(e.handle);
        entries.set(e.handle, e);
        void snapshot(e, "finalization");
        notify(e);
        evict();
      });
      e.lifetime = setTimeout(() => {
        void terminate(e, "lifetime-expired").catch((error) => diagnostics.push(fault(error)));
      }, options.maxLifetimeMs ?? DEFAULT_TIMEOUT_MS);
      e.lifetime.unref();
    } catch (error) {
      failed(error as NodeJS.ErrnoException);
    }
    return e;
  }
  async function awaitCondition<T>(
    e: Entry,
    options: { timeoutMs?: number; signal?: AbortSignal },
    inspect: () => T | undefined,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let aborting = false;
      const finish = (value: T | undefined, error?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        e.listeners.delete(check);
        options.signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const check = (): void => {
        if (aborting) return;
        try {
          const value = inspect();
          if (value !== undefined) finish(value);
        } catch (error) {
          finish(undefined, error);
        }
      };
      const abort = (): void => {
        aborting = true;
        clearTimeout(timer);
        void terminate(e, "invocation-aborted").then(
          () => finish(undefined, new ProcessFault("aborted", "Invocation aborted")),
          (error) => finish(undefined, error),
        );
      };
      const timer = setTimeout(
        () =>
          finish(
            undefined,
            new ProcessFault("timeout", "Action deadline expired; process remains available"),
          ),
        options.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
      // Registration and history inspection share one synchronous turn, preventing
      // output arriving in a check/subscribe gap and leaving a waiter asleep.
      e.listeners.add(check);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      else check();
    });
  }
  async function match(
    e: Entry,
    options: ProcessWait & { timeoutMs?: number; signal?: AbortSignal },
  ) {
    const regex = compileProcessPattern(options);
    return awaitCondition(e, options, () => {
      const history = e[options.stream ?? "stdout"];
      const found = history.match(e.handle, options, regex);
      if (found) return found;
      if (history.ended)
        throw new ProcessFault(
          "output-not-observed",
          `Selected output stream ended before the requested output was observed${e.exit ? `; child exit ${e.exit.code ?? e.exit.signal}` : ""}`,
        );
      return undefined;
    });
  }
  async function statusMatch(
    e: Entry,
    options: ProcessStatusWait & { timeoutMs?: number; signal?: AbortSignal },
  ) {
    // Registered before the first check, so a report accepted from here on is
    // seen even if the reader's log has evicted it by the time we look.
    const waiter: StatusWaiter = { wait: options.status, found: null };
    e.statusWaiters.add(waiter);
    try {
      return await awaitCondition(e, options, () => {
        // The waiter's capture first: one chunk can evict it from the history
        // and leave a later match there, which is not the first one.
        const found = waiter.found ?? findProgramStatus(e.program, options.status);
        if (found) return found;
        // Both streams closed: nothing more can be reported.
        if (e.stdout.ended && e.stderr.ended)
          throw new ProcessFault(
            "status-not-observed",
            `Output ended before the program reported ${describeStatusWait(options.status)}${e.exit ? `; child exit ${e.exit.code ?? e.exit.signal}` : ""}`,
          );
        return undefined;
      });
    } finally {
      e.statusWaiters.delete(waiter);
    }
  }
  async function input(
    e: Entry,
    text: string,
    end: boolean,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<number> {
    if (options.signal?.aborted) {
      await terminate(e, "invocation-aborted");
      throw new ProcessFault("aborted", "Invocation aborted before write");
    }
    let cancelled = false;
    let invalidateStdin: ((error: ProcessFault) => void) | undefined;
    let result: { bytes: number } | { error: unknown } | undefined;
    const write = e.writeTail.then(
      () =>
        new Promise<void>((resolve) => {
          if (cancelled) {
            resolve();
            return;
          }
          const stdin = e.child?.stdin;
          if (!stdin || stdin.destroyed || stdin.writableEnded || e.completion) {
            result = { error: new ProcessFault("stdin-closed", "Process stdin is closed") };
            resolve();
            notify(e);
            return;
          }
          const finish = (error?: Error | null): void => {
            stdin.removeListener("error", onError);
            stdin.removeListener("close", onClose);
            if (result) return;
            if (error) result = { error };
            else {
              const bytes = Buffer.byteLength(text);
              e.stdinBytes += bytes;
              result = { bytes };
            }
            resolve();
            notify(e);
          };
          const onError = (error: Error): void => finish(error);
          const onClose = (): void =>
            finish(new ProcessFault("stdin-closed", "Process stdin closed during write"));
          stdin.once("error", onError);
          stdin.once("close", onClose);
          invalidateStdin = (error) => {
            // OS pipe writes cannot be rolled back. Destroy before releasing
            // the queue so no retry can append to an ambiguously delivered input.
            stdin.destroy(error);
            finish(error);
          };
          try {
            if (end) stdin.end(text, () => finish());
            else stdin.write(text, (error) => finish(error));
          } catch (error) {
            finish(error as Error);
          }
        }),
    );
    e.writeTail = write;
    try {
      return await awaitCondition(e, options, () => {
        if (!result) return undefined;
        if ("error" in result) throw result.error;
        return result.bytes;
      });
    } catch (error) {
      cancelled = true;
      if (invalidateStdin && error instanceof ProcessFault && error.code === "timeout") {
        const timeout = new ProcessFault(
          "timeout",
          "Stdin write timed out; input may have been partially delivered. Stdin is now closed; start a new process before retrying input.",
        );
        invalidateStdin(timeout);
        throw timeout;
      }
      throw error;
    } finally {
      cancelled = true;
    }
  }
  async function publishAction(e: Entry | undefined, operation: string, signal?: AbortSignal) {
    let cancellation: Promise<void> | undefined;
    const abort = (): void => {
      if (e) cancellation = terminate(e, "invocation-aborted");
      // Attach immediately: publication may be delayed while cleanup rejects.
      void cancellation?.catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const raw = observation(e);
    try {
      const evidence = e ? await snapshot(e, operation) : [];
      if (signal?.aborted) {
        await cancellation;
        return {
          raw: observation(e),
          evidence: e ? await snapshot(e, operation) : evidence,
          aborted: true,
        };
      }
      return { raw, evidence, aborted: false };
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  async function perform<T extends object>(
    operation: string,
    options: ProcessActionOptions,
    extra: T,
    work: (e: Entry) => Promise<T>,
  ): Promise<ProcessActionResult<ProcessObservation & T>> {
    let e: Entry | undefined;
    let details = extra;
    let status: ProcessActionResult["status"] = "completed";
    const actionDiagnostics: Diagnostic[] = [];
    try {
      e = lookup(options.handle);
      if (options.signal?.aborted) {
        await terminate(e, "invocation-aborted");
        throw new ProcessFault("aborted", "Invocation aborted");
      }
      details = await work(e);
    } catch (error) {
      status =
        error instanceof ProcessFault && ["timeout", "aborted"].includes(error.code)
          ? "timeout"
          : "failed";
      actionDiagnostics.push(fault(error));
    }
    const before = diagnostics.length;
    let published: Awaited<ReturnType<typeof publishAction>> | undefined;
    try {
      published = await publishAction(e, operation, options.signal);
      if (published.aborted && status !== "failed") status = "timeout";
    } catch (error) {
      status = "failed";
      actionDiagnostics.push(fault(error));
    }
    return {
      status,
      raw: { ...(published?.raw ?? observation(e)), ...details },
      diagnostics: [...actionDiagnostics, ...diagnostics.slice(before)],
      evidence: published?.evidence ?? [],
    };
  }

  const api: InternalProcessSupervisor = {
    configureLimits(limits) {
      if (
        ![limits.maxLiveProcesses, limits.maxRetainedProcesses].every(
          (n) => Number.isSafeInteger(n) && n > 0,
        )
      )
        throw new Error("Process limits must be positive integers");
      maxLive = limits.maxLiveProcesses;
      maxRetained = limits.maxRetainedProcesses;
      evict();
    },
    async start(options) {
      let e: Entry | undefined;
      let found = null;
      let status: ProcessActionResult["status"] = "completed";
      const actionDiagnostics: Diagnostic[] = [];
      const deadline =
        performance.now() + (options.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
      const remaining = () => ({
        signal: options.signal,
        timeoutMs: Math.max(1, deadline - performance.now()),
      });
      try {
        if (options.until) compileProcessPattern(options.until);
        e = launch(options);
        await awaitCondition(e, remaining(), () => {
          if (e?.spawnError) throw e.spawnError;
          return e?.spawned ? true : undefined;
        });
        if (options.stdin !== undefined || options.keepStdinOpen === false)
          await input(e, options.stdin ?? "", options.keepStdinOpen === false, remaining());
        if (options.until) found = await match(e, { ...options.until, ...remaining() });
      } catch (error) {
        status =
          error instanceof ProcessFault && ["timeout", "aborted"].includes(error.code)
            ? "timeout"
            : "failed";
        actionDiagnostics.push(fault(error));
        if (e) {
          try {
            await terminate(e, "start-failed");
          } catch (cleanup) {
            status = "failed";
            actionDiagnostics.push(fault(cleanup));
          }
        }
      }
      const before = diagnostics.length;
      let published: Awaited<ReturnType<typeof publishAction>> | undefined;
      try {
        published = await publishAction(e, "start", options.signal);
        if (published.aborted && status !== "failed") status = "timeout";
      } catch (error) {
        status = "failed";
        actionDiagnostics.push(fault(error));
      }
      const evidence = published?.evidence ?? [];
      if (e) e.startEvidence = evidence;
      return {
        status,
        raw: { ...(published?.raw ?? observation(e)), match: found },
        evidence,
        diagnostics: [...actionDiagnostics, ...diagnostics.slice(before)],
      };
    },
    waitFor: (options) =>
      perform(
        "waitFor",
        options,
        { match: null, statusMatch: null } as {
          match: Awaited<ReturnType<typeof match>> | null;
          statusMatch: Awaited<ReturnType<typeof statusMatch>> | null;
        },
        async (e) =>
          "status" in options
            ? { match: null, statusMatch: await statusMatch(e, options) }
            : { match: await match(e, options), statusMatch: null },
      ),
    write: (options) =>
      perform("write", options, { bytesWritten: 0, stdinEnded: false }, async (e) => ({
        bytesWritten: await input(e, options.text, options.end ?? false, options),
        stdinEnded: options.end ?? false,
      })) as Promise<ProcessActionResult<ProcessWriteRaw>>,
    waitForExit: (options) =>
      perform("waitForExit", options, {}, async (e) => {
        await awaitCondition(e, options, () => e.completion ?? undefined);
        return {};
      }),
    stop: (options) =>
      perform("stop", options, {}, async (e) => {
        await terminate(e, "stopped");
        return {};
      }),
    async runLegacy(options) {
      let e: Entry | undefined;
      let timedOut = false;
      let failureMessage = "";
      const recordFailure = (error: unknown): void => {
        const detail = fault(error);
        diagnostics.push(detail);
        failureMessage += `${detail.code}: ${detail.message}\n`;
        e?.stderr.append(Buffer.from(`${detail.code}: ${detail.message}\n`));
      };
      try {
        e = launch(
          {
            ...options,
            maxLifetimeMs: options.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
          },
          true,
        );
        await awaitCondition(e, options, () => {
          if (e?.spawnError) throw e.spawnError;
          return e?.spawned ? true : undefined;
        });
        // Legacy run has always tolerated early stdin closure.
        void input(e, options.stdin ?? "", true, options).catch(() => undefined);
        await awaitCondition(e, options, () => e?.completion ?? undefined);
        if (e.stopping) await e.stopping;
        timedOut =
          e.terminationReason === "lifetime-expired" ||
          e.terminationReason === "invocation-aborted";
      } catch (error) {
        timedOut =
          options.signal?.aborted === true ||
          e?.terminationReason === "lifetime-expired" ||
          e?.terminationReason === "invocation-aborted" ||
          (error instanceof ProcessFault && error.code === "timeout");
        if (
          !e?.spawnError &&
          !(error instanceof ProcessFault && ["timeout", "aborted"].includes(error.code))
        )
          recordFailure(error);
        if (e && !e.spawnError) {
          try {
            await terminate(e, timedOut ? "run-timeout" : "run-failed");
          } catch (cleanupError) {
            // A memoized failed termination can be the very error caught above.
            // Never let either await bypass the legacy result, ring, or log.
            if (cleanupError !== error) recordFailure(cleanupError);
          }
        }
      }
      const entry = observation(e);
      if (!e) entry.stderr = failureMessage;
      if (e) {
        clearTimeout(e.lifetime);
        // Failed cleanup remains session-owned for final collection diagnostics.
        if (!e.groupPending) entries.delete(e.handle);
      }
      return {
        entry,
        ordinal: e?.ordinal ?? reserveOrdinal(),
        spawnErrorCode: e?.spawnError?.code ?? (e?.spawnError ? "ESPAWN" : null),
        timedOut,
        drawSecrets: e?.resumeToken ? [e.resumeToken] : [],
      };
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = (async () => {
          await Promise.all(
            [...entries.values()].map(async (e) => {
              if ((e.completion && !e.groupPending) || e.spawnError) return;
              try {
                await terminate(e, "session-closed");
                const evidence = await snapshot(e, "cleanup");
                if (e.cleanupWarned) return;
                e.cleanupWarned = true;
                diagnostics.push({
                  ...diagnostic(
                    "unfinished-process-cleaned",
                    `Session cleanup stopped unfinished process ${e.handle}`,
                    "warning",
                  ),
                  detail: { handle: e.handle, startEvidence: e.startEvidence, evidence },
                });
              } catch (error) {
                diagnostics.push(fault(error));
              }
            }),
          );
          await api.drain();
        })();
      }
      return closePromise;
    },
    cleanupDiagnostics: () => [...diagnostics],
    // Snapshot the write set once. Later producers cannot extend this checkpoint.
    async drain() {
      await Promise.all([...writes]);
    },
  };
  api.configureLimits({ maxLiveProcesses: maxLive, maxRetainedProcesses: maxRetained });
  return api;
}
