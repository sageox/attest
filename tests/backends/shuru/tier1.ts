/**
 * Shared gate for the Shuru tier-1 suites, which spend a real microVM. Every
 * such suite must skip, never fail, on a machine without the substrate, with
 * the reason visible in the report.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach } from "vitest";

import { SHURU_BINARY, findExecutableOnPath } from "../../../src/backends/shuru/preflight.js";
import { type SessionFile, generateBundle } from "../../../src/index.js";
import { resolveBundleSessionFiles } from "../../../src/runtime/index.js";

export const ATTEST_BASE_CHECKPOINT = "attest-base";

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * The stderr lines of an `attest exec` other than its per-scenario progress
 * (`[3/12] passed …`), which exec streams there whether or not a terminal is
 * attached. A clean run leaves this empty.
 */
export function stderrBesidesProgress(stderr: string): string[] {
  return stderr.split("\n").filter((line) => line !== "" && !/^\[\d+\/\d+\] /.test(line));
}

/** Run the real `shuru` CLI from the repo root (its CWD bounds what it may mount). */
export function shuruCli(args: readonly string[], timeoutMs = 120_000): string {
  return execFileSync(SHURU_BINARY, [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: timeoutMs,
  });
}

export function checkpointNames(): string[] {
  return shuruCli(["checkpoint", "list"])
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((name) => name !== "");
}

export interface Tier1Requirements {
  /** Also require a built `dist/`, which the adapter mounts into the session as
   *  its runtime (the TypeScript sources Vitest imports are not runnable there). */
  dist?: boolean;
}

/**
 * The availability checks that touch nothing shared (a PATH lookup and an
 * `existsSync`), so they are safe at module evaluation. The checkpoint-store
 * check is separate because it must run under the substrate lock.
 */
export function staticTier1UnavailableReason(requirements: Tier1Requirements = {}): string | null {
  if (findExecutableOnPath(SHURU_BINARY) === undefined) {
    return `${SHURU_BINARY} is not installed (see scripts/attest-base/README.md)`;
  }
  if (
    requirements.dist === true &&
    !existsSync(join(repoRoot, "dist/backends/shuru/guest/daemon-entry.js"))
  ) {
    return "dist/ is not built (run `pnpm build`)";
  }
  return null;
}

/**
 * Reads the shared checkpoint store. Must be called with the substrate lock
 * held: a `checkpoint list` that races a concurrent `checkpoint delete` can
 * miss a name and produce a false "not built" skip.
 */
export function checkpointUnavailableReason(): string | null {
  let names: string[];
  try {
    names = checkpointNames();
  } catch (err) {
    return `\`${SHURU_BINARY} checkpoint list\` failed: ${(err as Error).message}`;
  }
  if (!names.includes(ATTEST_BASE_CHECKPOINT)) {
    return `checkpoint '${ATTEST_BASE_CHECKPOINT}' is not built (run scripts/attest-base/build.sh)`;
  }
  return null;
}

// There is deliberately no combined reason helper: the checkpoint half must
// never run at module evaluation, so suites call `useTier1Substrate`.

/**
 * The core-resolved file list for the session-probe bundle: a driver whose
 * verbs report on the session they run in, plus the built-in `cli` executor
 * carried as a declaration (ADR-004 D10).
 */
export function probeBundleFiles(bundleDir: string): SessionFile[] {
  const fixture = new URL("fixtures/session-probe/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      { surface: "web", module: "probe", sourceUrl: new URL("drivers/web/probe.ts", fixture) },
    ],
    executors: [
      {
        id: "cli",
        exportName: "createCliExecutor",
        runtimeModule: "@sageox/attest",
        config: {},
        evidence: {},
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

/**
 * The tier-1 suites share one machine-wide `shuru` daemon and checkpoint
 * store, and vitest runs test files in parallel. Every tier-1 file holds this
 * lock for its whole run.
 *
 * Deliberately not a retry around a failing command: a `checkpoint list` that
 * misses a name gives a wrong answer, not a loud one. A filesystem lock so it
 * also holds across separate vitest invocations on one machine.
 */
export const SUBSTRATE_LOCK = join(tmpdir(), "attest-shuru-tier1.lock");

/** Generous because a suite queues behind real VM boots; expiry is a loud failure. */
const LOCK_WAIT_MS = 15 * 60_000;

/**
 * A lock whose heartbeat stopped for this long belongs to a run that died
 * without releasing it. The holder refreshes the lock's mtime while it works,
 * so the threshold does not have to exceed the longest legitimate hold.
 */
export const LOCK_STALE_MS = 60_000;
const LOCK_HEARTBEAT_MS = 5_000;

/**
 * Breaks the lock only if it is abandoned, and never removes a lock it did not
 * itself judge stale.
 *
 * The candidate is renamed aside first (atomic: exactly one racer can move it)
 * and only then judged, at a path no other process can reach: it must be the
 * inode observed stale and still be stale by its own mtime. Anything else is
 * put back.
 *
 * Residual: if the moved lock was not stale and another suite acquires the
 * free path before the restore, the restore throws.
 */
export function breakLockIfStale(
  /** A test passes its own path so it never disturbs the shared lock. */
  lockPath: string = SUBSTRATE_LOCK,
  /** Test seam: runs between the observation and the take-over. */
  betweenObservationAndTakeover?: () => void,
): boolean {
  let observed: ReturnType<typeof statSync>;
  try {
    observed = statSync(lockPath);
  } catch {
    return false; // Vanished between EEXIST and stat: someone else released it.
  }
  if (Date.now() - observed.mtimeMs <= LOCK_STALE_MS) return false;
  betweenObservationAndTakeover?.();

  const victim = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
  try {
    renameSync(lockPath, victim);
  } catch {
    return false; // Another breaker won the race, or the holder released.
  }
  const moved = statSync(victim);
  const isTheLockWeJudged = moved.ino === observed.ino;
  const stillStale = Date.now() - moved.mtimeMs > LOCK_STALE_MS;
  if (isTheLockWeJudged && stillStale) {
    rmSync(victim, { recursive: true, force: true });
    return true;
  }
  try {
    renameSync(victim, lockPath);
  } catch (err) {
    rmSync(victim, { recursive: true, force: true });
    throw new Error(
      `the shuru tier-1 substrate lock was taken over while a stale-lock check was restoring it (${(err as Error).message}); two suites may now be driving the same substrate — re-run`,
    );
  }
  return false;
}

/** Take the shared substrate lock; returns the (idempotent) release. */
export async function acquireSubstrateLock(label: string): Promise<() => void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      // `mkdir` is the atomic create-or-fail primitive available on every
      // filesystem this repo runs on; an O_EXCL file would do as well.
      mkdirSync(SUBSTRATE_LOCK);
      writeFileSync(join(SUBSTRATE_LOCK, "owner"), `${label} pid=${process.pid}\n`);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (breakLockIfStale()) continue;
      if (Date.now() > deadline) {
        throw new Error(
          `waited ${LOCK_WAIT_MS}ms for the shuru tier-1 substrate lock (${SUBSTRATE_LOCK}); another suite or run is holding it`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(SUBSTRATE_LOCK, now, now);
    } catch {
      // Someone broke the lock, or the run is shutting down; the release below
      // is still safe and a wrongly-broken lock is a queueing problem, never a
      // correctness one.
    }
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    rmSync(SUBSTRATE_LOCK, { recursive: true, force: true });
  };
  // A worker that dies mid-suite must not wedge the others until the stale
  // timeout; this covers the ordinary exit paths.
  process.once("exit", release);
  return release;
}

/**
 * Takes the substrate lock for a whole test file and probes availability only
 * once it is held. The skip is a dynamic `beforeEach` because `describe.skipIf`
 * is decided at collection, before any hook has run.
 */
export interface Tier1Substrate {
  /** Non-null means this file cannot run here, known without touching the substrate. */
  readonly staticReason: string | null;
  /**
   * Why the substrate is unusable under the lock, or null.
   *
   * The dynamic skip covers test bodies only. A suite's own `beforeAll` or
   * `afterAll` that touches the substrate must return early when this returns
   * non-null, or a missing substrate becomes a suite failure.
   */
  lockedReason(): string | null;
}

/**
 * `ATTEST_REQUIRE_TIER1=1` is for a run whose whole point is booting real VMs
 * (the x86-64 CI job): there a missing shuru, image or `dist/` is a broken
 * setup, and skipping would turn the job green without booting anything.
 * Suite-specific reasons (no LAN address, no network) still skip.
 */
export function skipOrRequire(
  label: string,
  reason: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (reason !== null && env.ATTEST_REQUIRE_TIER1 === "1") {
    throw new Error(
      `${label}: ATTEST_REQUIRE_TIER1=1, but the tier-1 substrate is unavailable: ${reason}`,
    );
  }
  return reason;
}

export function useTier1Substrate(
  label: string,
  requirements: Tier1Requirements = {},
): Tier1Substrate {
  const staticReason = skipOrRequire(label, staticTier1UnavailableReason(requirements));
  let lockedReason: string | null = staticReason;
  let release: (() => void) | undefined;

  beforeAll(async () => {
    if (staticReason !== null) return;
    release = await acquireSubstrateLock(label);
    lockedReason = skipOrRequire(label, checkpointUnavailableReason());
    if (lockedReason !== null) {
      console.warn(`SKIP (${label}): ${lockedReason}`);
    }
  }, 900_000);

  afterAll(() => {
    release?.();
  });

  beforeEach((ctx: { skip: () => void }) => {
    if (lockedReason !== null) ctx.skip();
  });

  return {
    staticReason,
    lockedReason: () => lockedReason,
  };
}

/**
 * Whether this machine can reach a URL right now. The allowlist cases are
 * gated on it at module load and again when an allowed probe comes back
 * blocked: that is a statement about the network. The guest probe is never
 * repeated.
 */
export function hostCanReach(url: string): boolean {
  try {
    execFileSync("curl", ["-sS", "-m", "20", "-o", "/dev/null", url], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Skip the running case when the network — not the code — is what failed. */
export function skipWhenHostLostTheNetwork(
  ctx: { skip: () => void },
  url: string,
  detail: string,
): void {
  if (hostCanReach(url)) return;
  console.warn(
    `SKIP: ${url} is not reachable from this machine right now, so ${detail} proves nothing about enforcement`,
  );
  ctx.skip();
}
