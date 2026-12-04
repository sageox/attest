import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parseProjectBundleManifest, parseRuntimeEnvelope } from "../../src/contracts/index.js";
import {
  type GenerateBundleOptions,
  createDaemonSession,
  generateBundle,
  loadBundle,
  readBundleManifest,
} from "../../src/index.js";

const fixtureRoot = new URL("../fixtures/runtime-bundle-app/", import.meta.url);

function bundleOptions(bundleDir: string): GenerateBundleOptions {
  return {
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: ["FIXTURE_API_KEY"],
    networkAllowlist: ["app.example.com"],
    drivers: [
      {
        surface: "web",
        module: "greet",
        sourceUrl: new URL("drivers/web/greet.ts", fixtureRoot),
      },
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
  };
}

const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-bundle-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("bundle generation transpiles .ts sources to loadable ESM ", () => {
  it("emitsTranspiledModulesAndValidManifest: manifest specifiers point at written .js files", () => {
    const dir = freshDir();
    const { manifest, manifestPath } = generateBundle(bundleOptions(dir));

    expect(() =>
      parseProjectBundleManifest(JSON.parse(readFileSync(manifestPath, "utf8"))),
    ).not.toThrow();
    expect(manifest.runtimeEntry).toBe("./runtime-entry.js");
    expect(manifest.drivers[0]?.specifier).toBe("./modules/drivers/web/greet.js");
    expect(manifest.executors[0]?.runtime.module).toBe("./modules/executors/fake.js");

    expect(existsSync(join(dir, "runtime-entry.js"))).toBe(true);
    expect(existsSync(join(dir, "modules/drivers/web/greet.js"))).toBe(true);
    expect(existsSync(join(dir, "modules/executors/fake.js"))).toBe(true);
    expect(existsSync(join(dir, "package.json"))).toBe(true);

    const driverJs = readFileSync(join(dir, "modules/drivers/web/greet.js"), "utf8");
    // The word may appear in a retained comment, so match import declarations.
    expect(driverJs).not.toMatch(/^\s*import[\s{*'"(]/m);
    expect(driverJs).not.toMatch(/\.ts["']/);
  });

  it("generatesDeterministically: equal inputs produce byte-identical bundles", () => {
    const a = freshDir();
    const b = freshDir();
    generateBundle(bundleOptions(a));
    generateBundle(bundleOptions(b));
    for (const rel of [
      "runtime-entry.js",
      "manifest.json",
      "modules/drivers/web/greet.js",
      "modules/executors/fake.js",
    ]) {
      expect(readFileSync(join(a, rel), "utf8"), `${rel} must be deterministic`).toBe(
        readFileSync(join(b, rel), "utf8"),
      );
    }
  });

  it("bundleBootsAndInvokesFixtureVerbThroughFakeExecutor: full round trip", async () => {
    const dir = freshDir();
    generateBundle(bundleOptions(dir));

    const manifest = readBundleManifest(dir);
    const modules = await loadBundle(dir, manifest);

    const daemon = await createDaemonSession({
      sessionId: "sess-roundtrip",
      manifest,
      modules,
      artifactsDir: join(dir, "artifacts"),
    });

    expect(daemon.health().status).toBe("ok");
    expect(daemon.inventory()).toEqual([
      { surface: "web", module: "greet", verb: "envProbe" },
      { surface: "web", module: "greet", verb: "greet" },
      { surface: "web", module: "greet", verb: "handOver" },
    ]);

    const envelope = await daemon.invoke(
      { surface: "web", module: "greet", verb: "greet" },
      { name: "Ada" },
    );

    const parsed = parseRuntimeEnvelope(envelope);
    expect(parsed.status).toBe("completed");
    expect(parsed.data).toEqual({ greeting: "echo:hello Ada" });
    expect(parsed.diagnostics).toEqual([]);

    await daemon.dispose();
    expect(daemon.health().status).toBe("invalid");
  });

  it("regeneratingIntoSameDirLoadsFreshModulesNotStaleCache: ESM cache-bust", async () => {
    // Node keys the ESM cache by resolved URL, so without a per-generation
    // cache-buster a reload at a stable path silently returns the first
    // generation's modules.
    const srcDir = mkdtempSync(join(tmpdir(), "attest-bundle-src-"));
    tmpDirs.push(srcDir);
    const bundleDir = freshDir();
    const driverSrc = join(srcDir, "marker.ts");

    const writeDriver = (marker: string): void => {
      writeFileSync(
        driverSrc,
        `export const verbs = { async read() { return { marker: ${JSON.stringify(marker)} }; } };\n`,
      );
    };
    const opts = (): GenerateBundleOptions => ({
      bundleDir,
      acceptanceRoot: "acceptance",
      envAllowlist: [],
      networkAllowlist: [],
      drivers: [{ surface: "web", module: "marker", sourceUrl: pathToFileURL(driverSrc) }],
      executors: [],
    });
    const readMarker = async (): Promise<string> => {
      const manifest = readBundleManifest(bundleDir);
      const modules = await loadBundle(bundleDir, manifest);
      const daemon = await createDaemonSession({
        sessionId: "sess-stale",
        manifest,
        modules,
        artifactsDir: join(bundleDir, "artifacts"),
      });
      const envelope = parseRuntimeEnvelope(
        await daemon.invoke({ surface: "web", module: "marker", verb: "read" }),
      );
      await daemon.dispose();
      return (envelope.data as { marker: string }).marker;
    };

    writeDriver("v1");
    generateBundle(opts());
    expect(await readMarker()).toBe("v1");

    writeDriver("v2");
    generateBundle(opts());
    expect(await readMarker()).toBe("v2");
  });
});

describe("bundle boundary guards (finding .2)", () => {
  it("rejectsAModuleWithARuntimeImportOfTheFrameworkPackage: nothing installs @sageox/attest beside a session bundle", () => {
    // A value import survives transpilation, and the session that receives the
    // bundle has no node_modules.
    const bundleDir = freshDir();
    const srcDir = freshDir();
    const factorySrc = join(srcDir, "factory.ts");
    writeFileSync(
      factorySrc,
      'import { defineExecutor } from "@sageox/attest";\nexport const createThing = () => defineExecutor;\n',
    );
    expect(() =>
      generateBundle({
        bundleDir,
        acceptanceRoot: "acceptance",
        envAllowlist: [],
        networkAllowlist: [],
        drivers: [],
        executors: [
          {
            id: "thing",
            exportName: "createThing",
            config: {},
            evidence: {},
            sourceUrl: pathToFileURL(factorySrc),
          },
        ],
      }),
    ).toThrow(/RUNTIME import of "@sageox\/attest"/);
  });

  it("rejectsATsExtensionRuntimeImport: a sibling .ts specifier would not load on stock Node", () => {
    const bundleDir = freshDir();
    const srcDir = freshDir();
    const driverSrc = join(srcDir, "importer.ts");
    writeFileSync(
      driverSrc,
      'import { helper } from "./sibling.ts";\nexport const verbs = { async run() { return { helper }; } };\n',
    );
    expect(() =>
      generateBundle({
        bundleDir,
        acceptanceRoot: "acceptance",
        envAllowlist: [],
        networkAllowlist: [],
        drivers: [{ surface: "web", module: "importer", sourceUrl: pathToFileURL(driverSrc) }],
        executors: [],
      }),
    ).toThrow(/stock Node|\.ts/);
  });

  it("loadBundleRejectsARuntimeEntryThatEscapesTheBundleDir: a forged manifest cannot import host code", async () => {
    const bundleDir = freshDir();
    // The manifest schema accepts any specifier, so loadBundle must enforce
    // containment before it imports the entry.
    generateBundle(bundleOptions(bundleDir));
    const forged = parseProjectBundleManifest({
      ...readBundleManifest(bundleDir),
      runtimeEntry: "../../attest.server.js",
    });
    await expect(loadBundle(bundleDir, forged)).rejects.toThrow(/outside the bundle directory/);
  });
});

// Nothing installs `@sageox/attest` beside a session's bundle, so the bundle
// carries the declaration and the daemon binds the factory (ADR-004 D10).
describe("runtime-provided executor factories (ADR-004 D10)", () => {
  function runtimeProvidedOptions(bundleDir: string): GenerateBundleOptions {
    return {
      ...bundleOptions(bundleDir),
      executors: [
        ...bundleOptions(bundleDir).executors,
        {
          id: "cli",
          exportName: "createCliExecutor",
          // Not a tuned value: `cli` requires a config object and no executor runs.
          config: { defaultTimeoutMs: 30_000 },
          evidence: {},
          runtimeModule: "@sageox/attest",
        },
      ],
    };
  }

  it("runtimeProvidedExecutorIsDeclaredNotVendored: the manifest keeps the package specifier and no module is emitted", () => {
    const dir = freshDir();
    const { manifest } = generateBundle(runtimeProvidedOptions(dir));

    const builtIn = manifest.executors.find((e) => e.id === "cli");
    expect(builtIn?.runtime).toEqual({
      module: "@sageox/attest",
      exportName: "createCliExecutor",
    });
    // Vendoring the framework's factory would put a second runtime in the
    // session, at the generating version rather than the serving one.
    expect(existsSync(join(dir, "modules/executors/cli.js"))).toBe(false);
    const entry = readFileSync(join(dir, "runtime-entry.js"), "utf8");
    // The generator's banner names the package, so match import declarations.
    expect(entry).not.toMatch(/^\s*import\b.*@sageox\/attest/m);
    expect(entry).not.toContain("createCliExecutor");
    expect(existsSync(join(dir, "modules/executors/fake.js"))).toBe(true);
  });

  it("daemonBindsARuntimeProvidedFactoryAtBoot: the built-in is instantiated from the runtime, not the bundle", async () => {
    const dir = freshDir();
    generateBundle(runtimeProvidedOptions(dir));
    const manifest = readBundleManifest(dir);
    const modules = await loadBundle(dir, manifest);
    expect(modules.executorFactories.has("cli")).toBe(false);

    const daemon = await createDaemonSession({
      sessionId: "sess-runtime-provided",
      manifest,
      modules,
      artifactsDir: join(dir, "artifacts"),
    });
    // The daemon instantiates every manifest executor at boot, so a healthy
    // session proves the built-in factory resolved.
    expect(daemon.health().status).toBe("ok");
    await daemon.dispose();
  });

  it("unknownRuntimeExportFailsBootInsteadOfSilentlyMissing: a forged framework export is refused", async () => {
    const dir = freshDir();
    generateBundle(runtimeProvidedOptions(dir));
    // The manifest schema accepts any specifier and export name; an unknown one
    // must fail at boot rather than leave the executor unroutable until dispatch.
    const forged = parseProjectBundleManifest({
      ...readBundleManifest(dir),
      executors: readBundleManifest(dir).executors.map((e) =>
        e.id === "cli"
          ? { ...e, runtime: { module: "@sageox/attest", exportName: "createTotallyMadeUp" } }
          : e,
      ),
    });
    const modules = await loadBundle(dir, forged);
    await expect(
      createDaemonSession({
        sessionId: "sess-forged-export",
        manifest: forged,
        modules,
        artifactsDir: join(dir, "artifacts"),
      }),
    ).rejects.toThrow(/neither the loaded bundle modules nor the session runtime/);
  });
});
