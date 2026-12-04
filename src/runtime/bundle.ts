// Host-side only: this module loads the TypeScript transpiler and must never be
// imported by the daemon.
//
// Driver and executor sources are transpiled to ESM `.js` because stock Node
// refuses to import `.ts` (ERR_UNKNOWN_FILE_EXTENSION); Vitest masks this.
// Type-only framework imports are elided, so bundled modules load with no
// resolution setup.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { JsonObject } from "../contracts/json.js";
import {
  type ExecutorPackageProvenance,
  type ProjectBundleManifest,
  parseProjectBundleManifest,
  readBundleContainedFile,
  readBundleManifestFile,
} from "../contracts/project-bundle-manifest.js";
import { fixtureMetadataListSchema } from "../contracts/session-fixture.js";
import type { EvidencePolicy } from "../executor/types.js";
import type { BundleModules } from "./bundle-modules.js";
import { FRAMEWORK_PACKAGE } from "./framework-package.js";
import { type FixtureSnapshot, fixtureMetadata } from "./project-fixtures.js";

export interface DriverBundleSource {
  surface: string;
  module: string;
  sourceUrl: URL;
}

// Exactly one provenance: `sourceUrl` is a project factory transpiled into the
// bundle; `runtimeModule` is a factory the session runtime already provides
// (ADR-004 decision 10), so the bundle carries only its declaration;
// `package` is an executor package the backend stages into the session
// runtime, declared by name and the version the project has installed.
interface ExecutorBundleIdentity {
  id: string;
  exportName: string;
  /** Merged defaults and validated overrides. */
  config: JsonObject;
  evidence: EvidencePolicy;
}

export type ExecutorBundleSource = ExecutorBundleIdentity &
  (
    | {
        sourceUrl: URL;
        runtimeModule?: never;
        package?: never;
      }
    | {
        runtimeModule: string;
        sourceUrl?: never;
        package?: never;
      }
    | {
        package: ExecutorPackageProvenance;
        sourceUrl?: never;
        runtimeModule?: never;
      }
  );

export interface GenerateBundleOptions {
  fixtures?: readonly FixtureSnapshot[];
  bundleDir: string;
  acceptanceRoot: string;
  /** Secret names only; the backend resolves the values. */
  envAllowlist: string[];
  networkAllowlist: string[];
  /** Record the explicit allow-all grant (`session.allowAllHosts`) —
   *  presence encoding, mutually exclusive with allowlist entries upstream. */
  allowAllHosts?: true;
  drivers: DriverBundleSource[];
  executors: ExecutorBundleSource[];
}

export interface GeneratedBundle {
  bundleDir: string;
  manifest: ProjectBundleManifest;
  manifestPath: string;
}

const require = createRequire(import.meta.url);

// Anything else is treated as already-loadable ESM and copied verbatim.
const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

const TS_IMPORT_EXTENSION = /\.(ts|tsx|mts|cts)$/;

// A regex scan, not a parser: enough to guard transpiler output. It ignores
// non-literal dynamic imports.
function staticImportSpecifiers(code: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g, // import … from 'x' / export … from 'x'
    /\bimport\s*['"]([^'"]+)['"]/g, // bare import 'x'
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // import('x')
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      if (m[1] !== undefined) specs.push(m[1]);
    }
  }
  return specs;
}

// Type-only framework imports are elided by transpileModule, but a runtime
// import of the framework, an absolute or `file:` path, or a `.ts` specifier
// survives transpilation and fails to load in the session.
function assertBundleSafeImports(code: string, sourceLabel: string): void {
  for (const spec of staticImportSpecifiers(code)) {
    if (TS_IMPORT_EXTENSION.test(spec)) {
      throw new Error(
        `bundle module ${sourceLabel} has a runtime import of "${spec}"; TypeScript-source specifiers do not load on stock Node — import compiled sibling code by its .js specifier (or make the import type-only)`,
      );
    }
    if (isAbsolute(spec) || spec.startsWith("file:")) {
      throw new Error(
        `bundle module ${sourceLabel} has an absolute/file: runtime import of "${spec}"; a portable bundle must not bind to the authoring machine's filesystem`,
      );
    }
    if (spec === FRAMEWORK_PACKAGE || spec.startsWith(`${FRAMEWORK_PACKAGE}/`)) {
      throw new Error(
        `bundle module ${sourceLabel} has a RUNTIME import of "${spec}"; the framework is not installed beside a session's bundle, so this would fail at daemon boot with a module-not-found. Make the import \`import type\` (types are elided), and keep host-side registration — \`defineExecutor(...)\` — in a separate module from the runtime factory the bundle carries`,
      );
    }
  }
}

function transpileToEsm(sourcePath: string): string {
  const source = readFileSync(sourcePath, "utf8");
  const isTs = TS_EXTENSIONS.some((ext) => sourcePath.endsWith(ext));
  if (!isTs) return source;
  // Lazy require: the TypeScript compiler loads only when bundling.
  const ts = require("typescript") as typeof import("typescript");
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      // verbatimModuleSyntax stays off so `import type` is fully elided and
      // type-only framework imports vanish from the emitted module.
      isolatedModules: true,
    },
    fileName: sourcePath,
    reportDiagnostics: false,
  });
  return result.outputText;
}

function driverTargetRel(source: DriverBundleSource): string {
  return `modules/drivers/${source.surface}/${source.module}.js`;
}

function executorTargetRel(source: ExecutorBundleSource): string {
  return `modules/executors/${source.id}.js`;
}

function isRuntimeProvided(
  source: ExecutorBundleSource,
): source is ExecutorBundleIdentity & { runtimeModule: string } {
  return source.runtimeModule !== undefined;
}

function isExecutorPackage(
  source: ExecutorBundleSource,
): source is ExecutorBundleIdentity & { package: ExecutorPackageProvenance } {
  return source.package !== undefined;
}

// A separate predicate because negating `isRuntimeProvided` does not narrow a
// `filter`'s element type.
function isProjectSupplied(
  source: ExecutorBundleSource,
): source is ExecutorBundleIdentity & { sourceUrl: URL } {
  return source.sourceUrl !== undefined;
}

function executorManifestModule(source: ExecutorBundleSource): string {
  if (isRuntimeProvided(source)) return source.runtimeModule;
  if (isExecutorPackage(source)) return source.package.name;
  return specifier(executorTargetRel(source));
}

function specifier(rel: string): string {
  return `./${rel}`;
}

// Node keys its ESM cache by resolved URL, so a bundle regenerated into the
// same dir would keep serving the first generation's modules. This digest goes
// into a `?h=` query; equal inputs keep the same digest, so bundles stay
// byte-deterministic.
function contentDigest(parts: readonly string[]): string {
  const hash = createHash("sha256");
  // Length-prefixed rather than separator-joined: module text is arbitrary, so
  // no separator keeps the encoding injective.
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    hash.update(`${bytes.length}:`);
    hash.update(bytes);
  }
  return hash.digest("hex").slice(0, 16);
}

// Index-based import aliases avoid collisions between executors that share an
// export name. Runtime-provided factories are absent: a bare `@sageox/attest`
// does not resolve from a bundle dir, and the daemon already holds them.
function renderRuntimeEntry(
  drivers: DriverBundleSource[],
  executors: ExecutorBundleSource[],
  contentHash: string,
): string {
  const lines: string[] = [
    "// GENERATED by @sageox/attest bundle generator. Do not edit.",
    "// Imports every driver module and every PROJECT-supplied executor module by",
    "// its manifest specifier (plus a content-hash cache-busting query) and",
    "// exports the BundleModules the session daemon boots from.",
    "// Executors whose factory the session runtime supplies are absent here; the",
    "// daemon binds those from the runtime it is running inside.",
    "",
  ];
  const bust = (rel: string): string => `${specifier(rel)}?h=${contentHash}`;
  executors.forEach((e, i) => {
    lines.push(`import { ${e.exportName} as __exec_${i} } from "${bust(executorTargetRel(e))}";`);
  });
  drivers.forEach((d, i) => {
    lines.push(`import * as __drv_${i} from "${bust(driverTargetRel(d))}";`);
  });
  lines.push("");
  lines.push("export const executorFactories = new Map([");
  executors.forEach((e, i) => {
    lines.push(`  [${JSON.stringify(e.id)}, __exec_${i}],`);
  });
  lines.push("]);");
  lines.push("");
  lines.push("export const driverModules = [");
  drivers.forEach((d, i) => {
    lines.push(
      `  { surface: ${JSON.stringify(d.surface)}, module: ${JSON.stringify(d.module)}, exports: __drv_${i} },`,
    );
  });
  lines.push("];");
  lines.push("");
  lines.push("export const bundleModules = { executorFactories, driverModules };");
  lines.push("");
  return lines.join("\n");
}

/**
 * Transpile the driver and executor sources into the bundle dir, emit the
 * runtime entry, and write a validated manifest. Equal inputs produce
 * byte-identical bundles.
 */
export function generateBundle(options: GenerateBundleOptions): GeneratedBundle {
  const fixtures = options.fixtures ?? [];
  fixtureMetadataListSchema.parse(fixtureMetadata(fixtures));
  const drivers = [...options.drivers].sort((a, b) =>
    a.surface !== b.surface
      ? a.surface < b.surface
        ? -1
        : 1
      : a.module < b.module
        ? -1
        : a.module > b.module
          ? 1
          : 0,
  );
  const executors = [...options.executors].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Runtime-provided and package factories stay in the manifest, which is how
  // the daemon learns which factories the session needs; neither is bundled.
  const bundledExecutors = executors.filter(isProjectSupplied);

  mkdirSync(options.bundleDir, { recursive: true });

  const emit = (rel: string, contents: string | Uint8Array): void => {
    const target = join(options.bundleDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };

  // Marks the bundle dir as ESM so `.js` files load as modules anywhere.
  emit("package.json", `${JSON.stringify({ type: "module" }, null, 2)}\n`);

  // The rel path is part of the digest so a rename is itself a content change.
  const digestParts: string[] = [];
  for (const driver of drivers) {
    const rel = driverTargetRel(driver);
    const code = transpileToEsm(fileURLToPath(driver.sourceUrl));
    assertBundleSafeImports(code, `${driver.surface}/${driver.module}`);
    emit(rel, code);
    digestParts.push("module", rel, code);
  }
  for (const executor of bundledExecutors) {
    const rel = executorTargetRel(executor);
    const code = transpileToEsm(fileURLToPath(executor.sourceUrl));
    assertBundleSafeImports(code, `executor "${executor.id}"`);
    emit(rel, code);
    digestParts.push("module", rel, code);
  }

  // Flipping an executor to or from runtime-provided changes the entry's imports
  // without changing module bytes, so the binding must move the digest too. A
  // package's version is part of its binding: the daemon refuses any other.
  for (const executor of executors) {
    if (isRuntimeProvided(executor)) {
      digestParts.push("runtime", executor.id, executor.runtimeModule, executor.exportName);
    } else if (isExecutorPackage(executor)) {
      digestParts.push(
        "package",
        executor.id,
        executor.package.name,
        executor.package.version,
        executor.exportName,
      );
    }
  }
  for (const fixture of fixtures) {
    if (
      fixture.bytes.length !== fixture.size ||
      createHash("sha256").update(fixture.bytes).digest("hex") !== fixture.sha256
    ) {
      throw new Error(`fixture ${fixture.location}: snapshot integrity mismatch`);
    }
    emit(`fixtures/${fixture.sha256}.bin`, fixture.bytes);
  }
  const runtimeEntryRel = "runtime-entry.js";
  const contentHash = contentDigest(digestParts);
  emit(runtimeEntryRel, renderRuntimeEntry(drivers, bundledExecutors, contentHash));

  // Parse before writing so a malformed generation fails here, not at daemon boot.
  const manifest = parseProjectBundleManifest({
    version: 1,
    ...(fixtures.length > 0 ? { fixtures: fixtureMetadata(fixtures) } : {}),
    runtimeEntry: specifier(runtimeEntryRel),
    drivers: drivers.map((d) => ({
      surface: d.surface,
      module: d.module,
      specifier: specifier(driverTargetRel(d)),
    })),
    executors: executors.map((e) => ({
      id: e.id,
      runtime: { module: executorManifestModule(e), exportName: e.exportName },
      config: e.config,
      evidence: e.evidence,
      ...(isExecutorPackage(e) ? { package: { ...e.package } } : {}),
    })),
    acceptanceRoot: options.acceptanceRoot,
    envAllowlist: options.envAllowlist,
    networkAllowlist: options.networkAllowlist,
    ...(options.allowAllHosts === true ? { allowAllHosts: true } : {}),
  });

  const manifestPath = join(options.bundleDir, "manifest.json");
  emit("manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);

  return { bundleDir: options.bundleDir, manifest, manifestPath };
}

export function readBundleManifest(bundleDir: string): ProjectBundleManifest {
  return readBundleManifestFile(bundleDir);
}

/** Load a generated bundle's runtime modules by importing its runtime entry. */
export async function loadBundle(
  bundleDir: string,
  manifest: ProjectBundleManifest,
): Promise<BundleModules> {
  // The manifest schema accepts any specifier, so containment within the bundle
  // dir is enforced here before the `import()`.
  const { realPath: entryPath, bytes: entryBytes } = readBundleContainedFile(
    bundleDir,
    manifest.runtimeEntry,
    "runtimeEntry",
  );
  const entryUrl = pathToFileURL(entryPath).href;
  // The entry embeds the content digest in its child imports, so any module
  // change alters the entry bytes; hashing them busts Node's URL-keyed ESM cache
  // for the entry itself.
  const entryHash = createHash("sha256").update(entryBytes).digest("hex").slice(0, 16);
  const mod = (await import(`${entryUrl}?h=${entryHash}`)) as { bundleModules?: BundleModules };
  if (!mod.bundleModules) {
    throw new Error(
      `bundle runtime entry ${manifest.runtimeEntry} does not export \`bundleModules\`; the bundle was not produced by generateBundle`,
    );
  }
  return mod.bundleModules;
}
