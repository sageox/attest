import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { bundleProject } from "../../src/cli/bundle-project.js";
import type { Diagnostic } from "../../src/contracts/diagnostic.js";
import { AttestError, type FinalizedRegistry } from "../../src/index.js";
import {
  type ExecutorPackage,
  collectExecutorPackages,
  resolveBundleSessionFiles,
  resolveExecutorPackage,
  sessionFilesDigest,
} from "../../src/runtime/index.js";
import {
  ECHO_EXPORT,
  ECHO_PACKAGE,
  LINKED_OUTSIDE_SECRET,
  type StorePackage,
  fixtureProject,
  linkedFixtureProject,
  storeProject,
} from "../helpers/executor-package-fixture.js";
import { makeManifest } from "./harness.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});
const track = (dir: string): void => {
  tmpDirs.push(dir);
};
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  track(dir);
  return dir;
}

// Shaped like the registry finalize() returns, holding only what bundling reads.
function registryWith(appDir: URL, module: string): FinalizedRegistry {
  return {
    config: { project: { acceptanceRoot: new URL("acceptance/", appDir) } },
    drivers: [],
    executors: [
      {
        id: "echo",
        config: { greeting: "hi" },
        evidence: {},
        manifestEntry: { runtime: { module, exportName: ECHO_EXPORT } },
      },
    ],
  } as unknown as FinalizedRegistry;
}

function bundle(appDir: URL, module = ECHO_PACKAGE) {
  return bundleProject({
    registry: registryWith(appDir, module),
    appDir,
    bundleDir: freshDir("attest-executor-package-bundle-"),
    envAllowlist: [],
    networkAllowlist: [],
  });
}

function diagnosticCode(err: unknown): string | undefined {
  return err instanceof AttestError ? err.diagnostics[0]?.code : undefined;
}

// The manifest is a wire document: parsed strictly, never substring-matched.
const manifestEntrySchema = z
  .object({
    executors: z.array(
      z.strictObject({
        id: z.string(),
        runtime: z.strictObject({ module: z.string(), exportName: z.string() }),
        config: z.record(z.string(), z.unknown()),
        evidence: z.record(z.string(), z.unknown()),
        package: z.strictObject({ name: z.string(), version: z.string() }).optional(),
      }),
    ),
  })
  .passthrough();

describe("an executor package's bundle provenance", () => {
  it("recordsTheNameAndTheVersionInstalledForTheProject: resolved from the app directory", () => {
    const project = fixtureProject(track);
    const { manifestPath, bundleDir } = bundle(project.appDir);

    const manifest = manifestEntrySchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    expect(manifest.executors).toEqual([
      {
        id: "echo",
        runtime: { module: ECHO_PACKAGE, exportName: ECHO_EXPORT },
        config: { greeting: "hi" },
        evidence: {},
        package: { name: ECHO_PACKAGE, version: "1.2.3" },
      },
    ]);
    // Declared, never vendored: the package's code is not bundle material.
    expect(resolveBundleSessionFiles(bundleDir).map((file) => file.location)).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);
  });

  it("changesTheBundleWhenTheInstalledVersionChanges: a stale session can never match", () => {
    const at123 = bundle(fixtureProject(track).appDir);
    const at124 = bundle(fixtureProject(track, { version: "1.2.4" }).appDir);
    expect(at124.manifest.executors[0]?.package?.version).toBe("1.2.4");
    expect(sessionFilesDigest(resolveBundleSessionFiles(at123.bundleDir))).not.toBe(
      sessionFilesDigest(resolveBundleSessionFiles(at124.bundleDir)),
    );
  });

  it("refusesAPackageTheProjectDoesNotHaveInstalledAndNamesTheInstallCommand", () => {
    const empty = pathToFileURL(`${freshDir("attest-executor-package-empty-")}/`);
    let caught: unknown;
    try {
      bundle(empty);
    } catch (err) {
      caught = err;
    }
    expect(diagnosticCode(caught)).toBe("attest.cli.bundle");
    expect((caught as Error).message).toContain(`npm install --save-dev ${ECHO_PACKAGE}`);
  });

  it("neverFallsBackToTheFrameworksOwnInstall: a package only Attest depends on is not the project's", () => {
    // zod is installed for the framework (this checkout's node_modules) but
    // not in the fixture project, so resolving from anywhere but the app
    // directory would find it.
    const project = fixtureProject(track);
    let caught: unknown;
    try {
      resolveExecutorPackage("zod-executor", "zod", project.appDir);
    } catch (err) {
      caught = err;
    }
    expect(diagnosticCode(caught)).toBe("attest.executor-package.unavailable");
  });

  it("refusesARelativeFactoryThatDoesNotExist: a typo is not mistaken for a package", () => {
    const project = fixtureProject(track);
    expect(() => bundle(project.appDir, "./executors/missing.js")).toThrow(
      /no such file exists under/,
    );
  });

  it("refusesAPackageSubpath: provenance names the package whose version is checked", () => {
    const project = fixtureProject(track);
    expect(() => bundle(project.appDir, `${ECHO_PACKAGE}/sub`)).toThrow(
      /neither a project-relative factory module nor an npm package name/,
    );
  });
});

describe("collecting an executor package for the backend", () => {
  it("shipsThePackageAndItsDependencyButNeitherTheOptionalNativeNorTheFramework", () => {
    const project = fixtureProject(track);
    const { manifest } = bundle(project.appDir);
    const [pkg, ...rest] = collectExecutorPackages(manifest, project.appDir);

    expect(rest).toEqual([]);
    expect(pkg?.name).toBe(ECHO_PACKAGE);
    expect(pkg?.version).toBe("1.2.3");
    expect(pkg?.files.map((file) => file.path)).toEqual([
      "index.js",
      "node_modules/echo-dep/index.js",
      "node_modules/echo-dep/package.json",
      "package.json",
    ]);
  });

  it("refusesWhenTheInstallChangedSinceTheBundleWasGenerated", () => {
    const project = fixtureProject(track);
    const { manifest } = bundle(project.appDir);
    const reinstalled = fixtureProject(track, { version: "9.9.9" });
    let caught: unknown;
    try {
      collectExecutorPackages(manifest, reinstalled.appDir);
    } catch (err) {
      caught = err;
    }
    expect(diagnosticCode(caught)).toBe("attest.executor-package.unavailable");
    expect((caught as Error).message).toContain("9.9.9 is installed now");
  });

  it("refusesADependencyThatIsNotInstalledOnTheHostNotInsideTheSession", () => {
    const project = fixtureProject(track);
    const { manifest } = bundle(project.appDir);
    rmSync(join(project.dir, "node_modules", "echo-dep"), { recursive: true, force: true });
    expect(() => collectExecutorPackages(manifest, project.appDir)).toThrow(
      /dependency "echo-dep" of @fixture\/attest-echo-executor .* is not installed/,
    );
  });
});

// The echo package's whole staged tree: never echo-native, never the framework.
const ECHO_STAGED = [
  "index.js",
  "node_modules/echo-dep/index.js",
  "node_modules/echo-dep/package.json",
  "package.json",
];

describe("an optional dependency named again elsewhere in the manifest", () => {
  it("staysUnstagedWhenDependenciesAlsoNamesIt: npm lets the optional entry win", () => {
    const project = fixtureProject(track, {
      manifest: { dependencies: { "echo-dep": "1.0.0", "echo-native": "1.0.0" } },
    });
    const { manifest } = bundle(project.appDir);
    const [pkg] = collectExecutorPackages(manifest, project.appDir);
    expect(pkg?.files.map((file) => file.path)).toEqual(ECHO_STAGED);
  });

  it("isNotRequiredWhenARequiredPeerAlsoNamesIt: an install without it still collects", () => {
    const project = fixtureProject(track, {
      manifest: { peerDependencies: { "@sageox/attest": "*", "echo-native": "1.0.0" } },
    });
    rmSync(join(project.dir, "node_modules", "echo-native"), { recursive: true, force: true });
    const { manifest } = bundle(project.appDir);
    const [pkg] = collectExecutorPackages(manifest, project.appDir);
    expect(pkg?.files.map((file) => file.path)).toEqual(ECHO_STAGED);
  });
});

// A warning, not a wire document, but its detail is open JSON: pinned strictly.
const linkWarningSchema = z.strictObject({
  severity: z.literal("warning"),
  code: z.literal("attest.executor-package.link-outside-package"),
  message: z.string(),
  detail: z.strictObject({
    offender: z.literal(ECHO_PACKAGE),
    count: z.literal(1),
    paths: z.tuple([z.literal("dist/host-link")]),
  }),
});

function collectLinked(options: { files?: boolean } = {}) {
  const project = linkedFixtureProject(track, options);
  const { manifest } = bundle(project.appDir);
  const diagnostics: Diagnostic[] = [];
  const [pkg, ...rest] = collectExecutorPackages(manifest, project.appDir, (diagnostic) => {
    diagnostics.push(diagnostic);
  });
  expect(rest).toEqual([]);
  if (pkg === undefined) throw new Error("no package collected");
  return { pkg, diagnostics };
}

function textOf(pkg: ExecutorPackage): string {
  return pkg.files
    .map((file) =>
      file.content.kind === "text"
        ? file.content.text
        : Buffer.from(file.content.bytes).toString("utf8"),
    )
    .join("\n");
}

describe("the files of a linked executor package that reach a session", () => {
  it("shipsOnlyWhatNpmWouldPublish: files, main and exports targets, license, never the rest", () => {
    const { pkg, diagnostics } = collectLinked();
    expect(pkg.files.map((file) => file.path)).toEqual([
      "LICENSE",
      "dist/echo.js",
      "dist/index.js",
      "extra.js",
      "legacy.js",
      "node_modules/echo-dep/index.js",
      "node_modules/echo-dep/package.json",
      "package.json",
    ]);
    expect(textOf(pkg)).not.toContain("SYNTHETIC_TOKEN");
    expect(textOf(pkg)).not.toContain(LINKED_OUTSIDE_SECRET);
    expect(diagnostics.map((diagnostic) => linkWarningSchema.parse(diagnostic))).toHaveLength(1);
  });

  it("neverShipsCredentialOrVcsFilesWithoutAFilesListEither", () => {
    const { pkg, diagnostics } = collectLinked({ files: false });
    expect(pkg.files.map((file) => file.path)).toEqual([
      "LICENSE",
      "dist/echo.js",
      "dist/index.js",
      "extra.js",
      "legacy.js",
      "node_modules/echo-dep/index.js",
      "node_modules/echo-dep/package.json",
      "package.json",
      "src/echo.ts",
    ]);
    expect(textOf(pkg)).not.toContain("SYNTHETIC_TOKEN");
    expect(textOf(pkg)).not.toContain(LINKED_OUTSIDE_SECRET);
    expect(diagnostics.map((diagnostic) => linkWarningSchema.parse(diagnostic))).toHaveLength(1);
  });

  it("reportsNothingForAPackageWithNoLinkOutOfIt", () => {
    const project = fixtureProject(track);
    const { manifest } = bundle(project.appDir);
    const diagnostics: Diagnostic[] = [];
    collectExecutorPackages(manifest, project.appDir, (diagnostic) => {
      diagnostics.push(diagnostic);
    });
    expect(diagnostics).toEqual([]);
  });
});

const LAYOUT_PACKAGE = "attest-layout-executor";

/** Collects the store's entry package and stages it where a backend would. */
function stageFromStore(store: Record<string, StorePackage>): string {
  const project = storeProject(track, "entry", store);
  const [pkg] = collectExecutorPackages(
    makeManifest([
      {
        id: "layout",
        runtime: { module: LAYOUT_PACKAGE, exportName: "create" },
        package: { name: LAYOUT_PACKAGE, version: "1.0.0" },
      },
    ]),
    project.appDir,
  );
  if (pkg === undefined) throw new Error("no package collected");
  const root = join(freshDir("attest-executor-package-staged-"), "node_modules", LAYOUT_PACKAGE);
  for (const file of pkg.files) {
    const target = join(root, ...file.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content.kind === "text" ? file.content.text : file.content.bytes);
  }
  return root;
}

/** What `require(name)` yields from the staged package at `rel`: its `name@version`. */
function resolvedFrom(root: string, rel: string, name: string): unknown {
  return createRequire(join(root, rel, "package.json"))(name);
}

describe("the staged layout of a closure with two versions of a name", () => {
  it("nestsADependencyWhoseRootCopyANearerVersionShadows: c@2 still resolves b@1", () => {
    // entry → a@1, b@1, c@1; a@1 → b@2 → c@2 → b@1.
    const root = stageFromStore({
      entry: {
        name: LAYOUT_PACKAGE,
        version: "1.0.0",
        deps: { a: "a@1", b: "b@1", c: "c@1" },
      },
      "a@1": { name: "a", version: "1.0.0", deps: { b: "b@2" } },
      "b@1": { name: "b", version: "1.0.0" },
      "b@2": { name: "b", version: "2.0.0", deps: { c: "c@2" } },
      "c@1": { name: "c", version: "1.0.0" },
      "c@2": { name: "c", version: "2.0.0", deps: { b: "b@1" } },
    });
    const c2 = "node_modules/a/node_modules/b/node_modules/c";
    expect(resolvedFrom(root, c2, "./index.js")).toBe("c@2.0.0");
    expect(resolvedFrom(root, c2, "b")).toBe("b@1.0.0");
    expect(resolvedFrom(root, "node_modules/a/node_modules/b", "c")).toBe("c@2.0.0");
    expect(resolvedFrom(root, "node_modules/a", "b")).toBe("b@2.0.0");
    expect(resolvedFrom(root, "", "b")).toBe("b@1.0.0");
    expect(resolvedFrom(root, "", "c")).toBe("c@1.0.0");
  });

  it("closesACycleAcrossVersionsWithOneNestedRepeat: the inner copy finds its dependency above it", () => {
    // entry → x@1, a@1, b@1; x@1 → a@2 → x@2 → b@2 → x@1.
    const root = stageFromStore({
      entry: {
        name: LAYOUT_PACKAGE,
        version: "1.0.0",
        deps: { x: "x@1", a: "a@1", b: "b@1" },
      },
      "x@1": { name: "x", version: "1.0.0", deps: { a: "a@2" } },
      "x@2": { name: "x", version: "2.0.0", deps: { b: "b@2" } },
      "a@1": { name: "a", version: "1.0.0" },
      "a@2": { name: "a", version: "2.0.0", deps: { x: "x@2" } },
      "b@1": { name: "b", version: "1.0.0" },
      "b@2": { name: "b", version: "2.0.0", deps: { x: "x@1" } },
    });
    const b2 = "node_modules/x/node_modules/a/node_modules/x/node_modules/b";
    expect(resolvedFrom(root, b2, "./index.js")).toBe("b@2.0.0");
    expect(resolvedFrom(root, b2, "x")).toBe("x@1.0.0");
    expect(resolvedFrom(root, `${b2}/node_modules/x`, "a")).toBe("a@2.0.0");
  });

  it("refusesACycleItCouldOnlyNestForever: a clear error, never a runaway recursion", () => {
    // entry → a@1, b@1; b@1 → a@2 → b@2 → a@1 → b@1: each copy shadows the next.
    expect(() =>
      stageFromStore({
        entry: { name: LAYOUT_PACKAGE, version: "1.0.0", deps: { a: "a@1", b: "b@1" } },
        "a@1": { name: "a", version: "1.0.0", deps: { b: "b@1" } },
        "a@2": { name: "a", version: "2.0.0", deps: { b: "b@2" } },
        "b@1": { name: "b", version: "1.0.0", deps: { a: "a@2" } },
        "b@2": { name: "b", version: "2.0.0", deps: { a: "a@1" } },
      }),
    ).toThrow(/cycle across two versions of a package/);
  });
});
