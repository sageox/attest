/**
 * `sessionReuse`: returns a guest to what it was
 * when the supervisor started, between two sessions of one VM.
 *
 * The rule is "prove it or refuse": every step ends with a re-read of the
 * guest, and anything left over throws. The supervisor then exits, which ends
 * the VM, so a session never starts in a guest that could not be proven clean.
 */

import { lstatSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HOME_VARIABLES } from "../protocol.js";

/** One process as `/proc` names it. `startTime` tells a reused pid from the original. */
export interface GuestProcess {
  pid: number;
  startTime: string;
  /** Kernel threads come and go on their own and cannot be killed. */
  kernelThread: boolean;
  /** Dead, waiting for its parent to reap it: nothing left to kill. */
  zombie: boolean;
}

/** `PF_KTHREAD` in the `flags` field of `/proc/<pid>/stat`. */
const PF_KTHREAD = 0x00200000;

/**
 * Parses one `/proc/<pid>/stat` line. The command name sits in parentheses
 * and may itself hold spaces and parentheses, so fields are counted from the
 * LAST `)`.
 *
 * @internal exported for the parse test.
 */
export function parseProcStat(pid: number, stat: string): GuestProcess | undefined {
  const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // After the name: state is field 3, flags field 9, starttime field 22.
  const state = after[0];
  const flags = Number(after[6]);
  const startTime = after[19];
  if (state === undefined || startTime === undefined || !Number.isFinite(flags)) return undefined;
  return {
    pid,
    startTime,
    kernelThread: (flags & PF_KTHREAD) !== 0,
    zombie: state === "Z",
  };
}

/** Every process in the guest. Throws where there is no `/proc`: an uninspectable guest is never reused. */
export function listGuestProcesses(procDir = "/proc"): GuestProcess[] {
  const found: GuestProcess[] = [];
  for (const name of readdirSync(procDir)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const parsed = parseProcStat(Number(name), readFileSync(join(procDir, name, "stat"), "utf8"));
      if (parsed !== undefined) found.push(parsed);
    } catch {
      // Exited between the listing and the read.
    }
  }
  return found;
}

interface FileFact {
  kind: "file" | "dir" | "link" | "other";
  /** Size and modification time for a file, the target for a link; unused for a directory. */
  stamp: string;
}

/**
 * Far above what a booted guest holds under `/tmp` and `$HOME`. A tree larger
 * than this is not walked twice per session; the guest is not reused instead.
 */
const MAX_TRACKED_ENTRIES = 50_000;

function walk(
  root: string,
  skip: ReadonlySet<string>,
  into: Map<string, FileFact>,
  deep = true,
): void {
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      // A root the image does not have holds nothing to reset.
      if (dir === root && (err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (skip.has(path)) continue;
      const stat = lstatSync(path);
      if (into.size >= MAX_TRACKED_ENTRIES) {
        throw new Error(`guest reset: more than ${MAX_TRACKED_ENTRIES} entries under ${root}`);
      }
      if (stat.isDirectory()) {
        // A directory's own times change whenever an entry is added or removed.
        into.set(path, { kind: "dir", stamp: "" });
        // A home of `/` keeps its settings in dot directories (`/.config`), and
        // an image may ship one, so those are walked whole.
        if (deep || dir !== root || name.startsWith(".")) pending.push(path);
      } else if (stat.isSymbolicLink()) {
        into.set(path, { kind: "link", stamp: readlinkSync(path) });
      } else if (stat.isFile()) {
        into.set(path, { kind: "file", stamp: `${stat.size}:${stat.mtimeMs}` });
      } else {
        into.set(path, { kind: "other", stamp: "" });
      }
    }
  }
}

export interface GuestBaselineOptions {
  /** Directories returned to their boot content, at any depth. */
  roots: readonly string[];
  /** Directories returned to their boot content at the top level and in their dot directories. */
  topLevelOf?: readonly string[];
  /** Removed whole: it does not exist at boot. */
  artifactsDir: string;
  /** Paths under a root that the supervisor itself owns and rewrites. */
  skip?: readonly string[];
  listProcesses?: () => GuestProcess[];
  kill?: (pid: number) => void;
  /** How long killed processes get to disappear before the reset is refused. */
  killWaitMs?: number;
}

/**
 * Where a session's code may leave files behind in its home. `HOME` and the
 * account's home are both covered because they differ in the Attest base image
 * (`/` and `/root`), and programs use either. A home of `/` is covered at its
 * top level and in its dot directories only: below it lies the whole image.
 * `sessionEnv` is what the session's own programs are given.
 */
export function guestResetRoots(dirs: {
  tmp: string;
  home: string | undefined;
  accountHome: string;
  sessionEnv?: Readonly<Record<string, string>>;
}): { roots: string[]; topLevelOf: string[] } {
  const named = HOME_VARIABLES.map((name) => dirs.sessionEnv?.[name]);
  const homes = [dirs.home, dirs.accountHome, ...named].filter(
    (dir): dir is string => dir?.startsWith("/") === true,
  );
  const all = [...new Set([dirs.tmp, ...homes])];
  return {
    roots: all.filter((dir) => dir !== "/"),
    topLevelOf: all.filter((dir) => dir === "/"),
  };
}

export interface GuestBaseline {
  /** Throws unless the guest is back to the baseline when it returns. */
  reset(): Promise<void>;
}

/**
 * Records what the guest holds now: its processes and the content of `roots`.
 * Take it before the first session starts.
 */
export function captureGuestBaseline(options: GuestBaselineOptions): GuestBaseline {
  const listProcesses = options.listProcesses ?? (() => listGuestProcesses());
  const kill = options.kill ?? ((pid: number) => process.kill(pid, "SIGKILL"));
  const skip = new Set(options.skip ?? []);
  const atBoot = listProcesses();
  const bootProcesses = new Map(atBoot.map((p) => [p.pid, p.startTime]));
  // Kernel threads come and go, and a zombie was already on its way out.
  const bootServices = atBoot.filter((p) => !p.kernelThread && !p.zombie);

  function currentFiles(): Map<string, FileFact> {
    const now = new Map<string, FileFact>();
    for (const root of options.roots) walk(root, skip, now);
    for (const dir of options.topLevelOf ?? []) walk(dir, skip, now, false);
    return now;
  }
  const bootFiles = currentFiles();

  const strays = (): GuestProcess[] =>
    listProcesses().filter(
      (p) =>
        p.pid !== process.pid &&
        !p.kernelThread &&
        !p.zombie &&
        bootProcesses.get(p.pid) !== p.startTime,
    );

  async function resetProcesses(): Promise<void> {
    // 2s: SIGKILL is immediate, but a process tree's exit still has to be
    // observed through /proc. Past this the VM is cheaper to replace.
    const deadline = Date.now() + (options.killWaitMs ?? 2_000);
    for (;;) {
      const left = strays();
      if (left.length === 0) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `guest reset: ${left.length} process(es) the boot did not start survived SIGKILL (pids ${left
            .map((p) => p.pid)
            .slice(0, 8)
            .join(", ")})`,
        );
      }
      for (const stray of left) {
        try {
          kill(stray.pid);
        } catch {
          // Gone already; the next listing settles it.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** A service a session stopped cannot be started again from here. */
  function requireBootServices(): void {
    const alive = new Map(listProcesses().map((p) => [p.pid, p]));
    const gone = bootServices.filter((p) => {
      const now = alive.get(p.pid);
      return now === undefined || now.zombie || now.startTime !== p.startTime;
    });
    if (gone.length > 0) {
      throw new Error(
        `guest reset: boot process(es) are gone (pids ${gone
          .map((p) => p.pid)
          .slice(0, 8)
          .join(", ")})`,
      );
    }
  }

  function resetFiles(): void {
    rmSync(options.artifactsDir, { recursive: true, force: true });
    // Longest path first would remove children one by one; removing an added
    // directory whole is enough, and `force` covers its already-gone children.
    for (const path of currentFiles().keys()) {
      if (!bootFiles.has(path)) rmSync(path, { recursive: true, force: true });
    }
    // The proof: a second read must match the baseline exactly. A boot file
    // that was changed or deleted cannot be restored from here.
    const after = currentFiles();
    for (const [path, fact] of bootFiles) {
      const now = after.get(path);
      if (now === undefined) throw new Error(`guest reset: ${path} was deleted by a session`);
      if (now.kind !== fact.kind || now.stamp !== fact.stamp) {
        throw new Error(`guest reset: ${path} was changed by a session`);
      }
    }
    for (const path of after.keys()) {
      if (!bootFiles.has(path)) throw new Error(`guest reset: ${path} could not be removed`);
    }
  }

  return {
    async reset() {
      // Processes first: a live one could write a file back after the sweep.
      await resetProcesses();
      resetFiles();
      // And once more: a process that was mid-exit can still have forked.
      await resetProcesses();
      requireBootServices();
    },
  };
}
