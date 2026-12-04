import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// `shuru prune` is mocked: it is a real maintenance action against this
// machine's hypervisor state and could reclaim instance data a concurrent run
// is using.
const shuruPrune = vi.hoisted(() => ({
  output: "shuru: removed 3 orphaned instance(s)",
  throws: undefined as string | undefined,
  calls: 0,
}));

vi.mock("../../../src/backends/shuru/prune.js", () => ({
  pruneShuruInstances: () => {
    shuruPrune.calls += 1;
    if (shuruPrune.throws !== undefined) throw new Error(shuruPrune.throws);
    return { output: shuruPrune.output };
  },
}));

import {
  type ShuruLauncher,
  shuruProviderWithLauncher,
} from "../../../src/backends/shuru/provider.js";
import { stagingBaseFor } from "../../../src/backends/shuru/staging.js";

const NEVER_LAUNCHES: ShuruLauncher = {
  requireBinary: () => {
    throw new Error("cleanup must not require the backend binary");
  },
  launch: () => {
    throw new Error("cleanup must not launch a VM");
  },
  version: () => {
    throw new Error("cleanup must not probe the backend binary");
  },
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  shuruPrune.throws = undefined;
  shuruPrune.calls = 0;
});

// The trees go under `stagingBaseFor(root)`, the `attest-shuru/` segment the
// adapter owns. The operator's own file and directory sit beside it and must
// survive the sweep.
function stagingRootWith(count: number): string {
  const root = mkdtempSync(join(tmpdir(), "shuru-cleanup-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "notes.txt"), "not ours\n");
  mkdirSync(join(root, "uploads", "invoices"), { recursive: true });
  writeFileSync(join(root, "uploads", "invoices", "q3.pdf"), "also not ours\n");
  const base = stagingBaseFor(root);
  for (let i = 0; i < count; i += 1) {
    mkdirSync(join(base, `session-${i}`, "files"), { recursive: true });
    writeFileSync(join(base, `session-${i}`, "files", "manifest.json"), "{}\n");
  }
  return root;
}

function cleanupOf(stagingRoot: string): () => Promise<{ report: string }> {
  const provider = shuruProviderWithLauncher({ stagingRoot }, NEVER_LAUNCHES);
  const hook = provider.cleanup;
  if (hook === undefined) throw new Error("the Shuru adapter published no cleanup hook");
  return () => hook.call(provider);
}

function sessionStagingDirs(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

describe("`attest prune` reclaims this adapter's staging trees, not only Shuru's instances", () => {
  it("reclaimsEveryOrphanedSessionTreeAndSaysHowManyUnderWhichBase", async () => {
    const stagingRoot = stagingRootWith(2);
    const report = (await cleanupOf(stagingRoot)()).report;

    expect(sessionStagingDirs(stagingBaseFor(stagingRoot))).toEqual([]);
    expect(report).toContain(
      `attest: reclaimed 2 orphaned session staging directories under ${stagingBaseFor(stagingRoot)}`,
    );
    expect(report).toContain("removed 3 orphaned instance(s)");
  });

  it("singularizesTheCountForOneTree", async () => {
    const stagingRoot = stagingRootWith(1);
    const report = (await cleanupOf(stagingRoot)()).report;
    expect(report).toContain("reclaimed 1 orphaned session staging directory under");
  });

  it("opensTheReportOnShurusOutputOnlyWhenThereIsSome", async () => {
    shuruPrune.output = "";
    try {
      const stagingRoot = stagingRootWith(0);
      const report = (await cleanupOf(stagingRoot)()).report;
      expect(report.startsWith("attest: reclaimed 0 ")).toBe(true);
    } finally {
      shuruPrune.output = "shuru: removed 3 orphaned instance(s)";
    }
  });

  it("reclaimsTheDiskEvenWhenTheBackendBinaryHasGoneAway", async () => {
    shuruPrune.throws = "The Shuru backend requires the `shuru` binary, which is not on PATH.";
    const stagingRoot = stagingRootWith(2);

    await expect(cleanupOf(stagingRoot)()).rejects.toThrow(/not on PATH/);
    expect(sessionStagingDirs(stagingBaseFor(stagingRoot))).toEqual([]);
    expect(readdirSync(stagingRoot).sort()).toEqual(["attest-shuru", "notes.txt", "uploads"]);
    expect(readFileSync(join(stagingRoot, "uploads", "invoices", "q3.pdf"), "utf8")).toBe(
      "also not ours\n",
    );
  });

  it("leavesALiveRunAloneAndSkipsShuruPruneWhichCannotTellWhoseVmIsWhose", async () => {
    const stagingRoot = stagingRootWith(1);
    const live = join(stagingBaseFor(stagingRoot), `run-${process.ppid}-live`);
    mkdirSync(join(live, "sessions"), { recursive: true });
    const report = (await cleanupOf(stagingRoot)()).report;

    expect(sessionStagingDirs(stagingBaseFor(stagingRoot))).toEqual([`run-${process.ppid}-live`]);
    expect(shuruPrune.calls).toBe(0);
    expect(report.split("\n")).toEqual([
      `attest: reclaimed 1 orphaned session staging directory under ${stagingBaseFor(stagingRoot)}`,
      "attest: left 1 staging directory in use by a running attest process; skipped `shuru prune`, which cannot tell a live run's VMs from leftovers. Re-run when nothing is running.",
    ]);
  });
});
