import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { parseProjectBundleManifest, parseRuntimeEnvelope } from "../../src/contracts/index.js";
import { type CallAddress, createDaemonSession } from "../../src/index.js";
import type { ExecutorPackageSource } from "../../src/runtime/index.js";
import { makeManifest, makeModules } from "./harness.js";

const NAME = "@acme/attest-greeter";
const SAY: CallAddress = { surface: "svc", module: "greeter", verb: "say" };

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  (globalThis as { __greeterImports?: number }).__greeterImports = undefined;
});
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * A staged `node_modules` holding one package at `version`. Importing its
 * entry counts into a global, so a refusal can be shown to have imported
 * nothing.
 */
function stagedModules(version: string): string {
  const modules = freshDir("attest-binding-modules-");
  const dir = join(modules, ...NAME.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: NAME, version, type: "module", exports: "./index.js" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    [
      "globalThis.__greeterImports = (globalThis.__greeterImports ?? 0) + 1;",
      "export function createGreeter(config) {",
      '  return { id: "greeter", async execute(action) {',
      '    return { status: "completed", raw: { said: `${config.greeting}, ${action.payload.who}` } };',
      "  } };",
      "}",
    ].join("\n"),
  );
  return modules;
}

// Resolution as Node would do it for this tree, so containment can be faked
// in one place: `resolveTo` overrides where the specifier lands.
function sourceFor(modules: string, resolveTo?: string): ExecutorPackageSource {
  return {
    modulesDir: pathToFileURL(`${modules}/`),
    resolve: (specifier) =>
      resolveTo ?? pathToFileURL(join(modules, ...specifier.split("/"), "index.js")).href,
  };
}

const importCount = (): number =>
  (globalThis as { __greeterImports?: number }).__greeterImports ?? 0;

function declared(version: string) {
  return makeManifest([
    {
      id: "greeter",
      config: { greeting: "hello" },
      runtime: { module: NAME, exportName: "createGreeter" },
      package: { name: NAME, version },
    },
  ]);
}

const modules = makeModules(
  {},
  {
    surface: "svc",
    module: "greeter",
    verbs: {
      say: async (ctx) =>
        (await ctx.dispatch({ executor: "greeter", kind: "say", payload: { who: "Person A" } }))
          .raw,
    },
  },
);

async function bootFailure(options: Parameters<typeof createDaemonSession>[0]): Promise<{
  code: string | undefined;
  message: string;
}> {
  try {
    const daemon = await createDaemonSession(options);
    await daemon.dispose();
  } catch (err) {
    const diagnostics = (err as { diagnostics?: { code: string }[] }).diagnostics;
    return { code: diagnostics?.[0]?.code, message: (err as Error).message };
  }
  throw new Error("the daemon booted; a refusal was expected");
}

describe("the daemon binds an executor package only when declared, staged and version-checked", () => {
  it("bindsADeclaredStagedPackageAtTheManifestVersion: its factory serves the session", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-package-bound",
      manifest: declared("1.0.0"),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: sourceFor(stagedModules("1.0.0")),
    });
    try {
      const envelope = parseRuntimeEnvelope(await daemon.invoke(SAY, {}));
      expect(envelope.status).toBe("completed");
      expect(z.strictObject({ said: z.string() }).parse(envelope.data)).toEqual({
        said: "hello, Person A",
      });
    } finally {
      await daemon.dispose();
    }
  });

  it("bindsWhenTheStagedTreeIsNamedThroughASymlink: Node resolves to real paths (macOS /var)", async () => {
    const staged = realpathSync(stagedModules("1.0.0"));
    const alias = join(freshDir("attest-binding-link-"), "modules");
    symlinkSync(staged, alias, "dir");
    const daemon = await createDaemonSession({
      sessionId: "sess-package-symlinked",
      manifest: declared("1.0.0"),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      // Named through the link; resolved, as Node does, to the real file.
      executorPackages: sourceFor(
        alias,
        pathToFileURL(join(staged, ...NAME.split("/"), "index.js")).href,
      ),
    });
    await daemon.dispose();
    expect(importCount()).toBe(1);
  });

  it("refusesAStagedVersionTheManifestDoesNotName: naming the package and both versions", async () => {
    const failure = await bootFailure({
      sessionId: "sess-package-mismatch",
      manifest: declared("1.0.0"),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: sourceFor(stagedModules("2.0.0")),
    });
    expect(failure.code).toBe("attest.runtime.executor-package-version-mismatch");
    expect(failure.message).toContain(`${NAME}@1.0.0`);
    expect(failure.message).toContain(`${NAME}@2.0.0`);
    expect(importCount()).toBe(0);
  });

  it("refusesAPackageTheBackendDidNotStage", async () => {
    const failure = await bootFailure({
      sessionId: "sess-package-unstaged",
      manifest: declared("1.0.0"),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: sourceFor(freshDir("attest-binding-empty-")),
    });
    expect(failure.code).toBe("attest.runtime.executor-package-unavailable");
    expect(failure.message).toContain("did not stage");
  });

  it("refusesASpecifierThatResolvesOutsideTheStagedPackage: the version check read another tree", async () => {
    const staged = stagedModules("1.0.0");
    const elsewhere = stagedModules("1.0.0");
    const failure = await bootFailure({
      sessionId: "sess-package-escapes",
      manifest: declared("1.0.0"),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: sourceFor(
        staged,
        pathToFileURL(join(elsewhere, ...NAME.split("/"), "index.js")).href,
      ),
    });
    expect(failure.code).toBe("attest.runtime.executor-package-unavailable");
    expect(failure.message).toContain("outside the staged package");
    expect(importCount()).toBe(0);
  });

  it("refusesAnUndeclaredBareSpecifier: a package name without provenance is never resolved or imported", async () => {
    let resolved = 0;
    const staged = stagedModules("1.0.0");
    const failure = await bootFailure({
      sessionId: "sess-package-undeclared",
      manifest: makeManifest([
        { id: "greeter", runtime: { module: NAME, exportName: "createGreeter" } },
      ]),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: {
        modulesDir: pathToFileURL(`${staged}/`),
        resolve: (specifier) => {
          resolved += 1;
          return pathToFileURL(join(staged, ...specifier.split("/"), "index.js")).href;
        },
      },
    });
    expect(failure.code).toBe("attest.runtime.missing-executor-factory");
    expect(resolved).toBe(0);
    expect(importCount()).toBe(0);
  });

  it("refusesAPackageWhoseEntryLacksTheDeclaredExport", async () => {
    const failure = await bootFailure({
      sessionId: "sess-package-no-export",
      manifest: makeManifest([
        {
          id: "greeter",
          runtime: { module: NAME, exportName: "createSomethingElse" },
          package: { name: NAME, version: "1.0.0" },
        },
      ]),
      modules,
      artifactsDir: freshDir("attest-binding-artifacts-"),
      executorPackages: sourceFor(stagedModules("1.0.0")),
    });
    expect(failure.code).toBe("attest.runtime.executor-package-export-missing");
  });
});

describe("the manifest ties an executor package's provenance to its module", () => {
  it("refusesProvenanceNamingAPackageTheEntryDoesNotImport", () => {
    let caught: unknown;
    try {
      parseProjectBundleManifest({
        version: 1,
        runtimeEntry: "./runtime-entry.js",
        drivers: [],
        executors: [
          {
            id: "greeter",
            runtime: { module: "@acme/other", exportName: "createGreeter" },
            config: {},
            evidence: {},
            package: { name: NAME, version: "1.0.0" },
          },
        ],
        acceptanceRoot: "acceptance",
        envAllowlist: [],
        networkAllowlist: [],
      });
    } catch (err) {
      caught = err;
    }
    const issues = (caught as { issues?: { path: unknown[]; message: string }[] }).issues;
    expect(issues?.map((issue) => issue.path)).toEqual([["executors", 0, "package", "name"]]);
    expect(issues?.[0]?.message).toContain(`declares package "${NAME}" but runtime module`);
  });
});
