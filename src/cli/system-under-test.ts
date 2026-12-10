import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SystemUnderTestConfig } from "../app/index.js";

// Read through a call, not inline: TypeScript keeps `signal.aborted` narrowed to
// false after a first check returns, across the awaits that can abort it, and
// then flags every later check as unreachable.
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/**
 * How long a stopped system gets to exit on SIGTERM before its process group
 * is killed. Long enough for a dev server to flush and close its listeners,
 * short enough that a hung one never holds up the end of a run.
 */
export const STOP_GRACE_MS = 5_000;

/** How many lines of its output a system that never became ready prints. */
export const LOG_TAIL_LINES = 20;

// Frequent enough that a ready server costs the run under a quarter second,
// sparse enough not to flood a booting server's request log.
const READY_POLL_INTERVAL_MS = 250;
// One probe never holds the whole budget: a server that accepts the socket and
// then hangs gets probed again instead of eating the timeout in one attempt.
const READY_PROBE_TIMEOUT_MS = 2_000;
// Only the tail is printed, so only the tail is read: the log of a chatty
// server can run to gigabytes by the time the timeout fires.
const LOG_TAIL_BYTES = 64 * 1024;
const GROUP_POLL_INTERVAL_MS = 50;

export interface RunningSystemUnderTest {
  /** Process group id, or null when an already-running system was reused. */
  readonly pgid: number | null;
  /** SIGTERM to the whole group, SIGKILL after {@link STOP_GRACE_MS}. Idempotent. */
  stop(): Promise<void>;
}

export type SystemUnderTestStart =
  | { ok: true; system: RunningSystemUnderTest; reused: boolean; elapsedMs: number }
  | { ok: false; message: string };

export interface SystemUnderTestDeps {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  now?: () => number;
  stopGraceMs?: number;
}

/**
 * Starts the configured system on the host and waits until `ready.url`
 * answers 2xx or 3xx. On any failure the started process group is already
 * stopped when this returns, so a caller never holds a half-started system.
 */
export async function startSystemUnderTest(opts: {
  config: SystemUnderTestConfig;
  appDir: URL;
  logPath: string;
  /** Called once a process exists, before the ready wait, so a caller can stop it on a signal. */
  onSpawned?: (system: RunningSystemUnderTest) => void;
  /**
   * Aborted by SIGINT/SIGTERM. The ready wait stops at once and a started
   * system is stopped, even when it would have answered a moment later.
   */
  signal?: AbortSignal;
  deps?: SystemUnderTestDeps;
}): Promise<SystemUnderTestStart> {
  const { config, logPath, signal } = opts;
  const fetchImpl = opts.deps?.fetch ?? fetch;
  const now = opts.deps?.now ?? Date.now;
  const startedAt = now();
  const interrupted: SystemUnderTestStart = {
    ok: false,
    message: `the system under test was stopped by a signal before ${config.ready.url} answered`,
  };
  if (isAborted(signal)) return interrupted;

  // Probed before anything starts. A server already answering there (an
  // earlier run's, a dev server in another terminal) would pass the ready wait
  // before the new command bound its port or died on the conflict, and the run
  // would test the old code.
  if (await answers(fetchImpl, config.ready.url, READY_PROBE_TIMEOUT_MS, signal)) {
    if (config.reuseExisting === true) {
      return { ok: true, reused: true, elapsedMs: 0, system: { pgid: null, stop: async () => {} } };
    }
    return {
      ok: false,
      message: `${config.ready.url} already answers before the system under test is started, so the run would test whatever is serving there. Stop the server answering at ${config.ready.url}, or set systemUnderTest.reuseExisting: true to test it as it is`,
    };
  }
  if (isAborted(signal)) return interrupted;

  // Stopping "the whole system" means signalling its process group, and
  // Windows has none: a server's children would outlive the run.
  if ((opts.deps?.platform ?? process.platform) === "win32") {
    return {
      ok: false,
      message:
        "systemUnderTest cannot start a system on Windows, where its child processes cannot be stopped as a group. Start it yourself and set systemUnderTest.reuseExisting: true",
    };
  }

  const appDir = fileURLToPath(opts.appDir);
  const cwd =
    config.cwd === undefined
      ? appDir
      : config.cwd instanceof URL
        ? fileURLToPath(config.cwd)
        : resolve(appDir, config.cwd);
  const describe = [config.command, ...config.args].join(" ");

  mkdirSync(dirname(logPath), { recursive: true });
  // Truncated per exec. The child writes the file directly, so nothing it
  // prints can be dropped by a full pipe.
  const logFd = openSync(logPath, "w");
  let child: ChildProcess;
  try {
    child = spawn(config.command, config.args, {
      cwd,
      // The host environment plus the declared values. Approved secret values
      // are resolved only inside sessions and never reach this process.
      env: { ...process.env, ...config.env },
      // Its own process group, so stop() reaches every process it starts.
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } catch (err) {
    return {
      ok: false,
      message: `could not start the system under test (${describe}): ${(err as Error).message}`,
    };
  } finally {
    closeSync(logFd);
  }

  const exited = new Promise<string>((resolveExit) => {
    child.once("error", (err) => resolveExit(`could not be started: ${err.message}`));
    child.once("exit", (code, killedBy) =>
      resolveExit(killedBy !== null ? `was killed by ${killedBy}` : `exited with code ${code}`),
    );
  });
  const system = processGroup(child.pid, opts.deps?.stopGraceMs ?? STOP_GRACE_MS);
  opts.onSpawned?.(system);

  const deadline = startedAt + config.ready.timeoutMs;
  let early: string | undefined;
  void exited.then((why) => {
    early = why;
  });
  for (;;) {
    if (isAborted(signal)) {
      await system.stop();
      return interrupted;
    }
    if (early !== undefined) {
      await system.stop();
      return {
        ok: false,
        message: `the system under test (${describe}) ${early} before ${config.ready.url} answered — last ${LOG_TAIL_LINES} lines of ${logPath}:\n${logTail(logPath)}`,
      };
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    if (
      await answers(
        fetchImpl,
        config.ready.url,
        Math.min(READY_PROBE_TIMEOUT_MS, remaining),
        signal,
      )
    ) {
      // A signal that landed while the answer was in flight wins: a system
      // that keeps answering through its shutdown must not start a run.
      if (isAborted(signal)) continue;
      return { ok: true, reused: false, elapsedMs: now() - startedAt, system };
    }
    await Promise.race([exited, delay(Math.min(READY_POLL_INTERVAL_MS, remaining), signal)]);
  }
  await system.stop();
  return {
    ok: false,
    message: `the system under test (${describe}) did not answer ${config.ready.url} within ${formatSeconds(config.ready.timeoutMs)} — last ${LOG_TAIL_LINES} lines of ${logPath}:\n${logTail(logPath)}`,
  };
}

async function answers(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  stop: AbortSignal | undefined,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    // `manual`: a 3xx is an answer (a root that redirects to /login is up),
    // and following it could leave the host the user named.
    const response = await fetchImpl(url, {
      redirect: "manual",
      signal: stop === undefined ? timeout : AbortSignal.any([timeout, stop]),
    });
    await response.body?.cancel().catch(() => {});
    return response.status >= 200 && response.status < 400;
  } catch {
    // Refused, reset, timed out: not up yet.
    return false;
  }
}

/** True while any process of the group is alive. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM means a process exists that we may not signal: still alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

async function waitForGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= until) return false;
    await delay(GROUP_POLL_INTERVAL_MS);
  }
  return true;
}

function processGroup(pid: number | undefined, graceMs: number): RunningSystemUnderTest {
  if (pid === undefined) return { pgid: null, stop: async () => {} };
  const pgid = pid;
  // The last resort for an exit no `finally` sees (process.exit from
  // elsewhere, an uncaught throw): synchronous, so it can only SIGKILL.
  const onExit = (): void => signalGroup(pgid, "SIGKILL");
  process.on("exit", onExit);
  let stopping: Promise<void> | undefined;
  return {
    pgid,
    stop() {
      stopping ??= (async () => {
        // The group is signalled even when the leader already exited: a
        // launcher (`npm run dev`) can exit and leave its server running in
        // the same group.
        signalGroup(pgid, "SIGTERM");
        if (!(await waitForGroupExit(pgid, graceMs))) {
          signalGroup(pgid, "SIGKILL");
          await waitForGroupExit(pgid, graceMs);
        }
        process.off("exit", onExit);
      })();
      return stopping;
    },
  };
}

/** The last {@link LOG_TAIL_LINES} lines of the log, indented, or a note that it is empty. */
export function logTail(logPath: string): string {
  let text: string;
  try {
    const size = statSync(logPath).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    text = buffer.toString("utf8");
  } catch (err) {
    return `  (the log could not be read: ${(err as Error).message})`;
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return "  (it printed nothing)";
  return lines
    .slice(-LOG_TAIL_LINES)
    .map((line) => `  ${line}`)
    .join("\n");
}

/** Resolves after `ms`, or as soon as `stop` aborts. */
function delay(ms: number, stop?: AbortSignal): Promise<void> {
  // An already-aborted signal never fires its abort event again.
  if (stop?.aborted === true) return Promise.resolve();
  return new Promise((resolveDelay) => {
    const finish = (): void => {
      clearTimeout(timer);
      stop?.removeEventListener("abort", finish);
      resolveDelay();
    };
    const timer = setTimeout(finish, ms);
    stop?.addEventListener("abort", finish, { once: true });
  });
}

function formatSeconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`;
}
