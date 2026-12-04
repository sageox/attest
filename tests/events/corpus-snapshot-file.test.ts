// `node:fs` is mocked and routed to the real implementation unless a toggle
// asks a specific op to fail.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
  writeDiesAfterBytes: undefined as number | undefined,
}));

const calls = vi.hoisted(() => ({ log: [] as string[], role: new Map<number, string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: string, flags: string, ...rest: unknown[]) => {
    const fd = (actual.openSync as (...a: unknown[]) => number)(path, flags, ...rest);
    calls.role.set(fd, flags === "r" ? "dir" : "file");
    calls.log.push(`open:${flags === "r" ? "dir" : "file"}`);
    return fd;
  }) as typeof actual.openSync;
  const writeFileSync = ((...args: Parameters<typeof actual.writeFileSync>) => {
    const [target, data] = args;
    const limit = faults.writeDiesAfterBytes;
    if (limit !== undefined && typeof target === "number") {
      calls.log.push("write:partial");
      actual.writeFileSync(target, (data as Buffer).subarray(0, limit));
      throw Object.assign(new Error("ENOSPC: simulated disk full mid-write"), { code: "ENOSPC" });
    }
    if (typeof target === "number") calls.log.push("write");
    return actual.writeFileSync(...args);
  }) as typeof actual.writeFileSync;
  const fsyncSync = ((fd: number) => {
    calls.log.push(`fsync:${calls.role.get(fd) ?? "unknown"}`);
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  const closeSync = ((fd: number) => {
    calls.log.push(`close:${calls.role.get(fd) ?? "unknown"}`);
    return actual.closeSync(fd);
  }) as typeof actual.closeSync;
  const renameSync = ((...args: Parameters<typeof actual.renameSync>) => {
    calls.log.push("rename");
    return actual.renameSync(...args);
  }) as typeof actual.renameSync;
  const patched = { ...actual, openSync, writeFileSync, fsyncSync, closeSync, renameSync };
  return { ...patched, default: patched };
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import {
  CORPUS_SNAPSHOT_VERSION,
  type CorpusSnapshot,
  parseCorpusSnapshot,
} from "../../src/contracts/index.js";
import {
  CORPUS_SNAPSHOT_FILENAME,
  corpusSnapshotPath,
  serializeCorpusSnapshot,
  writeCorpusSnapshotFile,
} from "../../src/events/index.js";

const RUN_ID = "run_snapshot_1";

function sampleSnapshot(runId = RUN_ID): CorpusSnapshot {
  return parseCorpusSnapshot({
    version: CORPUS_SNAPSHOT_VERSION,
    runId,
    corpusHash: `sha256:${"a".repeat(64)}`,
    compiler: {
      compilerVersion: "1",
      artifactSchemaVersion: 1,
      excludedTags: ["@wip"],
      featuresDir: "features",
      compiledRoot: "compiled",
    },
    selection: { features: [], tags: [], scenarios: [] },
    features: [
      {
        path: "features/shop/checkout.feature",
        capability: "shop",
        title: "Checkout",
        titleSource: "authored",
        tags: [],
        rules: [],
        plan: { status: "present", path: "compiled/shop/checkout.plan.json" },
        scenarios: [
          {
            index: 0,
            name: "A shopper pays for a cart",
            kind: "scenario",
            rule: null,
            ruleIndex: null,
            tags: { own: [], merged: [] },
            stepCount: 1,
            status: { kind: "compiled" },
            scenarioInstanceId: "features-shop-checkout-pays-i0",
            examples: [],
            rows: [],
          },
        ],
      },
    ],
    diagnostics: [],
  });
}

describe("corpus-snapshot.json is published crash-atomically", () => {
  const tmpDirs: string[] = [];
  let runsRoot: string;

  beforeEach(() => {
    faults.writeDiesAfterBytes = undefined;
    calls.log.length = 0;
    calls.role.clear();
    runsRoot = mkdtempSync(join(tmpdir(), "attest-snapshot-file-"));
    tmpDirs.push(runsRoot);
  });

  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function debris(): string[] {
    return readdirSync(join(runsRoot, RUN_ID)).filter((n) => n !== CORPUS_SNAPSHOT_FILENAME);
  }

  it("writesTheCompleteDocumentAtTheCanonicalPathWithTheReportsSyscallSequence", () => {
    const snapshot = sampleSnapshot();
    const written = writeCorpusSnapshotFile(runsRoot, snapshot);
    expect(written).toBe(corpusSnapshotPath(runsRoot, RUN_ID));
    const bytes = readFileSync(written, "utf8");
    expect(bytes).toBe(serializeCorpusSnapshot(snapshot));
    expect(bytes.endsWith("\n")).toBe(true);
    expect(parseCorpusSnapshot(JSON.parse(bytes)).runId).toBe(RUN_ID);
    expect(debris()).toEqual([]);
    // Bytes flushed before the name exists, directory entry flushed after.
    expect(calls.log).toEqual([
      "open:file",
      "write",
      "fsync:file",
      "close:file",
      "rename",
      "open:dir",
      "fsync:dir",
      "close:dir",
    ]);
  });

  it("aDiskFullMidWriteLeavesNeitherASnapshotNorDebris", () => {
    faults.writeDiesAfterBytes = 40;
    expect(() => writeCorpusSnapshotFile(runsRoot, sampleSnapshot())).toThrow(/ENOSPC/);
    expect(existsSync(corpusSnapshotPath(runsRoot, RUN_ID))).toBe(false);
    expect(debris()).toEqual([]);
  });

  it("refusesToWriteThroughAPlantedTempPath", () => {
    const dir = join(runsRoot, RUN_ID);
    mkdirSync(dir, { recursive: true });
    const outside = join(runsRoot, "someone-elses-file");
    writeFileSync(outside, "not the runner's to write\n", "utf8");
    const planted = join(dir, `.${CORPUS_SNAPSHOT_FILENAME}.${process.pid}.deadbeef.tmp`);
    symlinkSync(outside, planted);

    expect(() => writeCorpusSnapshotFile(runsRoot, sampleSnapshot(), "deadbeef")).toThrow(/EEXIST/);
    expect(readFileSync(outside, "utf8")).toBe("not the runner's to write\n");
    expect(existsSync(planted)).toBe(true);
    expect(existsSync(corpusSnapshotPath(runsRoot, RUN_ID))).toBe(false);
  });

  it("refusesARunIdThatIsNotAPathSegment", () => {
    for (const badId of ["../outside", "runs/../../etc", "..", "/abs", ""]) {
      expect(() => corpusSnapshotPath(runsRoot, badId)).toThrow(/not a path segment/);
      const forged = { ...sampleSnapshot(), runId: badId } as CorpusSnapshot;
      expect(() => writeCorpusSnapshotFile(runsRoot, forged)).toThrow(/not a path segment/);
    }
    expect(readdirSync(runsRoot)).toEqual([]);
    expect(existsSync(writeCorpusSnapshotFile(runsRoot, sampleSnapshot()))).toBe(true);
  });
});
