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
import { join, matchesGlob, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AttestError, offense } from "../app/errors.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import {
  type ExecutorPackageProvenance,
  type ProjectBundleManifest,
  npmPackageNameSchema,
} from "../contracts/project-bundle-manifest.js";
import { FRAMEWORK_PACKAGE } from "./framework-package.js";
import {
  type ClosureEdge,
  type PackageInstance,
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
 *    load in a Linux guest; a package must work without them. A name listed
 *    there is optional even when `dependencies` or `peerDependencies` names it
 *    too: npm lets the optional entry win.
 *  - the framework: the session runtime IS `@sageox/attest`, so a package's
 *    peer on it resolves to the daemon's own modules, never a second copy.
 *  - `@types/*`: nothing at runtime.
 */
function executorPackageEdges(manifest: PackageManifest): ClosureEdge[] {
  const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
  const skipped = (name: string): boolean =>
    name === FRAMEWORK_PACKAGE || name.startsWith("@types/") || optional.has(name);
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
 * Never collected, at any depth: version control and the files that hold a
 * developer's credentials. A linked or workspace package is a working tree, not
 * a published tarball, and every session of the run would receive these bytes.
 */
const NEVER_COLLECTED = new Set([
  ".git",
  ".hg",
  ".svn",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".netrc",
  ".pypirc",
  ".aws",
  ".ssh",
]);

function neverCollected(name: string): boolean {
  return NEVER_COLLECTED.has(name) || name === ".env" || name.startsWith(".env.");
}

// `./dist/` and `/dist` name the same entry as `dist`.
function packagePathOf(entry: string): string {
  return entry.replace(/^\.?\/+/, "").replace(/\/+$/, "");
}

/** Whether `rel`, or a directory above it, is `pattern` or matches it as a glob. */
function covers(pattern: string, rel: string): boolean {
  if (pattern === "") return true;
  let path = rel;
  for (;;) {
    if (path === pattern || matchesGlob(path, pattern)) return true;
    const slash = path.lastIndexOf("/");
    if (slash === -1) return false;
    path = path.slice(0, slash);
  }
}

/** Every string leaf of an `exports` value: conditions, arrays and subpaths alike. */
function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (typeof value === "object" && value !== null)
    return Object.values(value).flatMap(exportTargets);
  return [];
}

/**
 * Every path a glob matches begins with this. Cut at the first character that
 * could be glob syntax, extglob and escapes included: a head that is too short
 * only walks a directory for nothing, one too long would hide a match.
 */
function globHead(pattern: string): string {
  const magic = pattern.search(/[*?[\]{}()!+@\\]/);
  return magic === -1 ? pattern : pattern.slice(0, magic);
}

/**
 * Whether some path below the directory `dir` could match `pattern`, from the
 * paths alone. A literal names one entry and everything under it; a glob or
 * an export subpath pattern, anything starting with its head.
 */
function mayMatchBelow(pattern: string, dir: string): boolean {
  const glob = globHead(pattern);
  const head = glob === pattern && pattern !== "" ? `${pattern}/` : glob;
  const below = `${dir}/`;
  return below.startsWith(head) || head.startsWith(below);
}

/** Which of a package's paths npm would publish, when it lists `files`. */
interface Selection {
  /** Whether the file at `rel` is published. */
  publishes(rel: string): boolean;
  /**
   * Whether a published file could sit below the directory `rel`. Decided
   * from the path, before anything is resolved: the walk never follows an
   * entry that is neither published nor this.
   */
  reaches(rel: string): boolean;
}

/**
 * What npm would publish, when the package lists `files`. The entries are read
 * in order: each names a file, a directory and everything under it, or a glob;
 * a `!` entry removes what earlier ones added; the last entry matching a path
 * decides it. `package.json`, `README*`, `LICENSE*`/`LICENCE*` and the `main`
 * target ship whatever `files` says, as npm forces them. The `exports` targets
 * ship too, so the package can import itself, unless an entry decides the path:
 * a `!` entry outranks them, since npm would not publish an excluded file.
 * Undefined without `files`: every file is a candidate, as npm packs
 * everything it does not ignore.
 */
function selectionOf(manifest: PackageManifest): Selection | undefined {
  if (!Array.isArray(manifest.files)) return undefined;
  const entries = manifest.files
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) =>
      entry.startsWith("!")
        ? { pattern: packagePathOf(entry.slice(1)), adds: false }
        : { pattern: packagePathOf(entry), adds: true },
    );
  const main = typeof manifest.main === "string" ? packagePathOf(manifest.main) : undefined;
  // An export target is a literal path, or a subpath pattern whose one `*`
  // stands for any string, `/` included (Node's resolution, not a glob).
  const exported = exportTargets(manifest.exports)
    .filter((target) => target.startsWith("./"))
    .map(packagePathOf);
  const isExported = (rel: string): boolean =>
    exported.some((target) => {
      const star = target.indexOf("*");
      if (star === -1) return covers(target, rel);
      const before = target.slice(0, star);
      const after = target.slice(star + 1);
      return (
        rel.length >= before.length + after.length && rel.startsWith(before) && rel.endsWith(after)
      );
    });
  // The index just past the last `!` entry matching `rel` or a directory
  // above it: that entry decides everything below `rel`, so only an entry
  // after it can add a path back.
  const decidedFrom = (rel: string): number => {
    let from = 0;
    entries.forEach((entry, index) => {
      if (!entry.adds && covers(entry.pattern, rel)) from = index + 1;
    });
    return from;
  };
  return {
    publishes(rel) {
      if (rel === "package.json") return true;
      if (!rel.includes("/") && /^(readme|license|licence)/i.test(rel)) return true;
      if (main !== undefined && covers(main, rel)) return true;
      let decided: boolean | undefined;
      for (const entry of entries) if (covers(entry.pattern, rel)) decided = entry.adds;
      return decided ?? isExported(rel);
    },
    reaches(rel) {
      const from = decidedFrom(rel);
      return (
        entries.slice(from).some((entry) => entry.adds && mayMatchBelow(entry.pattern, rel)) ||
        (main !== undefined && mayMatchBelow(main, rel)) ||
        (from === 0 && exported.some((target) => mayMatchBelow(target, rel)))
      );
    },
  };
}

interface InstanceFiles {
  files: { rel: string; bytes: Uint8Array; executable: boolean }[];
  /** Instance-relative paths of links left out: a target outside the instance, or none. */
  linksLeftOut: string[];
}

/**
 * The files of one installed instance a session receives: what npm would
 * publish from it, minus its own `node_modules` (the layout decides where its
 * dependencies go), the stripped suffixes, and anything {@link neverCollected}.
 * Symlinks are followed, as a copy with `dereference` would, but only to a
 * target inside the instance's own real directory: a link out of it, or one
 * whose target is missing, is left out and reported, never read.
 */
function readInstanceFiles(instance: PackageInstance): InstanceFiles {
  // Already a real path: the closure walk dedupes instances on it.
  const root = instance.dir;
  const selection = selectionOf(instance.manifest);
  const out: InstanceFiles = { files: [], linksLeftOut: [] };
  // Real paths of the directories on the current recursion path. A link back
  // to one of them is a cycle and is cut. A directory already walked by
  // another route (`build -> dist`) is walked again under its own path, as a
  // dereferencing copy would: a run-wide set would hide its files.
  const onPath = new Set<string>();
  const walk = (real: string, rel: string): void => {
    if (onPath.has(real)) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(real, { withFileTypes: true });
    } catch {
      return;
    }
    onPath.add(real);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (rel === "" && entry.name === "node_modules") continue;
      if (neverCollected(entry.name)) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      // Selected by path before anything is resolved, so a broken link the
      // package would never publish cannot stop the run.
      if (
        selection !== undefined &&
        !selection.publishes(childRel) &&
        !selection.reaches(childRel)
      ) {
        continue;
      }
      let childReal: string;
      try {
        childReal = realpathSync(join(real, entry.name));
      } catch (err) {
        // A dangling link, or a loop of links, has nothing to copy.
        if (!entry.isSymbolicLink()) throw err;
        out.linksLeftOut.push(childRel);
        continue;
      }
      if (childReal !== root && !childReal.startsWith(`${root}${sep}`)) {
        out.linksLeftOut.push(childRel);
        continue;
      }
      // An innocently named link to a credential file is still that file.
      if (relative(root, childReal).split(sep).some(neverCollected)) continue;
      const stat = statSync(childReal);
      if (stat.isDirectory()) {
        walk(childReal, childRel);
      } else if (stat.isFile()) {
        if (STRIPPED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
        if (selection !== undefined && !selection.publishes(childRel)) continue;
        out.files.push({
          rel: childRel,
          bytes: readFileSync(childReal),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
    onPath.delete(real);
  };
  walk(root, "");
  return out;
}

/**
 * The package and its closure as content for {@link ExecutorPackage}. Fails on
 * the host, naming the dependency, when an edge is not installed.
 */
function collectPackage(
  executorId: string,
  resolved: ExecutorPackageProvenance & { dir: string },
  onDiagnostic: (diagnostic: Diagnostic) => void,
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
  const linksLeftOut: string[] = [];
  // The layout's own tree for the package, `<name>/node_modules/…`, where a
  // dependency it reaches under an alias (`b` → a's directory) is nested.
  const nested = `${resolved.name}/node_modules/`;
  // Staged directory → the instance staged there.
  const staged = new Map<string, string>();
  for (const placed of closureLayout(closure)) {
    // The package itself is the root of its own tree, and what the layout
    // nests under it moves up with it; everything else lands in that tree's
    // node_modules, so its dependencies never contend with the runtime's own
    // for a root slot.
    const base =
      placed.instance.dir === resolved.dir && placed.dest === resolved.name
        ? ""
        : placed.dest.startsWith(nested)
          ? placed.dest.slice(resolved.name.length + 1)
          : `node_modules/${placed.dest}`;
    // Moving the package up merges its own node_modules with the closure's
    // root, so a nested alias can land on a root copy of another package of
    // that name. Refused: two packages written into one directory would
    // import as neither.
    const holder = staged.get(base);
    if (holder !== undefined && holder !== placed.instance.dir) {
      throw packageOffense(
        `executor "${executorId}": cannot stage executor package ${resolved.name}: ${placed.instance.dir} and ${holder} would share ${base} in it (a dependency it installs under an alias has the name of another package in its closure). Drop or rename the alias, reinstall and retry.`,
        executorId,
      );
    }
    staged.set(base, placed.instance.dir);
    const at = (rel: string): string => (base === "" ? rel : `${base}/${rel}`);
    const read = readInstanceFiles(placed.instance);
    for (const file of read.files) {
      files.push({
        path: at(file.rel),
        content: { kind: "bytes", bytes: file.bytes },
        ...(file.executable ? { executable: true as const } : {}),
      });
    }
    linksLeftOut.push(...read.linksLeftOut.map(at));
  }
  if (linksLeftOut.length > 0) {
    linksLeftOut.sort();
    onDiagnostic({
      severity: "warning",
      code: "attest.executor-package.link-outside-package",
      message: `executor package ${resolved.name}: left out ${linksLeftOut.length} symlink(s) whose target is outside the installed package or missing (${linksLeftOut.join(", ")}). A session receives only files inside each package; if one is needed at runtime, make it a real file of the package.`,
      detail: { offender: resolved.name, count: linksLeftOut.length, paths: linksLeftOut },
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name: resolved.name, version: resolved.version, files };
}

/**
 * The executor packages a generated bundle declares, as content, resolved
 * from the project again and checked against the bundle's provenance: a
 * reinstall between generation and this read must not ship a version the
 * manifest does not name. A link left out of a package (its target outside
 * the package, or missing) reaches `onDiagnostic` as a warning.
 */
export function collectExecutorPackages(
  manifest: ProjectBundleManifest,
  appDir: URL,
  onDiagnostic: (diagnostic: Diagnostic) => void = () => undefined,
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
    out.push(collectPackage(entry.id, resolved, onDiagnostic));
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
