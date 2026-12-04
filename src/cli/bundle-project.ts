import { existsSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { offense } from "../app/index.js";
import type { FixtureSnapshot } from "../index.js";
import type { FinalizedRegistry, GeneratedBundle } from "../index.js";
import { AttestError, generateBundle } from "../index.js";
import { snapshotProjectFixtures } from "../runtime/index.js";
import { isFrameworkRuntimeModule } from "../runtime/index.js";

function bundleOffense(message: string, subject: string): AttestError {
  return AttestError.of(offense("attest.cli.bundle", message, subject));
}

export interface BundleProjectOptions {
  /** Pass the snapshot checked by freshness so bundling never reopens those sources. */
  fixtures?: readonly FixtureSnapshot[];
  registry: FinalizedRegistry;
  /** Directory of `attest.server.ts` — the base every runtime specifier resolves against. */
  appDir: URL;
  bundleDir: string;
  /** Manifest env allowlist — approved secret NAMES (never values). */
  envAllowlist: readonly string[];
  networkAllowlist: readonly string[];
  allowAllHosts?: true;
}

export function bundleProject(options: BundleProjectOptions): GeneratedBundle {
  const { registry, appDir } = options;
  return generateBundle({
    bundleDir: options.bundleDir,
    fixtures: options.fixtures ?? snapshotProjectFixtures(registry.config.session?.fixtures ?? []),
    acceptanceRoot: relativeAcceptanceRoot(registry, appDir),
    envAllowlist: [...options.envAllowlist],
    networkAllowlist: [...options.networkAllowlist],
    ...(options.allowAllHosts === true ? { allowAllHosts: true as const } : {}),
    drivers: registry.drivers.map((driver) => ({
      surface: driver.surface,
      module: driver.moduleId,
      sourceUrl: driver.sourceUrl,
    })),
    executors: registry.executors.map((executor) => ({
      id: executor.id,
      exportName: executor.manifestEntry.runtime.exportName,
      config: executor.config,
      evidence: executor.evidence,
      ...executorProvenance(executor.id, executor.manifestEntry.runtime.module, appDir),
    })),
  });
}

/**
 * Project-relative with POSIX separators on every host: the string is
 * committed into the run report (`RunReport.engine.corpusRoot`) and the bundle
 * manifest, and a Linux session resolves it.
 */
export function relativeAcceptanceRoot(registry: FinalizedRegistry, appDir: URL): string {
  const root = fileURLToPath(registry.config.project.acceptanceRoot);
  const base = fileURLToPath(appDir);
  const native = relative(base, root);
  const rel = sep === "/" ? native : native.split(sep).join("/");
  // A root outside the app directory has no project-relative spelling.
  // Checked by segment, not `startsWith("..")`: a contained directory named
  // `..staging` is inside the app directory.
  const escapes = rel.split(/[/\\]/)[0] === "..";
  if (escapes || isAbsolute(rel)) {
    throw bundleOffense(
      `project.acceptanceRoot (${root}) lies outside the app directory (${base}); the bundle manifest records it as a project-relative path, so it must be inside the directory holding attest.server.ts`,
      root,
    );
  }
  // A root that is the app directory relatives to "", and "." is its
  // project-relative spelling.
  return rel.replace(/^[/\\]+/, "").replace(/[/\\]+$/, "") || ".";
}

/**
 * A project-relative specifier names a factory the project supplies, so its
 * source is bundled. The framework package names a built-in the session
 * runtime already holds (ADR-004 D10). Any other bare specifier is refused:
 * nothing installs a third-party package beside a session's bundle.
 */
function executorProvenance(
  id: string,
  specifier: string,
  appDir: URL,
): { sourceUrl: URL } | { runtimeModule: string } {
  if (isFrameworkRuntimeModule(specifier)) return { runtimeModule: specifier };
  return { sourceUrl: executorSourceUrl(id, specifier, appDir) };
}

function executorSourceUrl(id: string, specifier: string, appDir: URL): URL {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    throw bundleOffense(
      `executor "${id}" declares its runtime module as "${specifier}", a package specifier with no project source to bundle and no session runtime to resolve it from. Declare a project-relative factory module (\`runtime: { module: "./executors/<name>.js", … }\`) whose imports are type-only.`,
      id,
    );
  }
  const jsUrl = new URL(specifier, appDir);
  if (existsSync(fileURLToPath(jsUrl))) return jsUrl;
  for (const ext of [".ts", ".mts", ".tsx"]) {
    const candidate = new URL(specifier.replace(/\.js$/, ext), appDir);
    if (existsSync(fileURLToPath(candidate))) return candidate;
  }
  throw bundleOffense(
    `executor "${id}" declares runtime module "${specifier}", but no such file exists under ${fileURLToPath(appDir)} (looked for the .js and its TypeScript source)`,
    id,
  );
}
