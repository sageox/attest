// In the daemon's graph: node built-ins only, so it loads in every session.
//
// The daemon imports an executor package only when the manifest declares it
// (its `package` provenance), the specifier resolves inside the package the
// backend staged, and that package's version is the one the manifest names
// (ADR-004 decision 10, amended 2026-12-03). Any other bare specifier stays
// refused: a manifest is a declared trust boundary, and a session must not
// import whatever happens to be resolvable.

import { readFileSync, realpathSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AttestError, offense } from "../app/errors.js";
import type { ExecutorManifestEntry } from "../contracts/project-bundle-manifest.js";
import type { AnyExecutorFactory } from "./bundle-modules.js";

/** Where a session's executor packages were staged, and how its modules resolve. */
export interface ExecutorPackageSource {
  /** The `node_modules` directory declared packages sit in, as a directory URL. */
  readonly modulesDir: URL;
  /** Node's own resolution of a bare specifier, from inside the session runtime. */
  resolve(specifier: string): string;
}

/**
 * The session runtime's own: this module sits at `<runtime>/runtime/`, so
 * `../node_modules/` is the tree the adapter stages packages into, and a bare
 * specifier resolved from here walks into it first.
 */
export const sessionRuntimePackages: ExecutorPackageSource = {
  modulesDir: new URL("../node_modules/", import.meta.url),
  resolve: (specifier) => import.meta.resolve(specifier),
};

function refuse(code: string, entry: ExecutorManifestEntry, message: string): never {
  throw AttestError.of(offense(code, message, entry.id));
}

function containedIn(resolved: string, packageDir: URL): boolean {
  try {
    const file = realpathSync(fileURLToPath(resolved));
    return file.startsWith(`${realpathSync(fileURLToPath(packageDir))}${sep}`);
  } catch {
    // Not a file URL, or nothing there: not the staged package either way.
    return false;
  }
}

/**
 * Imports a declared executor package's factory, or throws naming the package
 * and what did not match. The daemon turns a throw into a boot failure.
 */
export async function bindExecutorPackage(
  entry: ExecutorManifestEntry & { package: NonNullable<ExecutorManifestEntry["package"]> },
  source: ExecutorPackageSource,
): Promise<AnyExecutorFactory> {
  const { name, version } = entry.package;
  const declared = `executor "${entry.id}" declares package ${name}@${version}`;
  // The manifest parse already ties the two together; re-checked here because
  // this is the line that turns a specifier into an import.
  if (entry.runtime.module !== name) {
    refuse(
      "attest.runtime.executor-package-unavailable",
      entry,
      `${declared} but runtime module "${entry.runtime.module}"; refusing to import a module the provenance does not name`,
    );
  }
  const packageDir = new URL(`${name}/`, source.modulesDir);
  let staged: { name?: unknown; version?: unknown };
  try {
    staged = JSON.parse(readFileSync(new URL("package.json", packageDir), "utf8"));
  } catch {
    refuse(
      "attest.runtime.executor-package-unavailable",
      entry,
      `${declared}, but the session runtime holds no ${name} (no package.json under ${packageDir.pathname}); the backend did not stage the project's executor packages`,
    );
  }
  if (staged.name !== name || staged.version !== version) {
    refuse(
      "attest.runtime.executor-package-version-mismatch",
      entry,
      `${declared}, but the session runtime holds ${String(staged.name)}@${String(staged.version)}; the runtime was staged from a different install. Re-run so the backend stages the version the project has installed`,
    );
  }
  let url: string;
  try {
    url = source.resolve(name);
  } catch (err) {
    refuse(
      "attest.runtime.executor-package-unavailable",
      entry,
      `${declared}, but "${name}" does not resolve inside the session (${(err as Error).message})`,
    );
  }
  // Resolution walks node_modules upward, so a package missing from the
  // staged tree could still resolve to one installed somewhere above it. Only
  // the staged copy is the one the version check just read. Compared as real
  // paths: Node resolves to one (macOS `/var` is `/private/var`), and a
  // symlink inside the package must not lead out of it.
  if (!containedIn(url, packageDir)) {
    refuse(
      "attest.runtime.executor-package-unavailable",
      entry,
      `${declared}, but "${name}" resolves to ${url}, outside the staged package at ${packageDir.href}; refusing to import it`,
    );
  }
  const mod = (await import(url)) as Record<string, unknown>;
  const factory = mod[entry.runtime.exportName];
  if (typeof factory !== "function") {
    refuse(
      "attest.runtime.executor-package-export-missing",
      entry,
      `${declared}, whose entry exports no function "${entry.runtime.exportName}"; the registration's runtime.exportName must name the package's factory export`,
    );
  }
  return factory as AnyExecutorFactory;
}
