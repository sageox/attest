import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GUEST_FIXTURES_DIR } from "../../../src/backends/shuru/config.js";
// Imported from the module, not the entry point: `stageSession` is not
// published.
import {
  GUEST_BUNDLE_ENV,
  GUEST_CLOSURE_RULES,
  GUEST_FRAMEWORK_API_DEPENDENCIES,
  GUEST_RUNTIME_DEPENDENCIES,
  GUEST_STAGEHAND_SUBPATH_EXPORTS,
  discardSharedStaging,
  discardStagedSessions,
  stageSession,
  stagingBaseFor,
  stagingFaultHooks,
} from "../../../src/backends/shuru/staging.js";
import type { SessionFile } from "../../../src/index.js";
import { importSpecifiers } from "../../helpers/source-scan.js";
import { makeManifest } from "../../runtime/harness.js";

// The pack tests rebuild `dist/` in another worker. A bundle that reads a
// half-written module fails, and staging then copies, as it should.
const DIST_MAY_BE_REBUILDING = { retry: 2 };

const cleanup: Array<() => void> = [];
let sharedStagingRoot: string | undefined;

afterAll(() => {
  discardSharedStaging();
  for (const fn of cleanup) fn();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getSharedStagingRoot(): string {
  sharedStagingRoot ??= tempDir("shuru-staging-shared-");
  return sharedStagingRoot;
}

const BUNDLE_FILES: SessionFile[] = [
  { location: "/attest/bundle/manifest.json", content: { kind: "text", text: "{}\n" } },
  {
    location: "/attest/bundle/package.json",
    content: { kind: "text", text: '{"type":"module"}\n' },
  },
  { location: "/attest/bundle/runtime-entry.js", content: { kind: "text", text: "// entry\n" } },
  {
    location: "/attest/bundle/modules/drivers/web/greet.js",
    content: { kind: "text", text: "export const verbs = {};\n" },
  },
];

/** The process's own directory under the staging base: `<base>/run-<pid>-x/sessions/<id>`. */
function runRootHolding(staged: { sessionRoot: string }): string {
  return dirname(dirname(staged.sessionRoot));
}

function stage(files: readonly SessionFile[] = BUNDLE_FILES, realBrowser = false) {
  const staged = stageSession({
    sessionId: "stage-test",
    files,
    // The adapter's runtime is derived inside stageSession, so these tests
    // stage the real `dist/`, which the `pretest` hook builds. Reusing one
    // stagingRoot across read-only tests lets stageSession share the lean and
    // browser runtime closures instead of recopying thousands of files per test.
    stagingRoot: getSharedStagingRoot(),
    sessionDir: "/attest/session",
    descriptorFilename: "session.json",
    realBrowser,
  });
  cleanup.push(() => staged.cleanup());
  return staged;
}

describe("resolving the abstract file list into mounts (ADR-004 D3)", () => {
  it("mountsTheRuntimeTheSessionDescriptorAndTheResolvedBundleFromOneStagingRoot", () => {
    const staged = stage();
    // Every source is relative: shuru refuses a mount source outside its CWD,
    // and the staging root is that CWD. The bundle's files collapse into one
    // mount at their covering directory because mounts must not nest.
    expect(staged.sessionSource).toMatch(/^\.\/run-\d+-[^/]+\/sessions\/stage-test-[^/]+$/);
    expect(staged.mounts).toEqual([
      { source: `./runtime-cache/${basename(staged.runtimeDir)}`, location: "/attest/runtime" },
      { source: `${staged.sessionSource}/session`, location: "/attest/session" },
      { source: `${staged.sessionSource}/files/attest/bundle`, location: "/attest/bundle" },
    ]);
    expect(staged.entryPath).toBe("/attest/runtime/backends/shuru/guest/daemon-entry.js");
    expect(staged.descriptorPath).toBe("/attest/session/session.json");
  });

  it("materializesLiteralContentThatWasNeverAHostPath", () => {
    const staged = stage([
      ...BUNDLE_FILES,
      { location: "/etc/appdata/config.json", content: { kind: "text", text: '{"a":1}' } },
      {
        location: "/etc/appdata/seed.bin",
        content: { kind: "bytes", bytes: new Uint8Array([1, 2]) },
      },
    ]);
    const extra = staged.mounts.filter((m: { location: string }) => m.location === "/etc/appdata");
    expect(extra).toHaveLength(1);
    const dir = join(staged.root, (extra[0] as { source: string }).source.slice(2));
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe('{"a":1}');
    expect([...readFileSync(join(dir, "seed.bin"))]).toEqual([1, 2]);
  });

  it("neverMountsAnAncestorOfTheAdapterSOwnMounts", () => {
    // The climb must stop below a directory containing the runtime or the
    // session descriptor: mounting `/attest` would shadow the daemon's own code.
    const staged = stage([
      ...BUNDLE_FILES,
      { location: "/attest/extra/note.txt", content: { kind: "text", text: "hi" } },
    ]);
    expect(staged.mounts.map((m: { location: string }) => m.location)).toEqual([
      "/attest/runtime",
      "/attest/session",
      "/attest/bundle",
      "/attest/extra",
    ]);
  });

  it("refusesAWritableEntryAndSaysWhy", () => {
    // ADR-004 D9: a `:rw` mount needs --allow-host-writes, which grants the
    // session write access to the host filesystem.
    expect(() =>
      stage([{ location: "/out/x", content: { kind: "text", text: "" }, writable: true }]),
    ).toThrow(/ADR-004 decision 9|write access to the HOST/);
  });

  it("refusesARelativeLocationBecauseALocationIsInsideTheSession", () => {
    expect(() =>
      stage([{ location: "relative/path.txt", content: { kind: "text", text: "" } }]),
    ).toThrow(/not absolute/);
  });

  it("refusesTwoEntriesForOneLocationInsteadOfSilentlyKeepingTheLast", () => {
    expect(() =>
      stage([
        { location: "/etc/appdata/config.json", content: { kind: "text", text: "a" } },
        { location: "/etc/appdata/config.json", content: { kind: "text", text: "b" } },
      ]),
    ).toThrow(/two entries/);
  });

  // Each refusal happens after the tree and the runtime copy are on disk, and
  // the returned handle is the only route to `cleanup()`.
  for (const [name, files, refusal] of [
    [
      "a writable entry",
      [{ location: "/out/x", content: { kind: "text", text: "" }, writable: true }],
      /requests write access, which this adapter refuses/,
    ],
    [
      "two entries for one location",
      [
        { location: "/etc/appdata/config.json", content: { kind: "text", text: "a" } },
        { location: "/etc/appdata/config.json", content: { kind: "text", text: "b" } },
      ],
      /two entries for "\/etc\/appdata\/config\.json"/,
    ],
    [
      "a relative location",
      [{ location: "relative/path.txt", content: { kind: "text", text: "" } }],
      /is not absolute; a location is a path INSIDE the session/,
    ],
  ] as const satisfies ReadonlyArray<readonly [string, readonly SessionFile[], RegExp]>) {
    it(`leavesNoStagingTreeBehindWhenItRefuses: ${name}`, () => {
      const stagingRoot = tempDir("shuru-staging-leak-");
      const base = stagingBaseFor(stagingRoot);
      expect(() =>
        stageSession({
          sessionId: "stage-leak",
          files,
          stagingRoot,
          sessionDir: "/attest/session",
          descriptorFilename: "session.json",
        }),
      ).toThrow(refusal);
      // The base and the process's run root may exist; what must not survive is
      // the per-session tree or a runtime copy.
      const runs = readdirSync(base);
      expect(runs).toHaveLength(1);
      const run = join(base, runs[0] as string);
      expect(readdirSync(join(run, "sessions"))).toEqual([]);
      expect(readdirSync(run).sort()).toEqual(["attest-shuru.json", "sessions"]);
    });
  }

  it("stagesTheAdaptersOwnCompiledRuntime: derived from this module, not configured", () => {
    const staged = stage();
    expect(
      readFileSync(join(staged.runtimeDir, "backends/shuru/guest/daemon-entry.js"), "utf8"),
    ).toContain("daemon-entry.js <session-descriptor.json>");
  });

  it("refusesAResolvedFileThatWouldLandInsideTheAdapterSOwnMounts", () => {
    expect(() =>
      stage([
        ...BUNDLE_FILES,
        {
          location: "/attest/runtime/backends/extra.js",
          content: { kind: "text", text: "export default {};" },
        },
      ]),
    ).toThrow(/would nest one mount inside another/);
  });

  it("refusesAResolvedFileThatWouldLandInTheAdapterSFixtureRoot", () => {
    // Reserved unconditionally: this stage has no fixture to mount, and the
    // entry is still refused.
    const at = new RegExp(`would place content at "${GUEST_FIXTURES_DIR}"`);
    expect(() =>
      stage([
        ...BUNDLE_FILES,
        { location: `${GUEST_FIXTURES_DIR}/speech.txt`, content: { kind: "text", text: "hi" } },
      ]),
    ).toThrow(at);
    expect(() =>
      stage([
        ...BUNDLE_FILES,
        { location: `${GUEST_FIXTURES_DIR}/deep/x.txt`, content: { kind: "text", text: "hi" } },
      ]),
    ).toThrow(/would nest one mount inside another/);
  });

  it("writesTheBootDescriptorWhereTheSessionWillReadIt", () => {
    const staged = stage();
    staged.writeDescriptor({ sessionId: "stage-test", port: 8642 });
    const written = JSON.parse(
      readFileSync(join(staged.sessionRoot, "session/session.json"), "utf8"),
    );
    expect(written).toEqual({ sessionId: "stage-test", port: 8642 });
  });
});

/**
 * The runtime is staged once per process and shared. A per-session copy
 * creates about 7,700 new host paths each time, which grew macOS fseventsd's
 * memory without bound.
 */
describe("one staged runtime per process, shared by its sessions", () => {
  function stageIn(stagingRoot: string, sessionId: string, realBrowser = false) {
    const staged = stageSession({
      sessionId,
      files: BUNDLE_FILES,
      stagingRoot,
      sessionDir: "/attest/session",
      descriptorFilename: "session.json",
      realBrowser,
    });
    cleanup.push(() => staged.cleanup());
    return staged;
  }

  function entriesUnder(dir: string): number {
    let count = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      count += 1;
      if (entry.isDirectory()) count += entriesUnder(join(dir, entry.name));
    }
    return count;
  }

  it("stagesTheRuntimeOnceAndEachLaterSessionOnlyItsOwnContent", () => {
    const root = tempDir("shuru-shared-");
    const first = stageIn(root, "sid-a");
    const before = entriesUnder(first.root);
    const second = stageIn(root, "sid-b");
    expect(second.root).toBe(first.root);
    expect(second.runtimeDir).toBe(first.runtimeDir);
    expect(second.sessionRoot).not.toBe(first.sessionRoot);
    expect(basename(second.runtimeDir)).toMatch(/^runtime-lean-/);
    expect(second.mounts[0]).toEqual({
      source: `./runtime-cache/${basename(second.runtimeDir)}`,
      location: "/attest/runtime",
    });
    // The +1 is the second tree's own directory entry.
    expect(entriesUnder(first.root) - before).toBe(entriesUnder(second.sessionRoot) + 1);
    expect(entriesUnder(second.sessionRoot)).toBeLessThan(20);
  });

  it("keepsTheBrowserRuntimeApartFromTheLeanOne", () => {
    const root = getSharedStagingRoot();
    const lean = stageIn(root, "sid-lean");
    const browser = stageIn(root, "sid-browser", true);
    expect(browser.runtimeDir).not.toBe(lean.runtimeDir);
    expect(existsSync(join(browser.runtimeDir, "node_modules", "@browserbasehq"))).toBe(true);
    expect(existsSync(join(lean.runtimeDir, "node_modules", "@browserbasehq"))).toBe(false);
    expect(basename(browser.runtimeDir)).toMatch(/^runtime-browser-/);
    expect(browser.mounts[0]).toEqual({
      source: `./runtime-cache/${basename(browser.runtimeDir)}`,
      location: "/attest/runtime",
    });
  });

  it("givesSessionsWithTheSameIdSeparateTrees", () => {
    const root = tempDir("shuru-same-id-");
    const one = stageIn(root, "sid-same");
    const two = stageIn(root, "sid-same");
    expect(two.sessionRoot).not.toBe(one.sessionRoot);
    one.writeDescriptor({ n: 1 });
    two.writeDescriptor({ n: 2 });
    expect(JSON.parse(readFileSync(join(one.sessionRoot, "session/session.json"), "utf8"))).toEqual(
      {
        n: 1,
      },
    );
  });

  function runRootOf(stagingRoot: string): string {
    expect(() =>
      stageSession({
        sessionId: "sid-probe",
        files: [{ location: "relative", content: { kind: "text", text: "" } }],
        stagingRoot,
        sessionDir: "/attest/session",
        descriptorFilename: "session.json",
      }),
    ).toThrow();
    const base = stagingBaseFor(stagingRoot);
    const [run] = readdirSync(base);
    return join(base, run as string);
  }

  it("removesAHalfCopiedRuntimeAndStagesItAgainForTheNextSession", () => {
    const root = tempDir("shuru-runtime-fault-");
    const run = runRootOf(root);
    let half: string | undefined;
    stagingFaultHooks.afterRuntimeCopy = (dest) => {
      half = dest;
      throw new Error("injected staging fault");
    };
    try {
      expect(() => stageIn(root, "sid-fault")).toThrow(/injected staging fault/);
    } finally {
      stagingFaultHooks.afterRuntimeCopy = undefined;
    }
    expect(half).toBeDefined();
    expect(existsSync(half as string)).toBe(false);
    expect(readdirSync(run).filter((name) => name.startsWith("runtime-"))).toEqual([]);
    expect(readdirSync(join(run, "sessions"))).toEqual([]);
    const next = stageIn(root, "sid-after-fault");
    expect(existsSync(join(next.runtimeDir, "backends/shuru/guest/daemon-entry.js"))).toBe(true);
  });

  it("restagesWhenTheRunRootIsRemovedUnderneathTheProcess", () => {
    const root = tempDir("shuru-root-removed-");
    const first = stageIn(root, "sid-before");
    rmSync(runRootHolding(first), { recursive: true, force: true });
    const second = stageIn(root, "sid-after");
    expect(runRootHolding(second)).not.toBe(runRootHolding(first));
    expect(existsSync(join(second.runtimeDir, "package.json"))).toBe(true);
  });

  it("stagesAFreshTreeWhenARuntimeIsDamagedAndNeverTouchesTheOneVmsMount", () => {
    // A runtime already handed to a VM is never repaired in place: copying
    // into it, or removing it, would change files under running guests.
    const root = tempDir("shuru-runtime-damaged-");
    const first = stageIn(root, "sid-before");
    rmSync(join(first.runtimeDir, ".attest-runtime-complete"));
    const entry = join(first.runtimeDir, "backends/shuru/guest/daemon-entry.js");
    const before = statSync(entry);
    const second = stageIn(root, "sid-after");
    expect(second.runtimeDir).not.toBe(first.runtimeDir);
    expect(existsSync(join(second.runtimeDir, ".attest-runtime-complete"))).toBe(true);
    const after = statSync(entry);
    expect([after.ino, after.mtimeMs, after.size]).toEqual([
      before.ino,
      before.mtimeMs,
      before.size,
    ]);
    expect(existsSync(join(first.runtimeDir, ".attest-runtime-complete"))).toBe(false);
  });

  it("leavesTheDamagedTreeUntouchedWhenItsReplacementFailsToStage", () => {
    const root = tempDir("shuru-runtime-restage-fault-");
    const first = stageIn(root, "sid-before");
    rmSync(join(first.runtimeDir, ".attest-runtime-complete"));
    const entry = join(first.runtimeDir, "backends/shuru/guest/daemon-entry.js");
    const before = statSync(entry);
    const names = readdirSync(first.runtimeDir).sort();
    let replacement: string | undefined;
    stagingFaultHooks.afterRuntimeCopy = (dest) => {
      replacement = dest;
      throw new Error("injected re-stage fault");
    };
    try {
      expect(() => stageIn(root, "sid-fault")).toThrow(/injected re-stage fault/);
    } finally {
      stagingFaultHooks.afterRuntimeCopy = undefined;
    }
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(first.runtimeDir);
    expect(existsSync(replacement as string)).toBe(false);
    expect(readdirSync(first.runtimeDir).sort()).toEqual(names);
    const after = statSync(entry);
    expect([after.ino, after.mtimeMs, after.size]).toEqual([
      before.ino,
      before.mtimeMs,
      before.size,
    ]);
    expect(readdirSync(dirname(first.runtimeDir))).toEqual([basename(first.runtimeDir)]);
  });

  it("writesTheShuruConfigOnceWhenTheRunRootIsCreatedAndNeverRewritesIt", () => {
    // Every concurrent `shuru run` of the run reads this one file. Rewriting it
    // for a later session would truncate it under a launch that is reading it.
    const root = tempDir("shuru-config-once-");
    const first = stageIn(root, "sid-a");
    const config = join(first.root, first.configPath);
    expect(readFileSync(config, "utf8")).toBe("{}\n");
    expect(readdirSync(runRootHolding(first)).filter((name) => name.includes(".tmp"))).toEqual([]);
    const inode = statSync(config).ino;
    writeFileSync(config, '{"being-read":true}\n');
    for (const id of ["sid-b", "sid-c"]) {
      const later = stageIn(root, id);
      expect(later.root).toBe(first.root);
      expect(later.configPath).toBe(first.configPath);
    }
    stageIn(root, "sid-d", true);
    expect(readFileSync(config, "utf8")).toBe('{"being-read":true}\n');
    expect(statSync(config).ino).toBe(inode);
  });

  it("namesTheConfigRelativeToShurusCwdSoARelativeStagingRootStillFindsIt", () => {
    // Shuru resolves `--config` against its CWD, the staging base. A path joined
    // onto a relative staging root would name `<root>/<root>/…/attest-shuru.json`.
    const stagingRoot = relative(process.cwd(), tempDir("shuru-config-relative-"));
    expect(isAbsolute(stagingRoot)).toBe(false);
    const staged = stageIn(stagingRoot, "sid-relative");
    expect(isAbsolute(staged.root)).toBe(false);
    expect(staged.configPath).toMatch(/^\.\/run-\d+-[^/]+\/attest-shuru\.json$/);
    expect(readFileSync(join(staged.root, staged.configPath), "utf8")).toBe("{}\n");
  });

  it("restagesARunRootWhoseConfigIsGoneAndRemovesTheOldOneOnlyWhenTheRunEnds", () => {
    const root = tempDir("shuru-config-removed-");
    const first = stageIn(root, "sid-before");
    rmSync(join(first.root, first.configPath));
    const second = stageIn(root, "sid-after");
    expect(runRootHolding(second)).not.toBe(runRootHolding(first));
    expect(readFileSync(join(second.root, second.configPath), "utf8")).toBe("{}\n");
    // VMs may still mount the replaced root's runtime, so it stays until the
    // run's release, and then goes with the current one.
    expect(existsSync(join(first.runtimeDir, "package.json"))).toBe(true);
    discardSharedStaging();
    expect(existsSync(runRootHolding(first))).toBe(false);
    expect(existsSync(runRootHolding(second))).toBe(false);
  });

  it("removesOnlyTheSessionsTreeOnCleanupAndTheWholeRunRootOnDiscard", () => {
    const root = tempDir("shuru-lifetimes-");
    const first = stageIn(root, "sid-1");
    const second = stageIn(root, "sid-2");
    first.cleanup();
    expect(existsSync(first.sessionRoot)).toBe(false);
    expect(existsSync(second.sessionRoot)).toBe(true);
    expect(existsSync(join(first.runtimeDir, "package.json"))).toBe(true);
    discardSharedStaging();
    expect(existsSync(runRootHolding(first))).toBe(false);
    // The published runtime outlives the run that built it.
    expect(existsSync(join(first.runtimeDir, "package.json"))).toBe(true);
    const third = stageIn(root, "sid-3");
    expect(runRootHolding(third)).not.toBe(runRootHolding(first));
    expect(third.runtimeDir).toBe(first.runtimeDir);
    expect(existsSync(join(third.runtimeDir, "package.json"))).toBe(true);
  });
});

describe("reclaiming the staging trees interrupted runs left behind", () => {
  it("removesEverySessionTreeUnderTheBaseAndReportsHowMany", () => {
    const base = tempDir("shuru-discard-base-");
    mkdirSync(join(base, "sess-a", "files"), { recursive: true });
    writeFileSync(join(base, "sess-a", "files", "manifest.json"), "{}\n");
    mkdirSync(join(base, "sess-b"), { recursive: true });

    expect(discardStagedSessions(base)).toEqual({ base, removed: 2 });
    expect(readdirSync(base)).toEqual([]);
  });

  it("leavesTheBaseAndAnythingBesideTheSessionTreesAlone", () => {
    // A sibling directory as well as a file: the sweep removes directories.
    const base = tempDir("shuru-discard-sibling-");
    writeFileSync(join(base, "notes.txt"), "mine\n");
    mkdirSync(join(base, "sess-a"));

    expect(discardStagedSessions(base).removed).toBe(1);
    expect(readdirSync(base)).toEqual(["notes.txt"]);
  });

  it("neverSweepsTheDirectoryTheUserConfigured: only the segment this adapter owns under it", () => {
    // `stagingBaseFor` nests an adapter-owned segment under whatever root it is
    // given, so the sweep only reaches trees `stageSession` created.
    const configured = tempDir("shuru-user-root-");
    mkdirSync(join(configured, "uploads", "invoices"), { recursive: true });
    writeFileSync(join(configured, "uploads", "invoices", "q3.pdf"), "not ours\n");

    const base = stagingBaseFor(configured);
    expect(base).toBe(join(configured, "attest-shuru"));

    mkdirSync(join(base, "sess-a", "files"), { recursive: true });
    const result = discardStagedSessions(base);

    expect(result.removed).toBe(1);
    expect(readdirSync(base)).toEqual([]);
    expect(readdirSync(configured).sort()).toEqual(["attest-shuru", "uploads"]);
    expect(readFileSync(join(configured, "uploads", "invoices", "q3.pdf"), "utf8")).toBe(
      "not ours\n",
    );
  });

  it("keepsTheRunRootOfAProcessThatIsStillAliveAndRemovesADeadOnes", () => {
    // A run root serves every session its process will still start, so prune
    // must not take one out from under a live run. Only a pid that no longer
    // exists (ESRCH) proves its owner is gone.
    const base = tempDir("shuru-discard-live-");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    mkdirSync(join(base, `run-${process.pid}-mine`));
    mkdirSync(join(base, `run-${process.ppid}-parent`));
    mkdirSync(join(base, `run-${dead}-gone`));
    mkdirSync(join(base, "sess-legacy"));

    expect(discardStagedSessions(base)).toEqual({ base, removed: 2, inUse: 2 });
    expect(readdirSync(base).sort()).toEqual(
      [`run-${process.pid}-mine`, `run-${process.ppid}-parent`].sort(),
    );
  });

  it("reportsNothingRemovedForABaseNothingWasEverStagedUnder", () => {
    const base = join(tempDir("shuru-discard-absent-"), "never-created");
    expect(discardStagedSessions(base)).toEqual({ base, removed: 0 });
  });
});

describe("staging the browser dependencies as one bundled file each", () => {
  function countFiles(dir: string): number {
    let count = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      count += entry.isDirectory() ? countFiles(join(dir, entry.name)) : 1;
    }
    return count;
  }

  it("stagesStagehandAndToughCookieAsSingleFilesAndNoneOfTheirClosure", () => {
    const nm = join(stage(BUNDLE_FILES, true).runtimeDir, "node_modules");
    for (const name of ["@browserbasehq/stagehand", "tough-cookie"]) {
      const dir = join(nm, ...name.split("/"));
      expect(existsSync(join(dir, "index.mjs"))).toBe(true);
      expect(existsSync(join(dir, "dist"))).toBe(false);
      expect(existsSync(join(dir, "node_modules"))).toBe(false);
    }
    // Inside the bundle now, so a second copy beside it would never be read.
    expect(existsSync(join(nm, "@ai-sdk"))).toBe(false);
    expect(existsSync(join(nm, "chrome-launcher"))).toBe(false);
    // Two files per mapped subpath plus the bundle and its manifest.
    expect(countFiles(join(nm, "@browserbasehq", "stagehand"))).toBe(
      2 + Object.keys(GUEST_STAGEHAND_SUBPATH_EXPORTS).length,
    );
    // The closure copy is about 5,000 files; the bound leaves zod room to grow.
    expect(countFiles(nm)).toBeLessThan(1500);
  });

  it("keepsZodOutsideTheBundleSoTheDaemonAndStagehandShareOneCopy", () => {
    const nm = join(stage(BUNDLE_FILES, true).runtimeDir, "node_modules");
    expect(existsSync(join(nm, "zod", "package.json"))).toBe(true);
    const bundle = readFileSync(join(nm, "@browserbasehq", "stagehand", "index.mjs"), "utf8");
    expect(bundle).toMatch(/from "zod(\/[^"]*)?"/);
    // A bundled zod would carry its own version constant.
    expect(bundle).not.toContain("node_modules/zod/");
  });

  it("theStagedBundleImportsAndItsSubpathsAreTheBundlesOwnClasses", async () => {
    const dir = join(stage(BUNDLE_FILES, true).runtimeDir, "node_modules");
    const stagehandDir = join(dir, "@browserbasehq", "stagehand");
    const manifest = JSON.parse(readFileSync(join(stagehandDir, "package.json"), "utf8")) as {
      version: string;
      exports: Record<string, string>;
    };
    const installed = JSON.parse(
      readFileSync("node_modules/@browserbasehq/stagehand/package.json", "utf8"),
    ) as { version: string };
    expect(manifest.version).toBe(installed.version);
    expect(manifest.exports["."]).toBe("./index.mjs");

    const load = (file: string) =>
      import(pathToFileURL(join(stagehandDir, file)).href) as Promise<Record<string, unknown>>;
    const root = await load("index.mjs");
    expect(typeof root.Stagehand).toBe("function");
    // The judge's model adapter comes from the same entry.
    expect(typeof root.getAISDKLanguageModel).toBe("function");
    for (const [subpath, exported] of Object.entries(GUEST_STAGEHAND_SUBPATH_EXPORTS)) {
      const file = manifest.exports[`./${subpath}`];
      expect(file, subpath).toBeDefined();
      const shim = await load(file as string);
      expect(typeof shim[exported], subpath).toBe("function");
      // One class identity: `instanceof` against the subpath import must hold
      // for objects the bundled Stagehand constructs.
      expect(Object.values(root), subpath).toContain(shim[exported]);
    }
    const cookies = (await import(
      pathToFileURL(join(dir, "tough-cookie", "index.mjs")).href
    )) as Record<string, unknown>;
    expect(typeof cookies.CookieJar).toBe("function");
  });

  it("stagesTheCopiedClosureInItsOwnTreeWhenBundlingIsSwitchedOff", () => {
    const bundled = stage(BUNDLE_FILES, true).runtimeDir;
    vi.stubEnv(GUEST_BUNDLE_ENV, "off");
    try {
      const copied = stage(BUNDLE_FILES, true).runtimeDir;
      expect(copied).not.toBe(bundled);
      expect(existsSync(join(copied, "node_modules", "@ai-sdk", "anthropic", "package.json"))).toBe(
        true,
      );
      // The tree a VM may still mount is left as it was.
      expect(
        existsSync(join(bundled, "node_modules", "@browserbasehq", "stagehand", "index.mjs")),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a published runtime is reused by later runs and never rewritten", () => {
  function stageRun(stagingRoot: string, realBrowser = false) {
    const staged = stageSession({
      sessionId: "cache-test",
      files: BUNDLE_FILES,
      stagingRoot,
      sessionDir: "/attest/session",
      descriptorFilename: "session.json",
      realBrowser,
    });
    cleanup.push(() => staged.cleanup());
    return staged;
  }

  /** What the end of a process does: its run roots go, published runtimes stay. */
  function endRun(): void {
    discardSharedStaging();
  }

  function snapshot(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const full = join(entry.parentPath, entry.name);
        const stat = statSync(full);
        return `${relative(dir, full)} ${stat.size} ${stat.mtimeMs}`;
      })
      .sort();
  }

  it("aSecondRunStagesNothing: it mounts the tree the first run published", () => {
    const root = tempDir("shuru-cache-reuse-");
    const first = stageRun(root, true);
    const published = snapshot(first.runtimeDir);
    endRun();
    expect(existsSync(first.runtimeDir)).toBe(true);
    // Any copy or bundle in the second run would pass through this hook.
    stagingFaultHooks.afterRuntimeCopy = () => {
      throw new Error("the second run built a runtime");
    };
    try {
      const second = stageRun(root, true);
      expect(second.runtimeDir).toBe(first.runtimeDir);
      expect(snapshot(second.runtimeDir)).toEqual(published);
    } finally {
      stagingFaultHooks.afterRuntimeCopy = undefined;
    }
  });

  it("everyMountSourceResolvesInsideTheDirectoryShuruRunsIn", () => {
    const staged = stageRun(tempDir("shuru-cache-cwd-"));
    staged.writeDescriptor({});
    for (const mount of staged.mounts) {
      expect(mount.source.startsWith("./"), mount.source).toBe(true);
      expect(mount.source.includes(".."), mount.source).toBe(false);
      expect(existsSync(join(staged.root, mount.source)), mount.source).toBe(true);
    }
    expect(existsSync(join(staged.root, staged.configPath))).toBe(true);
  });

  it("leavesATreeThatLostAFileAsItIsAndPublishesAWholeOneBesideIt", () => {
    const root = tempDir("shuru-cache-damaged-");
    const first = stageRun(root);
    endRun();
    // What an OS temp sweep does to a tree nobody read for a few days.
    rmSync(join(first.runtimeDir, "node_modules", "zod", "package.json"));
    const damaged = snapshot(first.runtimeDir);
    const second = stageRun(root);
    expect(second.runtimeDir).not.toBe(first.runtimeDir);
    expect(dirname(second.runtimeDir)).toBe(dirname(first.runtimeDir));
    expect(existsSync(join(second.runtimeDir, "node_modules", "zod", "package.json"))).toBe(true);
    // A VM of another run may still be mounting the damaged tree.
    expect(snapshot(first.runtimeDir)).toEqual(damaged);
    endRun();
    // The whole one is found again, not a third built.
    expect(stageRun(root).runtimeDir).toBe(second.runtimeDir);
  });

  it("leavesNoHalfBuiltTreeUnderANameARunLooksFor", () => {
    const root = tempDir("shuru-cache-halfbuilt-");
    stagingFaultHooks.afterRuntimeCopy = () => {
      throw new Error("interrupted");
    };
    try {
      expect(() => stageRun(root)).toThrow("interrupted");
    } finally {
      stagingFaultHooks.afterRuntimeCopy = undefined;
    }
    expect(readdirSync(join(stagingBaseFor(root), "runtime-cache"))).toEqual([]);
  });

  it("refusesACacheDirectoryAnotherUserCouldWriteInto", () => {
    const root = tempDir("shuru-cache-open-");
    const cache = join(stagingBaseFor(root), "runtime-cache");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    chmodSync(stagingBaseFor(root), 0o700);
    chmodSync(cache, 0o777);
    expect(() => stageRun(root)).toThrow(/runtime cache .* writable by no one else/);
  });

  it.skipIf(process.platform !== "darwin")(
    "refusesACacheDirectoryWhoseMacAclLetsOthersWriteDespiteItsMode",
    () => {
      const root = tempDir("shuru-cache-acl-");
      stageRun(root);
      endRun();
      const cache = join(stagingBaseFor(root), "runtime-cache");
      execFileSync("/bin/chmod", ["+a", "everyone allow add_file,delete_child", cache]);
      expect(() => stageRun(root)).toThrow(/runtime cache .* writable by no one else/);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "doesNotReuseAPublishedRuntimeWithOneFileOthersCanWrite",
    () => {
      // Its size can stay the same, so the file and byte counts would not show it.
      const root = tempDir("shuru-cache-acl-file-");
      const first = stageRun(root);
      endRun();
      const [file] = readdirSync(first.runtimeDir, { recursive: true, withFileTypes: true }).filter(
        (entry) => entry.isFile() && entry.name.endsWith(".js"),
      );
      execFileSync("/bin/chmod", [
        "+a",
        "everyone allow write",
        join(file?.parentPath ?? "", file?.name ?? ""),
      ]);
      expect(stageRun(root).runtimeDir).not.toBe(first.runtimeDir);
    },
  );

  it("pruneKeepsPublishedRuntimesWhileARunIsAliveAndRemovesThemWhenNoneIs", () => {
    const root = tempDir("shuru-cache-prune-");
    const base = stagingBaseFor(root);
    const staged = stageRun(root);
    // This process's run root is alive, so its VMs may be mounting the tree.
    expect(discardStagedSessions(base).inUse).toBe(1);
    expect(existsSync(staged.runtimeDir)).toBe(true);
    endRun();
    expect(discardStagedSessions(base).inUse).toBeUndefined();
    expect(existsSync(join(base, "runtime-cache"))).toBe(false);
  });
});

describe("staging Attest's own runtime as a few bundled files", () => {
  function runtimeFiles(dir: string, root = dir): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "node_modules") return [];
      const full = join(dir, entry.name);
      return entry.isDirectory() ? runtimeFiles(full, root) : [relative(root, full)];
    });
  }

  /** Bare specifiers a staged file loads at import time, following its chunks. */
  function staticBareImports(runtimeDir: string, entryRel: string): Set<string> {
    const bare = new Set<string>();
    const seen = new Set<string>();
    const stack = [join(runtimeDir, entryRel)];
    while (stack.length > 0) {
      const file = stack.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const specs = importSpecifiers(readFileSync(file, "utf8"), {
        includeTypeOnly: false,
        includeDynamic: false,
      });
      for (const spec of specs) {
        if (spec.startsWith(".")) stack.push(join(dirname(file), spec));
        else if (!spec.startsWith("node:")) bare.add(spec);
      }
    }
    return bare;
  }

  it("stagesAHandfulOfFilesAtTheEntryPathsTheAdapterAndTheAliasUse", DIST_MAY_BE_REBUILDING, () => {
    const { runtimeDir } = stage();
    const files = runtimeFiles(runtimeDir);
    expect(files).toContain("backends/shuru/guest/daemon-entry.js");
    // What an executor package's `@sageox/attest` alias re-exports.
    expect(files).toContain("index.js");
    // The copied runtime is about 370 files.
    expect(files.length).toBeLessThan(40);
  });

  it("keepsOneCopyOfEveryModuleForTheDaemonAndThePublicEntry", DIST_MAY_BE_REBUILDING, () => {
    const { runtimeDir } = stage();
    const defining = runtimeFiles(runtimeDir).filter((file) =>
      /\b(class MissingSessionResourceError|MissingSessionResourceError = class)\b/.test(
        readFileSync(join(runtimeDir, file), "utf8"),
      ),
    );
    // One definition, in a chunk both entries import: two would make an
    // executor package's `instanceof` miss the daemon's own errors.
    expect(defining).toHaveLength(1);
    expect(dirname(defining[0] as string)).toBe("runtime");
  });

  it("loadsNothingAtDaemonBootThatOnlyThePublicEntryNeeds", () => {
    const { runtimeDir } = stage();
    // A session without executor packages stages neither yaml nor @cucumber/*.
    expect(
      [...staticBareImports(runtimeDir, "backends/shuru/guest/daemon-entry.js")].sort(),
    ).toEqual([...GUEST_RUNTIME_DEPENDENCIES].sort());
    expect([...staticBareImports(runtimeDir, "index.js")]).toEqual(
      expect.arrayContaining([...GUEST_FRAMEWORK_API_DEPENDENCIES]),
    );
  });

  it("leavesThePackageLookupOneDirectoryBelowTheRootWhereItFindsNodeModules", () => {
    const { runtimeDir } = stage();
    const holders = runtimeFiles(runtimeDir).filter((file) =>
      readFileSync(join(runtimeDir, file), "utf8").includes(
        'new URL("../node_modules/", import.meta.url)',
      ),
    );
    expect(holders).toHaveLength(1);
    expect(dirname(holders[0] as string)).toBe("runtime");
  });

  it("copiesTheRuntimeFileForFileWhenBundlingIsSwitchedOff", () => {
    vi.stubEnv(GUEST_BUNDLE_ENV, "off");
    try {
      const { runtimeDir } = stage();
      expect(existsSync(join(runtimeDir, "runtime", "daemon.js"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("staging the Stagehand closure for real-browser sessions", () => {
  // The copied closure is what a host without a bundler stages.
  beforeAll(() => {
    vi.stubEnv(GUEST_BUNDLE_ENV, "off");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it.each(["text", "bytes"] as const)(
    "stages the judge provider closure from a %s manifest without requesting a browser",
    (kind) => {
      const manifest = makeManifest([{ id: "judge" }]);
      const entry = manifest.executors[0];
      if (!entry) throw new Error("missing judge declaration");
      entry.runtime = { module: "@sageox/attest", exportName: "createJudgeExecutor" };
      const text = JSON.stringify(manifest);
      const files = BUNDLE_FILES.map(
        (file): SessionFile =>
          file.location.endsWith("/manifest.json")
            ? {
                ...file,
                content: kind === "text" ? { kind, text } : { kind, bytes: Buffer.from(text) },
              }
            : file,
      );
      const staged = stage(files, false);
      const nm = join(staged.runtimeDir, "node_modules");
      expect(existsSync(join(nm, "@browserbasehq", "stagehand", "package.json"))).toBe(true);
      expect(existsSync(join(nm, "@ai-sdk", "anthropic", "package.json"))).toBe(true);
    },
  );

  function stagedPackageDirs(nodeModules: string): string[] {
    if (!existsSync(nodeModules)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(nodeModules, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of readdirSync(full, { withFileTypes: true })) {
          if (scoped.isDirectory()) out.push(join(full, scoped.name));
        }
      } else {
        out.push(full);
      }
    }
    return out.flatMap((dir) => [dir, ...stagedPackageDirs(join(dir, "node_modules"))]);
  }

  /** Node's resolution rule over the STAGED tree only: nearest node_modules/<name>
   *  walking up from the importer, stopping at the staged runtime root. */
  function resolvesInStagedTree(fromDir: string, name: string, root: string): boolean {
    let dir = fromDir;
    for (;;) {
      if (existsSync(join(dir, "node_modules", ...name.split("/"), "package.json"))) return true;
      if (dir === root) return false;
      const parent = dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }

  function stagedNames(nodeModules: string): Set<string> {
    const names = new Set<string>();
    for (const dir of stagedPackageDirs(nodeModules)) {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name?: string;
      };
      if (manifest.name !== undefined) names.add(manifest.name);
    }
    return names;
  }

  it("defaultStagingCarriesNoBrowserClosure: a subprocess-only or dry-run session stays lean", () => {
    const staged = stage();
    const nm = join(staged.runtimeDir, "node_modules");
    expect(existsSync(join(nm, "zod", "package.json"))).toBe(true);
    // The tui executor's screen loads at every daemon boot; its PTY addon never does.
    expect(existsSync(join(nm, "@xterm", "headless", "package.json"))).toBe(true);
    expect(existsSync(join(nm, "node-pty"))).toBe(false);
    expect(existsSync(join(nm, "@browserbasehq"))).toBe(false);
    expect(existsSync(join(nm, "@ai-sdk"))).toBe(false);
  });

  it("realBrowserStagingResolvesEveryRuntimeEdgeOfTheClosure: no module-not-found one VM boundary away", () => {
    const staged = stage(BUNDLE_FILES, true);
    const nm = join(staged.runtimeDir, "node_modules");
    expect(existsSync(join(nm, "@browserbasehq", "stagehand", "package.json"))).toBe(true);

    // Turns a Stagehand version bump that adds a dependency red on the host
    // instead of inside a microVM.
    const excluded = (name: string): boolean =>
      (GUEST_CLOSURE_RULES.excluded as readonly string[]).includes(name) ||
      GUEST_CLOSURE_RULES.excludedPrefixes.some((p) => name.startsWith(p));
    const unresolved: string[] = [];
    let edges = 0;
    for (const dir of stagedPackageDirs(nm)) {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      const names = new Set<string>(Object.keys(manifest.dependencies ?? {}));
      for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
        if (
          (GUEST_CLOSURE_RULES.allowedOptionals as readonly string[]).includes(name) ||
          GUEST_CLOSURE_RULES.allowedOptionalPrefixes.some((p) => name.startsWith(p))
        ) {
          names.add(name);
        }
      }
      for (const name of Object.keys(manifest.peerDependencies ?? {})) {
        if (manifest.peerDependenciesMeta?.[name]?.optional !== true) names.add(name);
      }
      for (const name of names) {
        if (excluded(name)) continue;
        edges += 1;
        if (!resolvesInStagedTree(dir, name, staged.runtimeDir)) {
          unresolved.push(`${manifest.name ?? dir} -> ${name}`);
        }
      }
    }
    expect(unresolved).toEqual([]);
    // Non-vacuous: the walk must have seen the real closure, not an empty dir.
    expect(edges).toBeGreaterThan(100);
  });

  it("realBrowserStagingAppliesTheLeanRules: natives and dead weight out, static-import optionals in", () => {
    const staged = stage(BUNDLE_FILES, true);
    const nm = join(staged.runtimeDir, "node_modules");
    const names = stagedNames(nm);

    for (const name of GUEST_CLOSURE_RULES.excluded) {
      expect(names.has(name), `${name} must not be staged`).toBe(false);
    }
    expect([...names].some((n) => n.startsWith("@types/"))).toBe(false);

    // Must-keeps: LLMProvider imports every @ai-sdk provider statically, so
    // each optionally-declared one is load-bearing at import time; pino-pretty
    // is a worker-thread bare require; chrome-launcher is how LOCAL mode
    // starts Chromium.
    const stagehandManifest = JSON.parse(
      readFileSync(join(nm, "@browserbasehq", "stagehand", "package.json"), "utf8"),
    ) as { optionalDependencies?: Record<string, string> };
    const declaredProviders = Object.keys(stagehandManifest.optionalDependencies ?? {}).filter(
      (n) => n.startsWith("@ai-sdk/"),
    );
    expect(declaredProviders.length).toBeGreaterThan(5);
    for (const name of declaredProviders) {
      expect(names.has(name), `${name} must be staged`).toBe(true);
    }
    for (const name of ["ollama-ai-provider-v2", "chrome-launcher", "pino-pretty", "ws"]) {
      expect(names.has(name), `${name} must be staged`).toBe(true);
    }

    const stagehandDir = join(nm, "@browserbasehq", "stagehand");
    expect(existsSync(join(stagehandDir, "dist", "esm", "index.js"))).toBe(true);
    expect(existsSync(join(stagehandDir, "dist", "cjs"))).toBe(false);
    expect(existsSync(join(stagehandDir, "dist", "esm", "tests"))).toBe(false);
    const strippedLeft: string[] = [];
    const walkFiles = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full);
        else if ([".map", ".d.ts", ".d.mts", ".d.cts", ".md"].some((s) => entry.name.endsWith(s)))
          strippedLeft.push(full);
      }
    };
    walkFiles(stagehandDir);
    expect(strippedLeft).toEqual([]);
  });
});
