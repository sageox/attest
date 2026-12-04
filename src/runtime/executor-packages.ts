// Host-side only: reads the project's installed packages. The daemon binds
// executor packages through `executor-package-binding.ts`, never this module.
//
// An executor package is an npm package whose factory the session imports by
// name (ADR-004 decision 10, amended 2026-12-03). It is declared by
// registration, resolved from the PROJECT's node_modules, shipped to the
// backend as literal content (ADR-004 decision 3: never a host path), staged
// into the session runtime, and bound only at the version recorded here.

import { createHash } from "node:crypto";
import { type Dirent, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { AttestError, offense } from "../app/errors.js";
import {
  type ExecutorPackageProvenance,
  type ProjectBundleManifest,
  npmPackageNameSchema,
} from "../contracts/project-bundle-manifest.js";
import { FRAMEWORK_PACKAGE } from "./framework-package.js";
import {
  type ClosureEdge,
  type PackageManifest,
  STRIPPED_SUFFIXES,
  closureLayout,
  readPackageManifest,
  resolveInstalledPackage,
  walkPackageClosure,
} from "./package-closure.js";
import type { SessionFileContent } from "./session-files.js";

/** One file of a staged executor package, relative to the package's own directory. */
export interface ExecutorPackageFile {
  /** POSIX, relative, no `.`/`..` segments: `dist/index.js`, `node_modules/zod/package.json`. */
  readonly path: string;
  readonly content: SessionFileContent;
  /** Carried because literal content has no file mode, and a helper binary needs its execute bit. */
  readonly executable?: true;
}

/**
 * A declared executor package as the backend receives it: the package and its
 * `dependencies` closure as literal content, self-contained under the
 * package's own directory (dependencies sit in its `node_modules/`, npm's
 * nested layout). The adapter stages it at `node_modules/<name>/` of the
 * session runtime, beside an `@sageox/attest` that is the runtime itself.
 */
export interface ExecutorPackage {
  readonly name: string;
  readonly version: string;
  readonly files: readonly ExecutorPackageFile[];
}

function packageOffense(message: string, subject: string): AttestError {
  return AttestError.of(offense("attest.executor-package.unavailable", message, subject));
}

/**
 * Whether a registration's `runtime.module` names an executor package: a bare
 * specifier that is neither project-relative nor the framework.
 */
export function isExecutorPackageSpecifier(specifier: string): boolean {
  return (
    !specifier.startsWith("./") &&
    !specifier.startsWith("../") &&
    specifier !== FRAMEWORK_PACKAGE &&
    !specifier.startsWith(`${FRAMEWORK_PACKAGE}/`) &&
    npmPackageNameSchema.safeParse(specifier).success
  );
}

function installHint(name: string): string {
  return `install it in the project: \`npm install --save-dev ${name}\` (or \`pnpm add -D ${name}\`)`;
}

/**
 * Resolves a package from the directory holding `attest.server.ts`, the way
 * the project's own `import` of it resolves. Not from the framework's install:
 * in a pnpm workspace or a linked checkout the framework's node_modules never
 * sees the project's other packages.
 */
export function resolveExecutorPackage(
  executorId: string,
  name: string,
  appDir: URL,
): ExecutorPackageProvenance & { dir: string } {
  const from = realpathSync(fileURLToPath(appDir));
  const dir = resolveInstalledPackage(from, name);
  if (dir === undefined) {
    throw packageOffense(
      `executor "${executorId}" declares runtime module "${name}", an executor package that is not installed where the project resolves it (looked in node_modules from ${from} up). ${installHint(name)}`,
      executorId,
    );
  }
  let manifest: PackageManifest;
  try {
    manifest = readPackageManifest(dir);
  } catch (err) {
    throw packageOffense(
      `executor "${executorId}": the installed ${name} at ${dir} has an unreadable package.json (${(err as Error).message}); reinstall it`,
      executorId,
    );
  }
  if (manifest.name !== name || typeof manifest.version !== "string" || manifest.version === "") {
    throw packageOffense(
      `executor "${executorId}": the package installed at ${dir} does not identify itself as ${name} with a version (package.json name ${JSON.stringify(manifest.name)}, version ${JSON.stringify(manifest.version)}); reinstall it`,
      executorId,
    );
  }
  return { name, version: manifest.version, dir };
}

/**
 * Followed: `dependencies` and required peers. Not followed:
 *  - `optionalDependencies`: usually host-platform native addons that cannot
 *    load in a Linux guest; a package must work without them.
 *  - the framework: the session runtime IS `@sageox/attest`, so a package's
 *    peer on it resolves to the daemon's own modules, never a second copy.
 *  - `@types/*`: nothing at runtime.
 */
function executorPackageEdges(manifest: PackageManifest): ClosureEdge[] {
  const skipped = (name: string): boolean =>
    name === FRAMEWORK_PACKAGE || name.startsWith("@types/");
  const edges = new Map<string, boolean>();
  for (const name of Object.keys(manifest.dependencies ?? {})) edges.set(name, true);
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (manifest.peerDependenciesMeta?.[name]?.optional === true) continue;
    edges.set(name, true);
  }
  return [...edges.keys()]
    .filter((name) => !skipped(name))
    .map((name) => ({ name, required: true }));
}

/**
 * Every file of one installed instance, minus its own `node_modules` (the
 * layout decides where its dependencies go) and the stripped suffixes.
 * Symlinks are followed, as a copy with `dereference` would.
 */
function readInstanceFiles(dir: string): { rel: string; bytes: Uint8Array; executable: boolean }[] {
  const out: { rel: string; bytes: Uint8Array; executable: boolean }[] = [];
  const seenDirs = new Set<string>();
  const walk = (abs: string, rel: string): void => {
    const real = realpathSync(abs);
    // A symlink cycle inside a package would otherwise never end.
    if (seenDirs.has(real)) return;
    seenDirs.add(real);
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (rel === "" && entry.name === "node_modules") continue;
      const childAbs = join(abs, entry.name);
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const stat = statSync(childAbs);
      if (stat.isDirectory()) {
        walk(childAbs, childRel);
      } else if (stat.isFile()) {
        if (STRIPPED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
        out.push({
          rel: childRel,
          bytes: readFileSync(childAbs),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
  };
  walk(dir, "");
  return out;
}

/**
 * The package and its closure as content for {@link ExecutorPackage}. Fails on
 * the host, naming the dependency, when an edge is not installed.
 */
function collectPackage(
  executorId: string,
  resolved: ExecutorPackageProvenance & { dir: string },
): ExecutorPackage {
  const closure = walkPackageClosure(
    [{ name: resolved.name, dir: resolved.dir }],
    executorPackageEdges,
    (edge, dependent) =>
      packageOffense(
        `executor "${executorId}": dependency "${edge.name}" of ${dependent.name} (in the closure of executor package ${resolved.name}) is not installed, so the session could not import it. Reinstall the project's dependencies and retry.`,
        executorId,
      ),
  );
  const files: ExecutorPackageFile[] = [];
  for (const placed of closureLayout(closure)) {
    // The package itself is the root of its own tree; everything else lands
    // in that tree's node_modules, so its dependencies never contend with the
    // runtime's own for a root slot.
    const base =
      placed.instance.dir === resolved.dir && placed.dest === resolved.name
        ? ""
        : `node_modules/${placed.dest}`;
    for (const file of readInstanceFiles(placed.instance.dir)) {
      files.push({
        path: base === "" ? file.rel : `${base}/${file.rel}`,
        content: { kind: "bytes", bytes: file.bytes },
        ...(file.executable ? { executable: true as const } : {}),
      });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name: resolved.name, version: resolved.version, files };
}

/**
 * The executor packages a generated bundle declares, as content, resolved
 * from the project again and checked against the bundle's provenance: a
 * reinstall between generation and this read must not ship a version the
 * manifest does not name.
 */
export function collectExecutorPackages(
  manifest: ProjectBundleManifest,
  appDir: URL,
): ExecutorPackage[] {
  const out: ExecutorPackage[] = [];
  const seen = new Set<string>();
  for (const entry of manifest.executors) {
    if (entry.package === undefined || seen.has(entry.package.name)) continue;
    seen.add(entry.package.name);
    const resolved = resolveExecutorPackage(entry.id, entry.package.name, appDir);
    if (resolved.version !== entry.package.version) {
      throw packageOffense(
        `executor "${entry.id}": the bundle declares ${entry.package.name}@${entry.package.version}, but ${resolved.version} is installed now; the install changed during the run. Retry.`,
        entry.id,
      );
    }
    out.push(collectPackage(entry.id, resolved));
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Refuses a path a stager would turn into a write outside the package's own
 * directory. The content crossed a boundary, so the adapter checks it rather
 * than trusting the producer.
 */
export function assertExecutorPackageFilePath(path: string): void {
  const segments = path.split("/");
  const bad =
    path.length === 0 ||
    posix.isAbsolute(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some((s) => s === "" || s === "." || s === "..");
  if (bad) {
    throw packageOffense(
      `executor package file path ${JSON.stringify(path)} is not a normalized relative path inside the package`,
      path,
    );
  }
}

const digestCache = new WeakMap<readonly ExecutorPackage[], string>();

/**
 * Content identity of a set of executor packages. A shared session runtime is
 * keyed by it, so two projects (or two versions of one package) never share a
 * runtime stocked for the other. Memoized per array: every session of a run is
 * handed the same one.
 */
export function executorPackagesDigest(packages: readonly ExecutorPackage[]): string {
  const cached = digestCache.get(packages);
  if (cached !== undefined) return cached;
  const hash = createHash("sha256");
  // Length-prefixed: names, paths and bytes are arbitrary, so no separator
  // keeps the encoding injective.
  const part = (value: string | Uint8Array): void => {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    hash.update(`${bytes.length}:`);
    hash.update(bytes);
  };
  const sorted = [...packages].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const pkg of sorted) {
    part(pkg.name);
    part(pkg.version);
    const files = [...pkg.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of files) {
      part(file.path);
      part(file.executable === true ? "x" : "-");
      part(file.content.kind === "text" ? file.content.text : file.content.bytes);
    }
  }
  const digest = hash.digest("hex").slice(0, 16);
  digestCache.set(packages, digest);
  return digest;
}
