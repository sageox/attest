import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { bundleProject } from "../../src/cli/bundle-project.js";
import { AttestError, type FinalizedRegistry } from "../../src/index.js";
import {
  collectExecutorPackages,
  resolveBundleSessionFiles,
  resolveExecutorPackage,
  sessionFilesDigest,
} from "../../src/runtime/index.js";
import { ECHO_EXPORT, ECHO_PACKAGE, fixtureProject } from "../helpers/executor-package-fixture.js";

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
