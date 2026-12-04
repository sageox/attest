// Host-side only. Walks an installed package's dependency closure the way Node
// will load it inside a session, and lays it out for a tree that has no package
// manager of its own. Shared by the Shuru adapter (the framework's own runtime
// dependencies) and the core (executor packages), so the two cannot disagree
// about which edges count or where a second version of a package sits.

import { accessSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackageManifest {
  name?: unknown;
  version?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

export interface PackageInstance {
  /** Real path of this installed instance, the identity the walk dedupes on. */
  dir: string;
  name: string;
  /** depName → resolved instance dir, exactly the edges the session can load. */
  deps: Map<string, string>;
  manifest: PackageManifest;
}

export interface ClosureEdge {
  name: string;
  /** False for an optional dependency a caller chose to follow anyway. */
  required: boolean;
}

export interface PackageClosure {
  instances: Map<string, PackageInstance>;
  /** name → the instance that takes the root slot: the shallowest one. */
  rootPick: Map<string, string>;
}

/** Where one instance lands, relative to the `node_modules` root, POSIX. */
export interface PlacedPackage {
  instance: PackageInstance;
  dest: string;
}

/** Never copied into a session: about 40% of a closure's bytes, nothing at runtime. */
export const STRIPPED_SUFFIXES = [".map", ".d.ts", ".d.mts", ".d.cts", ".md"] as const;

export function readPackageManifest(dir: string): PackageManifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageManifest;
}

/**
 * Nearest `node_modules/<name>` walking up from `fromDir`, as a real path.
 * Serves both pnpm's virtual store (where a dependent's siblings are its
 * dependencies) and npm's hoisting.
 */
export function resolveInstalledPackage(fromDir: string, name: string): string | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ...name.split("/"));
    try {
      accessSync(join(candidate, "package.json"));
      return realpathSync(candidate);
    } catch {
      // Not installed at this level; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Breadth-first from the entries. The root winner per name is the shallowest
 * instance, the one an entry itself resolves. `missing` builds the refusal for
 * an edge nothing satisfies: refused on the host, where "fix the install" can
 * be followed, never discovered as a module-not-found inside a session.
 */
export function walkPackageClosure(
  entries: readonly { name: string; dir: string }[],
  edgesOf: (manifest: PackageManifest) => ClosureEdge[],
  missing: (edge: ClosureEdge, dependent: PackageInstance) => Error,
): PackageClosure {
  const instances = new Map<string, PackageInstance>();
  const depth = new Map<string, number>();
  const queue: PackageInstance[] = [];

  function load(dir: string, name: string): PackageInstance {
    const existing = instances.get(dir);
    if (existing !== undefined) return existing;
    const instance: PackageInstance = {
      dir,
      name,
      deps: new Map(),
      manifest: readPackageManifest(dir),
    };
    instances.set(dir, instance);
    return instance;
  }

  for (const { name, dir } of entries) {
    const entry = load(dir, name);
    depth.set(dir, 0);
    queue.push(entry);
  }

  while (queue.length > 0) {
    const instance = queue.shift();
    if (instance === undefined) break;
    for (const edge of edgesOf(instance.manifest)) {
      const dir = resolveInstalledPackage(instance.dir, edge.name);
      if (dir === undefined) throw missing(edge, instance);
      const dep = load(dir, edge.name);
      instance.deps.set(edge.name, dir);
      if (!depth.has(dir)) {
        depth.set(dir, (depth.get(instance.dir) ?? 0) + 1);
        queue.push(dep);
      }
    }
  }

  const byName = new Map<string, PackageInstance[]>();
  for (const instance of instances.values()) {
    const list = byName.get(instance.name) ?? [];
    list.push(instance);
    byName.set(instance.name, list);
  }
  const rootPick = new Map<string, string>();
  for (const [name, list] of byName) {
    list.sort(
      (a, b) =>
        (depth.get(a.dir) ?? Number.POSITIVE_INFINITY) -
        (depth.get(b.dir) ?? Number.POSITIVE_INFINITY),
    );
    const winner = list[0];
    if (winner !== undefined) rootPick.set(name, winner.dir);
  }
  return { instances, rootPick };
}

/**
 * npm-style nested placement: one root winner per name, and every edge the
 * root slot does not satisfy nested under its dependent, so two versions of a
 * name coexist (a flat copy of a pnpm store would collapse them). Parents come
 * before their children, so a caller that copies in order and then clears each
 * copy's own `node_modules` never removes a child it already placed.
 */
export function closureLayout(closure: PackageClosure): PlacedPackage[] {
  const { instances, rootPick } = closure;
  const out: PlacedPackage[] = [];
  const placed = new Set<string>();
  const place = (instance: PackageInstance, dest: string): void => {
    if (placed.has(dest)) return;
    placed.add(dest);
    out.push({ instance, dest });
  };
  for (const [name, dir] of rootPick) {
    const instance = instances.get(dir);
    if (instance !== undefined) place(instance, name);
  }
  const nested = new Set<string>();
  const placeNested = (instance: PackageInstance, dest: string): void => {
    const key = `${dest}::${instance.dir}`;
    if (nested.has(key)) return;
    nested.add(key);
    for (const [name, dir] of instance.deps) {
      if (rootPick.get(name) === dir) continue; // the root slot serves it
      const child = instances.get(dir);
      if (child === undefined) continue;
      const childDest = `${dest}/node_modules/${name}`;
      place(child, childDest);
      placeNested(child, childDest);
    }
  };
  for (const [name, dir] of rootPick) {
    const instance = instances.get(dir);
    if (instance !== undefined) placeNested(instance, name);
  }
  return out;
}
