import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LOCK_STALE_MS, breakLockIfStale } from "./tier1.js";

/**
 * The breaker exposes a seam that runs inside its observe-then-take-over
 * window, which makes that race a deterministic case.
 *
 * Every case drives a lock path of its own: pointing these at the real shared
 * lock could delete a running tier-1 suite's lock.
 */

let scratch: string;
let lockPath: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "attest-lock-case-"));
  lockPath = join(scratch, "substrate.lock");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function createLock(owner: string): void {
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner"), owner);
}

function ageLock(byMs: number): void {
  const when = new Date(Date.now() - byMs);
  utimesSync(lockPath, when, when);
}

function lockOwner(): string | undefined {
  try {
    return readFileSync(join(lockPath, "owner"), "utf8");
  } catch {
    return undefined;
  }
}

describe("the tier-1 substrate lock's stale breaker", () => {
  it("breaksALockWhoseHeartbeatStopped", () => {
    // A `kill -9`'d worker cannot release its lock.
    createLock("abandoned-run");
    ageLock(LOCK_STALE_MS * 2);

    expect(breakLockIfStale(lockPath)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("leavesALiveLockAlone", () => {
    createLock("live-run");

    expect(breakLockIfStale(lockPath)).toBe(false);
    expect(lockOwner()).toBe("live-run");
  });

  it("neverDeletesALockAcquiredAfterTheStalenessJudgement", () => {
    createLock("abandoned-run");
    ageLock(LOCK_STALE_MS * 2);

    const broke = breakLockIfStale(lockPath, () => {
      rmSync(lockPath, { recursive: true, force: true });
      createLock("fresh-run");
    });

    expect(broke).toBe(false);
    expect(lockOwner()).toBe("fresh-run");
  });

  it("leavesNoOrphanedVictimDirectoryBehindWhenItRestoresALock", () => {
    // The take-over moves the candidate aside before judging it; a restore must
    // move it back and leave no copy.
    createLock("abandoned-run");
    ageLock(LOCK_STALE_MS * 2);

    breakLockIfStale(lockPath, () => {
      rmSync(lockPath, { recursive: true, force: true });
      createLock("fresh-run");
    });

    expect(readdirSync(scratch)).toEqual(["substrate.lock"]);
  });
});
