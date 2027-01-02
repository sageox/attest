/**
 * Keeps a runs root small: the newest finished runs stay plain files, and each
 * older one becomes a pack of its own beside them. A pack never refers to
 * another run, so deleting or damaging one costs only that run.
 *
 * The run directory is the truth whenever both exist. That happens after a
 * packed run is opened, or when a sweep dies between writing and deleting.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { lstat, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { RUN_EVENTS_FILENAME } from "../events/journal.js";
import { RUN_REPORT_FILENAME } from "../events/report-file.js";
import {
  DISCARDED_PREFIX,
  RUN_PACK_EXTENSION,
  STAGING_PREFIX,
  packRun,
  unpackRun,
} from "./run-pack.js";

/** Long enough to read a report or rerun from it; the next sweep packs the run again. */
const RECENTLY_OPENED_MS = 60 * 60 * 1000;

/**
 * No pack or unpack takes this long, and a live run writes its journal far more
 * often, so anything untouched for this long belongs to a dead process.
 */
const ABANDONED_MS = 24 * 60 * 60 * 1000;

/** Runs in the background, where a quarter less disk is worth the extra seconds. */
const LEVEL = 19;

const LOCK_FILENAME = ".packing";

export interface PackOldRunsOptions {
  runsRoot: string;
  /** How many of the newest finished runs stay plain files. */
  keep: number;
}

export interface PackOldRunsResult {
  packed: number;
  sourceBytes: number;
  packedBytes: number;
  /** Runs left as they were, with the reason. */
  kept: { runDir: string; reason: string }[];
  /** Another sweep holds this runs root. */
  busy?: true;
}

export async function packOldRuns(opts: PackOldRunsOptions): Promise<PackOldRunsResult> {
  const result: PackOldRunsResult = { packed: 0, sourceBytes: 0, packedBytes: 0, kept: [] };
  if (!existsSync(opts.runsRoot)) return result;
  const lock = join(opts.runsRoot, LOCK_FILENAME);
  if (!(await takeLock(lock))) return { ...result, busy: true };
  try {
    await clearAbandoned(opts.runsRoot);
    for (const { runDir, unfinished, openedAtMs } of oldRuns(opts)) {
      try {
        const run = await packRun({
          runDir,
          unfinished,
          openedAtMs,
          remove: true,
          replace: true,
          level: LEVEL,
        });
        result.packed += 1;
        result.sourceBytes += run.sourceBytes;
        result.packedBytes += run.packedBytes;
      } catch (error) {
        // One run that cannot be packed must not keep the rest at full size.
        result.kept.push({ runDir, reason: (error as Error).message });
      }
    }
  } finally {
    await rm(lock, { force: true });
  }
  return result;
}

export function hasRunsToPack(opts: PackOldRunsOptions): boolean {
  return existsSync(opts.runsRoot) && oldRuns(opts).length > 0;
}

/**
 * `runDir` if it exists, unpacking it first when only its pack does. Every
 * command that reads a run by name comes through here.
 */
export async function openRunDirectory(runDir: string): Promise<string | undefined> {
  if (existsSync(runDir)) {
    if (!statSync(runDir).isDirectory()) return undefined;
    const now = new Date();
    // Holds off the sweep. A read-only run has no sweep to hold off.
    await utimes(runDir, now, now).catch(() => undefined);
    return runDir;
  }
  const pack = `${runDir}${RUN_PACK_EXTENSION}`;
  if (!existsSync(pack)) return undefined;
  try {
    await unpackRun({ pack });
  } catch (error) {
    // Two commands may open the same run at once; the other one got there first.
    if (!existsSync(runDir)) throw error;
  }
  return runDir;
}

interface OldRun {
  runDir: string;
  unfinished: boolean;
  openedAtMs: number;
}

/** Finished runs past the newest `keep`, and dead ones, without any in use. */
function oldRuns(opts: PackOldRunsOptions): OldRun[] {
  const mtimeMs = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  const now = Date.now();
  const finished: { runDir: string; finishedAtMs: number }[] = [];
  const dead: string[] = [];
  for (const entry of readdirSync(opts.runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const runDir = join(opts.runsRoot, entry.name);
    const finishedAtMs = mtimeMs(join(runDir, RUN_REPORT_FILENAME));
    const journalMs = mtimeMs(join(runDir, RUN_EVENTS_FILENAME));
    if (finishedAtMs !== undefined) finished.push({ runDir, finishedAtMs });
    else if (journalMs !== undefined && journalMs < now - ABANDONED_MS) dead.push(runDir);
  }
  const old = finished
    .sort((a, b) => b.finishedAtMs - a.finishedAtMs)
    .slice(opts.keep)
    .map(({ runDir }) => ({ runDir, unfinished: false }));
  return [...old, ...dead.map((runDir) => ({ runDir, unfinished: true }))]
    .map((run) => ({ ...run, openedAtMs: mtimeMs(run.runDir) ?? now }))
    .filter(({ openedAtMs }) => openedAtMs < now - RECENTLY_OPENED_MS);
}

async function takeLock(lock: string): Promise<boolean> {
  const write = () =>
    writeFile(lock, String(process.pid), { flag: "wx" }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return false;
        throw error;
      },
    );
  if (await write()) return true;
  if (await isHeld(lock)) return false;
  await rm(lock, { force: true });
  return write();
}

async function isHeld(lock: string): Promise<boolean> {
  try {
    // The age covers a pid that now belongs to some other program.
    if ((await lstat(lock)).mtimeMs < Date.now() - ABANDONED_MS) return false;
    const pid = Number(await readFile(lock, "utf8"));
    // Just created and not yet written.
    if (!(pid > 0)) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function clearAbandoned(runsRoot: string): Promise<void> {
  const working = (name: string) =>
    name.startsWith(STAGING_PREFIX) ||
    name.startsWith(DISCARDED_PREFIX) ||
    (name.includes(`${RUN_PACK_EXTENSION}.`) && name.endsWith(".tmp"));
  for (const name of (await readdir(runsRoot)).filter(working)) {
    const path = join(runsRoot, name);
    const info = await lstat(path).catch(() => undefined);
    if (info !== undefined && info.mtimeMs < Date.now() - ABANDONED_MS)
      await rm(path, { recursive: true, force: true });
  }
}
