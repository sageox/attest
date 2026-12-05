/**
 * The script(1) backend: a pseudo-terminal from the system's `script` utility,
 * with no native code of our own, so it runs wherever the executor does
 * (including a Linux guest whose node_modules were installed on a Mac). The
 * terminal size is fixed at start: script offers no way to resize later.
 *
 * Inside the pseudo-terminal a small sh wrapper sets the size with stty,
 * prints its own pid in a private OSC (stripped before anyone reads the
 * output), then execs the program. script makes that process a session
 * leader, so the pid is the program's process group.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  type PtyBackend,
  type PtyEvents,
  type PtyExit,
  type PtyProcess,
  type PtySpawnRequest,
  appendBounded,
  groupAlive,
  signalGroup,
} from "./backend.js";

type Flavor = "bsd" | "util-linux";

/** The shell that runs every wrapper; absolute so a request's PATH cannot swap it. */
const SH = "/bin/sh";

// Private OSC carrying the program's pid. Unknown OSCs are ignored by every
// terminal, so if it ever leaked it would still draw nothing.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the marker is an escape sequence.
const PID_MARKER = /^\x1b\]7599;(\d+)\x07/;
// The marker is the first thing the wrapper prints; this bounds how long we
// look for it before giving up and passing the bytes through.
const MARKER_SCAN_BYTES = 64;

const HELPER_OUTPUT_CHARS = 2048;

/**
 * Runs inside the pseudo-terminal as `sh -c WRAPPER sh STTY COLUMNS ROWS command args...`.
 * Arguments travel as positional parameters, so nothing needs shell quoting.
 */
const WRAPPER_BODY = `"$1" cols "$2" rows "$3" 2>/dev/null; printf '\\033]7599;%s\\007' "$$"; shift 3; exec "$@"`;
// BSD script exports SCRIPT (the typescript path) to its child; the program
// should see the environment it was given, not script's.
const BSD_WRAPPER = `unset SCRIPT; ${WRAPPER_BODY}`;
// util-linux script runs its -c command with $SHELL, which may not be a POSIX
// shell; it gets /bin/sh, and the program gets its own SHELL back here.
const SHELL_CARRIER = "ATTEST_TUI_SHELL";
const LINUX_WRAPPER = `if [ -n "\${${SHELL_CARRIER}+x}" ]; then SHELL=$${SHELL_CARRIER}; export SHELL; else unset SHELL; fi; unset ${SHELL_CARRIER}; ${WRAPPER_BODY}`;

/**
 * macOS script refuses a socket as stdin (it calls tcgetattr and only
 * tolerates ENOTTY), and Node's stdio pipes are sockets, as are macOS FIFOs.
 * So `cat` copies stdin into a real pipe(2) that sh creates. The fd juggling
 * keeps sh itself from holding our stdout open, so stdout ends when script
 * exits; we then close stdin, cat exits, and `wait` hands back script's
 * status (the program's, since script exits with it).
 * Invoked as `sh -c BRIDGE bridge SCRIPT CAT WRAPPER STTY COLUMNS ROWS command args...`.
 */
const BSD_BRIDGE = `script=$1 cat=$2 wrapper=$3; shift 3; exec 4>&1 >/dev/null; "$cat" 4>&- | "$script" -q /dev/null ${SH} -c "$wrapper" sh "$@" >&4 4>&- & exec 4>&-; wait $!`;

function quote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

function findExecutable(name: string, preferred: readonly string[]): string | null {
  const dirs = [...preferred, ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
  for (const dir of dirs) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // not here; keep looking
    }
  }
  return null;
}

/** Throws with the reason when this platform has no usable script(1). */
export function loadScriptBackend(): PtyBackend {
  const flavor: Flavor | null =
    process.platform === "linux"
      ? "util-linux"
      : process.platform === "darwin" || process.platform.endsWith("bsd")
        ? "bsd"
        : null;
  if (flavor === null)
    throw new Error(`the script(1) backend supports macOS, BSD and Linux, not ${process.platform}`);
  const tools = {
    script: findExecutable("script", ["/usr/bin", "/bin"]),
    stty: findExecutable("stty", ["/bin", "/usr/bin"]),
    cat: findExecutable("cat", ["/bin", "/usr/bin"]),
  };
  for (const [name, path] of Object.entries(tools))
    if (path === null)
      throw new Error(`the script(1) backend needs \`${name}\`, which is not installed`);
  const { script, stty, cat } = tools as Record<keyof typeof tools, string>;
  return {
    name: "script",
    canResize: false,
    spawn: (request, events) => spawnScript(flavor, { script, stty, cat }, request, events),
  };
}

function spawnScript(
  flavor: Flavor,
  tools: { script: string; stty: string; cat: string },
  request: PtySpawnRequest,
  events: PtyEvents,
): PtyProcess {
  const inner = [tools.stty, String(request.columns), String(request.rows), request.command];
  const env: Record<string, string> = { ...request.env };
  let child: ChildProcessWithoutNullStreams;
  const options = { cwd: request.cwd, env, detached: true } as const;
  if (flavor === "bsd") {
    child = spawn(
      SH,
      ["-c", BSD_BRIDGE, "bridge", tools.script, tools.cat, BSD_WRAPPER, ...inner, ...request.args],
      options,
    );
  } else {
    if (env.SHELL !== undefined) env[SHELL_CARRIER] = env.SHELL;
    env.SHELL = SH;
    // `exec`: the shell script(1) starts is the session leader, and only if
    // the wrapper replaces it (rather than running as its child) is the pid
    // the wrapper reports the program's process group.
    const command = `exec ${[SH, "-c", LINUX_WRAPPER, "sh", ...inner, ...request.args].map(quote).join(" ")}`;
    // -e: exit with the program's status, which BSD script always does.
    child = spawn(tools.script, ["-q", "-e", "-c", command, "/dev/null"], options);
  }

  // The helper's own group: script, and on macOS the sh and cat around it.
  const helperGroup = child.pid ?? null;
  let programGroup: number | null = null;
  let scanning: Buffer | null = Buffer.alloc(0);
  let helperOutput = "";
  let outputEnded = false;
  let helperExit: PtyExit | null = null;
  let exited = false;

  const finish = (): void => {
    if (exited || !outputEnded || helperExit === null) return;
    exited = true;
    events.exit(helperExit);
  };

  child.stdout.on("data", (chunk: Buffer) => {
    if (scanning === null) {
      events.data(chunk);
      return;
    }
    const seen = Buffer.concat([scanning, chunk]);
    const marker = PID_MARKER.exec(seen.toString("latin1"));
    if (marker?.[1] !== undefined) {
      programGroup = Number(marker[1]);
      scanning = null;
      const rest = seen.subarray(marker[0].length);
      if (rest.length > 0) events.data(rest);
    } else if (seen.length >= MARKER_SCAN_BYTES || seen[0] !== 0x1b) {
      // Not our wrapper's first words (it could not start): show it as is.
      scanning = null;
      events.data(seen);
    } else {
      scanning = seen;
    }
  });
  child.stdout.on("end", () => {
    if (scanning !== null && scanning.length > 0) events.data(scanning);
    scanning = null;
    outputEnded = true;
    // On macOS, cat keeps the bridge alive until its stdin closes.
    child.stdin.end();
    finish();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    helperOutput = appendBounded(helperOutput, chunk.toString("utf8"), HELPER_OUTPUT_CHARS);
  });
  // A write after the program exited fails with EPIPE; the exit already says so.
  child.stdin.on("error", () => undefined);
  child.on("error", (error) => {
    helperOutput = appendBounded(helperOutput, `${error.message}\n`, HELPER_OUTPUT_CHARS);
    // A spawn that never started emits no exit and no stdout end.
    if (helperGroup === null) {
      outputEnded = true;
      helperExit = { code: null, signal: null };
      finish();
    }
  });
  child.on("exit", (code, signal) => {
    helperExit = signal === null ? { code, signal: null } : { code: null, signal };
    finish();
  });

  return {
    write: (data) => {
      if (child.stdin.writable) child.stdin.write(data);
    },
    resize: () => {
      throw new Error(
        "the script(1) backend cannot resize a running terminal; use the node-pty backend",
      );
    },
    pause: () => child.stdout.pause(),
    resume: () => child.stdout.resume(),
    signal: (signal) => {
      if (programGroup !== null) signalGroup(programGroup, signal);
      // Without the program's pid, ending script hangs up the terminal,
      // which ends a program that does not ignore SIGHUP. SIGKILL always
      // reaches the helpers too, so nothing of ours outlives a kill.
      if ((programGroup === null || signal === "SIGKILL") && helperGroup !== null)
        signalGroup(helperGroup, signal);
    },
    alive: () =>
      (programGroup !== null && groupAlive(programGroup)) ||
      (helperGroup !== null && !exited && groupAlive(helperGroup)),
    release: () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    },
    helperOutput: () => helperOutput,
  };
}
