import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { hasRunsToPack, openRunDirectory, packOldRuns } from "../../src/archive/old-runs.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function age(path: string, days: number): void {
  const then = new Date(Date.now() - days * DAY_MS);
  utimesSync(path, then, then);
}

/** `run_1` finished one day ago, `run_2` two days ago, and so on. */
function runsRoot(count: number): string {
  const root = mkdtempSync(join(tmpdir(), "attest-old-runs-"));
  roots.push(root);
  for (let days = 1; days <= count; days++) {
    const runDir = join(root, `run_${days}`);
    mkdirSync(runDir);
    writeFileSync(join(runDir, "notes.log"), `notes of run ${days}`);
    writeFileSync(join(runDir, "run-report.json"), "{}\n");
    age(join(runDir, "run-report.json"), days);
    age(runDir, days);
  }
  return root;
}
const names = (root: string) => readdirSync(root).sort();

describe("packing old runs", () => {
  it("packsOnlyRunsPastTheNewestOnes, each into a file of its own", async () => {
    const root = runsRoot(4);
    const result = await packOldRuns({ runsRoot: root, keep: 2 });
    expect(result).toMatchObject({ packed: 2, kept: [] });
    expect(names(root)).toEqual(["run_1", "run_2", "run_3.attestpack", "run_4.attestpack"]);
    expect(hasRunsToPack({ runsRoot: root, keep: 2 })).toBe(false);

    // Neither pack needs the other.
    rmSync(join(root, "run_3.attestpack"));
    const runDir = await openRunDirectory(join(root, "run_4"));
    expect(readFileSync(join(runDir as string, "notes.log"), "utf8")).toBe("notes of run 4");
  });

  it("leavesARunJustOpened, and an unfinished one until it has been silent for a day", async () => {
    const root = runsRoot(3);
    rmSync(join(root, "run_3", "run-report.json"));
    writeFileSync(join(root, "run_3", "events.jsonl"), "{}\n");
    age(join(root, "run_3"), 3);
    await openRunDirectory(join(root, "run_2"));
    await packOldRuns({ runsRoot: root, keep: 1 });
    expect(names(root)).toEqual(["run_1", "run_2", "run_3"]);

    age(join(root, "run_3", "events.jsonl"), 2);
    await packOldRuns({ runsRoot: root, keep: 1 });
    expect(names(root)).toEqual(["run_1", "run_2", "run_3.attestpack"]);
  });

  it("packsAnOpenedRunAgain, with what was added since and its place in the order", async () => {
    const root = runsRoot(3);
    await packOldRuns({ runsRoot: root, keep: 1 });
    const runDir = (await openRunDirectory(join(root, "run_3"))) as string;
    // An old run must not come back as the newest one.
    const finished = statSync(join(runDir, "run-report.json")).mtimeMs;
    expect(Math.abs(Date.now() - 3 * DAY_MS - finished)).toBeLessThan(60_000);

    writeFileSync(join(runDir, "added.log"), "added");
    age(runDir, 1);
    await packOldRuns({ runsRoot: root, keep: 1 });
    expect(names(root)).toEqual(["run_1", "run_2.attestpack", "run_3.attestpack"]);
    await openRunDirectory(runDir);
    expect(readFileSync(join(runDir, "added.log"), "utf8")).toBe("added");
  });

  it("leavesARunOpenedWhileAnEarlierOneIsPacked", async () => {
    const root = runsRoot(3);
    // Enough work to still be packing run_2 when run_3 is opened.
    writeFileSync(join(root, "run_2", "noise.bin"), randomBytes(16 * 1024 * 1024));
    age(join(root, "run_2"), 2);
    const sweep = packOldRuns({ runsRoot: root, keep: 1 });
    await vi.waitFor(
      () => expect(names(root).some((name) => name.startsWith("run_2.attestpack."))).toBe(true),
      { timeout: 10_000, interval: 1 },
    );
    await openRunDirectory(join(root, "run_3"));
    const result = await sweep;
    expect(result.packed).toBe(1);
    expect(names(root)).toEqual(["run_1", "run_2.attestpack", "run_3"]);
  });

  it("packsTheRestWhenOneRunCannotBePacked, and says which", async () => {
    const root = runsRoot(3);
    symlinkSync("/etc/hosts", join(root, "run_3", "hosts"));
    age(join(root, "run_3"), 3);
    const result = await packOldRuns({ runsRoot: root, keep: 1 });
    expect(result.packed).toBe(1);
    expect(result.kept).toEqual([
      { runDir: join(root, "run_3"), reason: expect.stringContaining("not a regular file") },
    ]);
    expect(existsSync(join(root, "run_3", "notes.log"))).toBe(true);
  });

  it("standsAsideForALiveSweep, and takes over from a dead one", async () => {
    const root = runsRoot(2);
    writeFileSync(join(root, ".packing"), String(process.pid));
    expect(await packOldRuns({ runsRoot: root, keep: 1 })).toMatchObject({ busy: true, packed: 0 });
    expect(names(root)).toContain("run_2");

    // Above every platform's largest pid, so never a live process.
    writeFileSync(join(root, ".packing"), "2147483646");
    expect((await packOldRuns({ runsRoot: root, keep: 1 })).packed).toBe(1);
    expect(names(root)).toEqual(["run_1", "run_2.attestpack"]);
  });

  it("clearsWhatACrashLeftBehind, but nothing that may still be in use", async () => {
    const root = runsRoot(1);
    for (const name of [".unpack-old", ".packed-old", ".unpack-new"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "run_9.attestpack.old.tmp"), "half a pack");
    for (const name of [".unpack-old", ".packed-old", "run_9.attestpack.old.tmp"])
      age(join(root, name), 2);
    await packOldRuns({ runsRoot: root, keep: 1 });
    expect(names(root)).toEqual([".unpack-new", "run_1"]);
  });

  it("opensARunTwoCommandsAskForAtOnce", async () => {
    const root = runsRoot(2);
    await packOldRuns({ runsRoot: root, keep: 1 });
    const runDir = join(root, "run_2");
    expect(await Promise.all([openRunDirectory(runDir), openRunDirectory(runDir)])).toEqual([
      runDir,
      runDir,
    ]);
    expect(names(root)).toEqual(["run_1", "run_2", "run_2.attestpack"]);
    expect(await openRunDirectory(join(root, "run_7"))).toBeUndefined();
  });
});
