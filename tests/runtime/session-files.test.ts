import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type SessionFile,
  generateBundle,
  hostPathFor,
  materializeSessionFiles,
  sessionBundleDirOf,
} from "../../src/index.js";
import { coveringDirectories, resolveBundleSessionFiles } from "../../src/runtime/index.js";

const fixtureRoot = new URL("../fixtures/runtime-bundle-app/", import.meta.url);

const tmpDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function writeBundle(bundleDir: string, files: Record<string, string>): void {
  mkdirSync(bundleDir, { recursive: true });
  for (const [rel, contents] of Object.entries(files)) {
    const target = join(bundleDir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, contents);
  }
}

function forgedManifest(runtimeEntry: string): string {
  return JSON.stringify({
    version: 1,
    runtimeEntry,
    drivers: [],
    executors: [],
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
  });
}

const GENUINE_ENTRY =
  "export const bundleModules = { executorFactories: new Map(), driverModules: [] };";

function symlinkOver(target: string, aliasPath: string): void {
  unlinkSync(aliasPath);
  symlinkSync(target, aliasPath);
}

function generatedBundleDir(): string {
  const bundleDir = freshDir("attest-session-files-");
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      { surface: "web", module: "greet", sourceUrl: new URL("drivers/web/greet.ts", fixtureRoot) },
    ],
    executors: [
      {
        id: "fake",
        exportName: "createRuntimeFakeExecutor",
        config: { prefix: "echo:" },
        evidence: {},
        sourceUrl: new URL("executors/runtime-fake.ts", fixtureRoot),
      },
    ],
  });
  return bundleDir;
}

describe("resolving a bundle into the abstract file list (ADR-004 D3)", () => {
  it("carriesEveryModuleTheManifestDeclaresAsContentAtASessionLocation", () => {
    const files = resolveBundleSessionFiles(generatedBundleDir());
    expect(files.map((f) => f.location).sort()).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/modules/drivers/web/greet.js",
      "/attest/bundle/modules/executors/fake.js",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);
    const driver = files.find((f) => f.location.endsWith("greet.js"));
    expect(driver?.content.kind).toBe("text");
    expect(driver?.content).toMatchObject({ text: expect.stringContaining("export const verbs") });
  });

  it("carriesNoHostPathAnywhereInTheList: the property a second backend depends on", () => {
    const bundleDir = generatedBundleDir();
    const serialized = JSON.stringify(resolveBundleSessionFiles(bundleDir));
    expect(serialized).not.toContain(bundleDir);
    expect(serialized).not.toContain(tmpdir());
  });

  it("resolvesToACallerChosenSessionLocationWithoutAssumingAConstant", () => {
    const files = resolveBundleSessionFiles(generatedBundleDir(), { location: "/srv/attest" });
    expect(sessionBundleDirOf(files)).toBe("/srv/attest");
    for (const file of files) expect(file.location.startsWith("/srv/attest/")).toBe(true);
  });

  it("refusesAManifestSpecifierThatEscapesTheBundle: a forged specifier must not ship host code into a session", () => {
    // The manifest schema accepts any specifier, so containment has to be
    // enforced where the file is read.
    const bundleDir = freshDir("attest-session-files-forged-");
    writeBundle(bundleDir, {
      "manifest.json": forgedManifest("../../attest.server.js"),
      "package.json": '{"type":"module"}',
    });
    expect(() => resolveBundleSessionFiles(bundleDir)).toThrow(/outside the bundle directory/);
  });

  it("readsThroughASymlinkedBundleEntry: the rule is about escape, not indirection", () => {
    // A blanket symlink ban would break a legitimately linked bundle tree (a pnpm
    // store, a build cache).
    const bundleDir = freshDir("attest-session-files-inner-link-");
    writeBundle(bundleDir, {
      "manifest.json": forgedManifest("./runtime-entry.js"),
      "package.json": '{"type":"module"}',
      "runtime-entry.js": GENUINE_ENTRY,
    });
    writeFileSync(join(bundleDir, "real-entry.js"), GENUINE_ENTRY);
    symlinkOver(join(bundleDir, "real-entry.js"), join(bundleDir, "runtime-entry.js"));
    const entry = resolveBundleSessionFiles(bundleDir).find((f) =>
      f.location.endsWith("runtime-entry.js"),
    );
    expect(entry?.content).toMatchObject({ text: GENUINE_ENTRY });
  });

  it("failsOnTheHostWhenAManifestEntryHasNoFile: not at daemon boot inside a session", () => {
    const bundleDir = freshDir("attest-session-files-missing-");
    writeBundle(bundleDir, {
      "manifest.json": forgedManifest("./runtime-entry.js"),
      "package.json": '{"type":"module"}',
      "runtime-entry.js": GENUINE_ENTRY,
    });
    unlinkSync(join(bundleDir, "runtime-entry.js"));
    expect(() => resolveBundleSessionFiles(bundleDir)).toThrow(/could not be read/);
  });

  it("skipsAPackageSpecifierBecauseThatCodeIsTheAdapterSToSupply", () => {
    const bundleDir = freshDir("attest-session-files-builtin-");
    writeBundle(bundleDir, {
      "manifest.json": JSON.stringify({
        version: 1,
        runtimeEntry: "./runtime-entry.js",
        drivers: [],
        executors: [
          {
            id: "cli",
            runtime: { module: "@sageox/attest", exportName: "createCliExecutor" },
            config: {},
            evidence: {},
          },
        ],
        acceptanceRoot: "acceptance",
        envAllowlist: [],
        networkAllowlist: [],
      }),
      "package.json": '{"type":"module"}',
      "runtime-entry.js": GENUINE_ENTRY,
    });
    expect(resolveBundleSessionFiles(bundleDir).map((f) => f.location)).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);
  });
});

describe("reading the list back, adapter-side", () => {
  it("findsTheBundleRootFromTheListRatherThanAConstant", () => {
    const files: SessionFile[] = [
      { location: "/somewhere/else/manifest.json", content: { kind: "text", text: "{}" } },
    ];
    expect(sessionBundleDirOf(files)).toBe("/somewhere/else");
  });

  it("refusesAListWithNoBundleAtAll: an adapter must not guess a location", () => {
    expect(() => sessionBundleDirOf([])).toThrow(/no bundle manifest.json/);
  });

  it("refusesTwoBundlesBecauseOnlyOneCanBeBooted", () => {
    const files: SessionFile[] = [
      { location: "/a/manifest.json", content: { kind: "text", text: "{}" } },
      { location: "/b/manifest.json", content: { kind: "text", text: "{}" } },
    ];
    expect(() => sessionBundleDirOf(files)).toThrow(/2 manifest.json entries/);
  });

  it("materializesOntoAHostRootMirroringSessionLocations", () => {
    const root = freshDir("attest-session-files-host-");
    materializeSessionFiles(
      [
        { location: "/attest/bundle/manifest.json", content: { kind: "text", text: "{}" } },
        {
          location: "/attest/bundle/modules/x.js",
          content: { kind: "bytes", bytes: new Uint8Array([1, 2, 3]) },
        },
      ],
      root,
    );
    expect(readFileSync(hostPathFor(root, "/attest/bundle/manifest.json"), "utf8")).toBe("{}");
    expect([...readFileSync(hostPathFor(root, "/attest/bundle/modules/x.js"))]).toEqual([1, 2, 3]);
  });

  it("refusesATraversingLocationBeforeItEscapesTheStagingTree", () => {
    const root = freshDir("attest-session-files-escape-");
    expect(() =>
      materializeSessionFiles(
        [{ location: "/attest/../../etc/passwd", content: { kind: "text", text: "x" } }],
        root,
      ),
    ).toThrow(/normalized absolute path/);
  });
});

describe("covering directories for a mount-based substrate", () => {
  it("collapsesABundleTreeIntoOneDirectory", () => {
    expect(
      coveringDirectories([
        "/attest/bundle/manifest.json",
        "/attest/bundle/modules/drivers/web/greet.js",
        "/attest/bundle/modules/executors/fake.js",
      ]),
    ).toEqual(["/attest/bundle"]);
  });

  it("neverWidensBeyondADirectoryTheListNames: one file under /etc must not mount over /etc", () => {
    // Climbing to the shallowest non-root ancestor would replace the session's
    // whole /etc with a tree containing one file.
    expect(coveringDirectories(["/etc/appdata/config.json"])).toEqual(["/etc/appdata"]);
  });

  it("refusesToShadowADirectoryTheAdapterNeedsForItsOwnRuntime", () => {
    expect(() =>
      coveringDirectories(["/attest/note.txt"], ["/attest/runtime", "/attest/session"]),
    ).toThrow(/contains "\/attest\/runtime"/);
  });

  it("refusesToNestAMountInsideADirectoryTheAdapterAlreadySatisfies", () => {
    // A cover that lands inside a reserved directory nests one mount in another:
    // an error or a silent shadowing depending on the substrate.
    expect(() =>
      coveringDirectories(
        ["/attest/runtime/backends/extra.js"],
        ["/attest/runtime", "/attest/session"],
      ),
    ).toThrow(/inside "\/attest\/runtime"/);
  });
});
