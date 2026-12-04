/**
 * Satisfies the core-resolved file list (ADR-004 D3) by materializing it into
 * a staging root and bind-mounting it read-only. The staging root is forced:
 * `shuru` refuses any `--mount` whose source lies outside its CWD.
 */

import { execFileSync } from "node:child_process";
import {
  type Dirent,
  cpSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AttestError, offense } from "../../app/errors.js";
import { projectBundleManifestSchema } from "../../contracts/project-bundle-manifest.js";
import { isFrameworkRuntimeModule } from "../../runtime/runtime-executors.js";
import {
  SESSION_BUNDLE_DIR,
  type SessionFile,
  coveringDirectories,
  materializeSessionFiles,
} from "../../runtime/session-files.js";
import { GUEST_FIXTURES_DIR } from "./config.js";
import type { StagedMount } from "./invocation.js";
import { GUEST_RUNTIME_DIR } from "./protocol.js";

const require = createRequire(import.meta.url);

/**
 * Third-party modules the in-session daemon imports on every session, staged
 * with their dependency closures. Exported so
 * `tests/backends/shuru/guest-runtime-deps.test.ts` can fail on a newly
 * reachable bare specifier.
 */
export const GUEST_RUNTIME_DEPENDENCIES = ["zod"] as const;

/**
 * Staged only for a real browser or a registered judge (a judge uses the AI
 * SDK adapter without launching Chromium). `tough-cookie` is imported only
 * during real browser launch.
 */
export const GUEST_BROWSER_RUNTIME_DEPENDENCIES = [
  "@browserbasehq/stagehand",
  "tough-cookie",
] as const;

/**
 * The closure is derived from the installed packages' dependency fields at
 * staging time, so a Stagehand bump re-locks it; these rules are the only
 * hand-maintained part.
 */
export const GUEST_CLOSURE_RULES = Object.freeze({
  /**
   * Never staged:
   *  - `bufferutil` / `utf-8-validate`: ws's optional native accelerators,
   *    host-platform binaries that cannot load in the Linux guest; ws falls
   *    back to pure JS.
   *  - `@langchain/openai` / `@langchain/core`: declared by Stagehand but
   *    referenced nowhere in its dist, about 60 MB.
   */
  excluded: ["bufferutil", "utf-8-validate", "@langchain/openai", "@langchain/core"],
  excludedPrefixes: ["@types/"],
  /**
   * `optionalDependencies` are staged only when named here:
   *  - every `@ai-sdk/*` provider and `ollama-ai-provider-v2`: Stagehand's
   *    LLMProvider imports all of them statically, so a missing one fails at
   *    import time;
   *  - `chrome-launcher`: how env:"LOCAL" starts Chromium over CDP.
   * The other optionals are driver paths local CDP mode never loads.
   */
  allowedOptionalPrefixes: ["@ai-sdk/"],
  allowedOptionals: ["ollama-ai-provider-v2", "chrome-launcher"],
} as const);

function stagingOffense(message: string, subject: string): AttestError {
  return AttestError.of(offense("attest.backend.shuru.staging", message, subject));
}

/**
 * Derived from this module's own location only. Under `src/` (tests import
 * TypeScript through Vitest) nothing is runnable, so the sibling `dist/` is
 * used.
 */
function derivedRuntimeRoots(): string[] {
  const here = dirname(fileURLToPath(import.meta.url)); // <root>/backends/shuru
  const root = resolve(here, "../..");
  return [root, resolve(root, "../dist")];
}

/**
 * Takes no argument on purpose: a way to supply the runtime tree from outside
 * is a way to run material no bundle generation produced (ADR-004 D3).
 */
function resolveRuntimeDir(): string {
  const [root, dist] = derivedRuntimeRoots() as [string, string];
  for (const candidate of [root, dist]) {
    if (existsFile(join(candidate, GUEST_RUNTIME_ENTRY_REL))) return candidate;
  }
  throw stagingOffense(
    `cannot find the compiled Attest runtime to mount into the session (looked for ${GUEST_RUNTIME_ENTRY_REL} under ${root} and ${dist}). Run \`pnpm build\`.`,
    root,
  );
}

/** Relative to the runtime root. */
export const GUEST_RUNTIME_ENTRY_REL = "backends/shuru/guest/daemon-entry.js";

function existsFile(path: string): boolean {
  try {
    require("node:fs").accessSync(path);
    return true;
  } catch {
    return false;
  }
}

function packageRoot(name: string): string {
  // `require.resolve` lands on a file inside the package; walk up to the
  // directory whose name is the package's own.
  let dir = dirname(require.resolve(name));
  const marker = `${sep()}${name}`;
  while (!dir.endsWith(marker)) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw stagingOffense(`cannot locate the installed root of "${name}"`, name);
    }
    dir = parent;
  }
  return dir;
}

function sep(): string {
  return join("a", "b").slice(1, 2);
}

export interface StagedSession {
  /**
   * Absolute staging root and `shuru`'s CWD; every mount source is relative to
   * it. Shared by every session of the process: never write into it directly.
   */
  root: string;
  /** Absolute directory holding only THIS session's content; removed by cleanup. */
  sessionRoot: string;
  sessionSource: string;
  runtimeDir: string;
  /**
   * Relative to `root`, because Shuru resolves `--config` against its own CWD.
   * Names an empty object the adapter wrote, so a `shuru.json` in that CWD is
   * never loaded (invocation.ts).
   */
  configPath: string;
  mounts: StagedMount[];
  descriptorPath: string;
  entryPath: string;
  writeDescriptor(descriptor: unknown): void;
  cleanup(): void;
}

export interface StageSessionOptions {
  sessionId: string;
  /** The core-resolved list and only it (ADR-004 D3). */
  files: readonly SessionFile[];
  stagingRoot?: string;
  sessionDir: string;
  descriptorFilename: string;
  /**
   * Stage {@link GUEST_BROWSER_RUNTIME_DEPENDENCIES} too. Set iff the session's
   * descriptor will carry `browser`.
   */
  realBrowser?: boolean;
}

/**
 * One staging root per staging base for the life of the process: the runtime
 * is derived from this build and the installed packages, both fixed, so one
 * copy serves every session.
 */
const runRoots = new Map<string, { root: string; runtimes: Map<RuntimeVariant, string> }>();
/**
 * Damaged run roots this process replaced. Kept until
 * {@link discardSharedStaging} because VMs may still mount them.
 */
const retiredRunRoots: string[] = [];

/** `lean` carries the always-staged deps; `browser` adds the Stagehand closure. */
type RuntimeVariant = "lean" | "browser";

/**
 * Copy-on-write where the filesystem supports it (Btrfs, XFS), a plain copy
 * elsewhere. APFS does not clone through this flag (measured on Node 26.8).
 * A clone is an independent file, so trimming the staged copy never touches
 * the installed package.
 */
const CLONE_FILES = fsConstants.COPYFILE_FICLONE;

const SHURU_CONFIG_FILE = "attest-shuru.json";

const SESSIONS_STAGE = "sessions";

/**
 * Copies, never symlinks: a symlink resolves on the host side and would
 * dangle in the guest or point the session outside the staging root.
 *
 * The runtime is staged once per process and shared. A per-session copy
 * (about 7,700 files) made macOS fseventsd's memory grow over a full suite.
 * Sharing rests on:
 *  - Shuru exporting every `:ro` mount as a host-enforced read-only share.
 *    The guest's overlay on top is not the protection: the guest runs as root
 *    and can reach the lower virtiofs mount directly.
 *  - The adapter never widening a session: `:ro` spelled out, no
 *    `--allow-host-writes`, and `--config` naming an adapter-written `{}`.
 *  - Nothing on the host writing into a runtime tree once it is handed out; a
 *    damaged runtime is replaced by a fresh tree, never repaired in place.
 */
export function stageSession(options: StageSessionOptions): StagedSession {
  const base = stagingBaseFor(options.stagingRoot);
  const run = runRootFor(base);
  const sessionRoot = mkdtempSync(
    join(run.root, SESSIONS_STAGE, `${sanitize(options.sessionId)}-`),
  );
  const sessionSource = `./${posix.join(SESSIONS_STAGE, basename(sessionRoot))}`;

  const mounts: StagedMount[] = [];
  const sessionStage = join(sessionRoot, "session");
  let runtimeDir: string;

  // The returned handle is the only way to reach `cleanup()`, so a throw past
  // this point must remove the tree. The session's content is staged before
  // the shared runtime, so a refused file list never pays for a runtime copy.
  try {
    mkdirSync(sessionStage, { recursive: true });

    // The fixture root is reserved on every session, though this function
    // stages no fixture: two mounts on one guest path is a collision the
    // substrate settles silently.
    const fileMounts = stageFiles(sessionRoot, sessionSource, options.files, [
      GUEST_RUNTIME_DIR,
      options.sessionDir,
      GUEST_FIXTURES_DIR,
    ]);

    // The runtime is adapter-supplied (ADR-004 D10), not part of the
    // core-resolved list.
    const variant: RuntimeVariant =
      options.realBrowser === true || bundleUsesJudge(options.files) ? "browser" : "lean";
    runtimeDir = stageSharedRuntime(run, variant);
    mounts.push(
      { source: `./${basename(runtimeDir)}`, location: GUEST_RUNTIME_DIR },
      { source: `${sessionSource}/session`, location: options.sessionDir },
      ...fileMounts,
    );
  } catch (err) {
    rmSync(sessionRoot, { recursive: true, force: true });
    throw err;
  }

  return {
    root: run.root,
    sessionRoot,
    sessionSource,
    runtimeDir,
    configPath: `./${SHURU_CONFIG_FILE}`,
    mounts,
    descriptorPath: posix.join(options.sessionDir, options.descriptorFilename),
    entryPath: posix.join(GUEST_RUNTIME_DIR, GUEST_RUNTIME_ENTRY_REL),
    writeDescriptor(descriptor: unknown): void {
      writeFileSync(
        join(sessionStage, options.descriptorFilename),
        `${JSON.stringify(descriptor, null, 2)}\n`,
      );
    },
    cleanup(): void {
      // Only this session's tree: the runtime stays for the sessions after it.
      rmSync(sessionRoot, { recursive: true, force: true });
    },
  };
}

function runRootFor(base: string): { root: string; runtimes: Map<RuntimeVariant, string> } {
  const existing = runRoots.get(base);
  // Re-checked, not trusted: a root removed while this process is alive must
  // cost one re-stage, not ENOENT on every later session.
  if (
    existing !== undefined &&
    existsSync(join(existing.root, SESSIONS_STAGE)) &&
    existsSync(join(existing.root, SHURU_CONFIG_FILE))
  ) {
    // Re-checked on every reuse, not only at creation: a base whose mode was
    // widened mid-run is one another user could now rename entries in.
    assertTrustedStagingBase(base);
    return existing;
  }
  if (existing !== undefined) retiredRunRoots.push(existing.root);
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
  } catch (err) {
    // A dangling symlink at the base fails mkdir with a raw errno; report it
    // as the staging refusal it is.
    assertTrustedStagingBase(base);
    throw err;
  }
  assertTrustedStagingBase(base);
  // The pid in the name is how `attest prune` tells a live run's root from a
  // leftover.
  const root = mkdtempSync(join(base, `${RUN_ROOT_PREFIX}${process.pid}-`));
  // An inheritable read grant on the base is not refused, but macOS copies it
  // onto the run root and everything created in it, and an ACL allow applies
  // despite mode 0700: another account could read a session descriptor's
  // request token. Cleared before anything is created inside, so nothing
  // below inherits it.
  if (process.platform === "darwin") execFileSync("/bin/chmod", ["-N", root]);
  mkdirSync(join(root, SESSIONS_STAGE));
  // Written once, before any session can launch, and never rewritten: every
  // concurrent `shuru run` reads this file, and an in-place rewrite lets one
  // read 0 bytes. The rename makes the write all-or-nothing.
  const tmp = join(root, `.${SHURU_CONFIG_FILE}.tmp`);
  writeFileSync(tmp, "{}\n");
  renameSync(tmp, join(root, SHURU_CONFIG_FILE));
  const run = { root, runtimes: new Map<RuntimeVariant, string>() };
  runRoots.set(base, run);
  return run;
}

/** Names a run root `run-<pid>-<random>`; see {@link discardStagedSessions}. */
const RUN_ROOT_PREFIX = "run-";

/**
 * Synchronous, so concurrent provisions cannot interleave a half-copied tree.
 * A failed copy is removed and not remembered, so the next session retries.
 */
function stageSharedRuntime(
  run: { root: string; runtimes: Map<RuntimeVariant, string> },
  variant: RuntimeVariant,
): string {
  const staged = run.runtimes.get(variant);
  // A tree whose completion marker is gone (removed underneath the process)
  // is never repaired in place: VMs may still mount it, so it is left exactly
  // as it is and a NEW tree is staged beside it for the sessions after.
  if (staged !== undefined && existsSync(join(staged, RUNTIME_COMPLETE))) return staged;
  const runtimeDir = resolveRuntimeDir();
  // A fresh directory every time: nothing is ever copied into, or removed
  // from, a path that was already handed to a VM.
  const dest = mkdtempSync(join(run.root, `runtime-${variant}-`));
  try {
    cpSync(runtimeDir, dest, { recursive: true, mode: CLONE_FILES });
    stagingFaultHooks.afterRuntimeCopy?.(dest);
    // dist/ has no package.json of its own; without `type: module` Node would
    // treat every `.js` there as CommonJS and refuse the ESM syntax it contains.
    writeFileSync(join(dest, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
    stageGuestDependencies(join(dest, "node_modules"), variant === "browser");
    // Written LAST: its presence is what makes the tree usable (above).
    writeFileSync(join(dest, RUNTIME_COMPLETE), "");
  } catch (err) {
    // Safe to remove: this tree was never returned, so no VM mounts it.
    rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  run.runtimes.set(variant, dest);
  return dest;
}

const RUNTIME_COMPLETE = ".attest-runtime-complete";

/**
 * Fault injection for the staging tests only.
 *
 * @internal
 */
export const stagingFaultHooks: { afterRuntimeCopy?: (dest: string) => void } = {};

/**
 * Removes every run root this process staged, including replaced ones. Call
 * only after every VM that mounted them has been signalled.
 *
 * @internal
 */
export function discardSharedStaging(): void {
  const roots = [...retiredRunRoots, ...[...runRoots.values()].map((run) => run.root)];
  retiredRunRoots.length = 0;
  runRoots.clear();
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Left for `attest prune`; the other roots are still reclaimable.
    }
  }
}

/** Whether this process holds any run root (live or retired) on disk. @internal */
export function holdsSharedStaging(): boolean {
  return runRoots.size > 0 || retiredRunRoots.length > 0;
}

function bundleUsesJudge(files: readonly SessionFile[]): boolean {
  const content = files.find(
    (file) => file.location === `${SESSION_BUNDLE_DIR}/manifest.json`,
  )?.content;
  if (!content) return false;
  try {
    const text =
      content.kind === "text" ? content.text : Buffer.from(content.bytes).toString("utf8");
    const manifest = projectBundleManifestSchema.safeParse(JSON.parse(text));
    // Boot owns malformed-manifest refusal; dependency staging must not infer
    // capability from an arbitrary id or from a consumer's custom factory name.
    return (
      manifest.success &&
      manifest.data.executors.some(
        (entry) =>
          isFrameworkRuntimeModule(entry.runtime.module) &&
          entry.runtime.exportName === "createJudgeExecutor",
      )
    );
  } catch {
    return false;
  }
}

/** Mirrored under its own directory so the list's tree cannot collide with `session/`. */
const FILES_STAGE = "files";

/**
 * Mirrors each entry under one staged tree, then mounts the fewest directories
 * that cover them: one mount per file would nest mounts inside each other.
 * `reserved` are this adapter's own mount targets, which no mount may cover
 * or nest inside (see `coveringDirectories`).
 */
function stageFiles(
  sessionRoot: string,
  sessionSource: string,
  files: readonly SessionFile[],
  reserved: readonly string[],
): StagedMount[] {
  for (const file of files) {
    if (file.writable === true) {
      throw stagingOffense(
        `resolved file "${file.location}" requests write access, which this adapter refuses. A writable mount requires Shuru's --allow-host-writes, granting the session write access to the HOST filesystem — the property a sandbox exists to prevent (ADR-004 decision 9). Evidence comes back over the daemon connection instead.`,
        file.location,
      );
    }
  }
  const locations = files.map((f) => f.location);
  const duplicate = locations.find((l, i) => locations.indexOf(l) !== i);
  if (duplicate !== undefined) {
    // Two entries at one location is a resolution bug whose symptom (whichever
    // content was written last) is invisible inside the session.
    throw stagingOffense(
      `the resolved file list carries two entries for "${duplicate}"; each session location may be satisfied once`,
      duplicate,
    );
  }
  if (files.length === 0) return [];

  const stageRoot = join(sessionRoot, FILES_STAGE);
  materializeSessionFiles(files, stageRoot);
  return coveringDirectories(locations, reserved).map((location) => ({
    // Relative to the run root, which is `shuru`'s CWD.
    source: `${sessionSource}/${posix.join(FILES_STAGE, location.slice(1))}`,
    location,
  }));
}

interface PackageManifest {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface PackageInstance {
  /** Real path of this installed instance — the identity the walk dedupes on. */
  dir: string;
  name: string;
  /** depName → resolved instance dir, exactly the edges the guest can load. */
  deps: Map<string, string>;
  manifest: PackageManifest;
}

/** Never copied into the guest: about 40% of the closure's bytes, nothing at runtime. */
const STRIPPED_SUFFIXES = [".map", ".d.ts", ".d.mts", ".d.cts", ".md"] as const;

/**
 * Derived from the installed tree, so the host's lockfile is the version
 * authority. The layout is npm-style nested (one root winner per name, losing
 * versions under each dependent): a flat copy of a pnpm store collapses
 * multi-version packages (Stagehand's closure carries node-fetch 2 and 3).
 */
function stageGuestDependencies(destNodeModules: string, realBrowser: boolean): void {
  const entries = [
    ...GUEST_RUNTIME_DEPENDENCIES,
    ...(realBrowser ? GUEST_BROWSER_RUNTIME_DEPENDENCIES : []),
  ];
  const { instances, rootPick } = walkGuestClosure(entries);
  materializeClosure(instances, rootPick, destNodeModules);
}

/**
 * Breadth-first from the entry packages. The root winner per name is the
 * shallowest instance, the one the entry itself resolves.
 */
function walkGuestClosure(entryNames: readonly string[]): {
  instances: Map<string, PackageInstance>;
  rootPick: Map<string, string>;
} {
  const instances = new Map<string, PackageInstance>();
  const depth = new Map<string, number>();
  const queue: PackageInstance[] = [];

  function load(dir: string, name: string): PackageInstance {
    const existing = instances.get(dir);
    if (existing !== undefined) return existing;
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageManifest;
    const instance: PackageInstance = { dir, name, deps: new Map(), manifest };
    instances.set(dir, instance);
    return instance;
  }

  for (const name of entryNames) {
    const dir = realpathSync(packageRoot(name));
    const entry = load(dir, name);
    depth.set(dir, 0);
    queue.push(entry);
  }

  while (queue.length > 0) {
    const instance = queue.shift();
    if (instance === undefined) break;
    for (const { name, required } of closureEdgesOf(instance.manifest)) {
      const dir = resolveInstalledPackage(instance.dir, name);
      if (dir === undefined) {
        // Refused on the host, where "fix the install" can be followed. An
        // allowed optional is not optional at import time (see
        // GUEST_CLOSURE_RULES).
        throw stagingOffense(
          `guest runtime dependency "${name}" (${required ? "required" : "optionally declared"} by ${instance.name}) is not installed, so the session could not import it. Reinstall dependencies (including optional ones) and retry.`,
          name,
        );
      }
      const dep = load(dir, name);
      instance.deps.set(name, dir);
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

function closureEdgesOf(manifest: PackageManifest): { name: string; required: boolean }[] {
  const rules = GUEST_CLOSURE_RULES;
  const excluded = (name: string): boolean =>
    (rules.excluded as readonly string[]).includes(name) ||
    rules.excludedPrefixes.some((prefix) => name.startsWith(prefix));

  const edges = new Map<string, boolean>();
  for (const name of Object.keys(manifest.dependencies ?? {})) edges.set(name, true);
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
    const allowed =
      (rules.allowedOptionals as readonly string[]).includes(name) ||
      rules.allowedOptionalPrefixes.some((prefix) => name.startsWith(prefix));
    if (allowed && !edges.has(name)) edges.set(name, false);
  }
  // Required peers are edges too. A peer the package marks optional (ws's
  // native accelerators) is not.
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (manifest.peerDependenciesMeta?.[name]?.optional === true) continue;
    if (!edges.has(name)) edges.set(name, true);
  }
  return [...edges.entries()]
    .filter(([name]) => !excluded(name))
    .map(([name, required]) => ({ name, required }));
}

/**
 * Nearest `node_modules/<name>` walking up from the dependent's real
 * directory, which serves both pnpm's virtual store and npm's hoisting.
 */
function resolveInstalledPackage(fromDir: string, name: string): string | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ...name.split("/"));
    if (existsFile(join(candidate, "package.json"))) {
      try {
        return realpathSync(candidate);
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function materializeClosure(
  instances: Map<string, PackageInstance>,
  rootPick: Map<string, string>,
  destNodeModules: string,
): void {
  const placed = new Set<string>();

  function copyPackage(instance: PackageInstance, parentNodeModules: string): string {
    const dest = join(parentNodeModules, ...instance.name.split("/"));
    if (placed.has(dest)) return dest;
    placed.add(dest);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(instance.dir, dest, {
      recursive: true,
      dereference: true,
      mode: CLONE_FILES,
      filter: (src) => !STRIPPED_SUFFIXES.some((suffix) => src.endsWith(suffix)),
    });
    // An npm layout can carry an inner node_modules; nested placement below
    // decides which versions sit where.
    rmSync(join(dest, "node_modules"), { recursive: true, force: true });
    if (instance.name === "@browserbasehq/stagehand") {
      // The guest imports the ESM build only; the CJS twin and the packaged test
      // tree are about half the package's bytes. `force` keeps a layout change
      // from failing staging.
      rmSync(join(dest, "dist", "cjs"), { recursive: true, force: true });
      rmSync(join(dest, "dist", "esm", "tests"), { recursive: true, force: true });
    }
    return dest;
  }

  for (const dir of rootPick.values()) {
    const instance = instances.get(dir);
    if (instance !== undefined) copyPackage(instance, destNodeModules);
  }

  // Nest every edge the root level does not satisfy under its dependent, so
  // two versions of one name coexist.
  const nested = new Set<string>();
  function placeNested(instance: PackageInstance, dest: string): void {
    const key = `${dest}::${instance.dir}`;
    if (nested.has(key)) return;
    nested.add(key);
    for (const [name, dir] of instance.deps) {
      if (rootPick.get(name) === dir) continue; // the root slot serves it
      const child = instances.get(dir);
      if (child === undefined) continue;
      const childDest = copyPackage(child, join(dest, "node_modules"));
      placeNested(child, childDest);
    }
  }
  for (const [name, dir] of rootPick) {
    const instance = instances.get(dir);
    if (instance !== undefined) {
      placeNested(instance, join(destNodeModules, ...name.split("/")));
    }
  }
}

const STAGING_DIR_NAME = "attest-shuru";

/**
 * The directory run roots are created under. Always nested under an
 * adapter-owned segment, even below a configured root:
 * `discardStagedSessions` removes every subdirectory of the base, so it must
 * hold nothing but this adapter's trees.
 */
export function stagingBaseFor(configured?: string): string {
  if (configured !== undefined) return join(configured, STAGING_DIR_NAME);
  // Per user by default: on a shared `/tmp`, one fixed name lets the first
  // user to create it refuse every other user's runs.
  const uid = process.getuid?.();
  return join(tmpdir(), uid === undefined ? STAGING_DIR_NAME : `${STAGING_DIR_NAME}-${uid}`);
}

/**
 * Removes the leftover run roots under a staging base, which `shuru prune`
 * knows nothing about. Only immediate subdirectories go and the base stays;
 * {@link stagingBaseFor} guarantees each one is this adapter's. One tree that
 * cannot be removed does not stop the rest.
 */
export function discardStagedSessions(base: string): {
  base: string;
  removed: number;
  /** Run roots left alone because the process that staged them is alive. */
  inUse?: number;
} {
  let entries: Dirent[];
  // Absent means nothing to sweep: return BEFORE any read, so a symlink planted
  // at the base after this check is never followed. Present means it must pass
  // the trust check before a single entry is removed through it.
  try {
    lstatSync(base);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { base, removed: 0 };
    throw err;
  }
  assertTrustedStagingBase(base);
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    // Nothing was ever staged here (or the base is gone) — not a failure.
    return { base, removed: 0 };
  }
  let removed = 0;
  let inUse = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // A run root is shared by every session its process will still start, so
    // removing a live one would fail that run's later sessions. Its owner's
    // pid is in the name; only a pid that no longer exists proves it is gone.
    if (runRootOwnerAlive(entry.name)) {
      inUse += 1;
      continue;
    }
    try {
      rmSync(join(base, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch {
      // Left for the operator to see; the remaining trees are still reclaimable.
    }
  }
  return inUse > 0 ? { base, removed, inUse } : { base, removed };
}

/**
 * Refuses a staging base another local user could have prepared or can still
 * change. Whoever can rename entries in it can swap a run root's `runtime-*`
 * tree (code every later guest runs, with the session's secrets) or its
 * `attest-shuru.json` (whose `secrets[].command` Shuru runs on the host).
 *
 * The exposure is Linux, where the default `tmpdir()` is the shared `/tmp`.
 * A configured `stagingRoot` is trusted up to the base: its ancestors are the
 * user's choice.
 */
function assertTrustedStagingBase(base: string): void {
  const stat = lstatSync(base);
  const refuse = (subject: string, why: string): never => {
    throw stagingOffense(
      `${subject} ${why}; another local user could swap the Shuru runtime or config a run executes. Remove it, or set the shuru adapter's \`stagingRoot\` to a directory only you can write`,
      base,
    );
  };
  const atBase = `staging base ${base}`;
  if (stat.isSymbolicLink()) refuse(atBase, "is a symbolic link");
  if (!stat.isDirectory()) refuse(atBase, "is not a directory");
  // No uid on Windows, where Shuru does not run; prune there has nothing to protect.
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid)
    refuse(atBase, `is owned by uid ${stat.uid}, not ${uid}`);
  if ((stat.mode & 0o022) !== 0) refuse(atBase, "is writable by other users");
  // The directory holding the base: whoever can rename entries in it can
  // replace the base itself. Followed (stat, not lstat) because a symlinked
  // ancestor such as macOS `/tmp` is the user's own choice. Sticky world-
  // writable directories (`/tmp`) only let owners rename their own entries.
  const root = dirname(base);
  const parent = statSync(root);
  const atRoot = `staging root ${root}`;
  if (uid !== undefined && parent.uid !== uid && parent.uid !== 0) {
    refuse(atRoot, `is owned by uid ${parent.uid}, not ${uid} or root`);
  }
  if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) {
    refuse(atRoot, "is writable by other users without the sticky bit");
  }
  // macOS ACLs grant access the mode bits do not show: an inherited
  // "everyone allow add_file,delete_child,…" leaves the base reading 0700
  // while anyone can rewrite `attest-shuru.json`. Linux POSIX ACLs are bounded
  // by the group mode bits checked above, so only darwin needs this.
  if (process.platform === "darwin") {
    for (const path of [root, base]) {
      if (macAclGrantsWrite(path)) {
        refuse(path === base ? atBase : atRoot, "has an ACL that grants another user write access");
      }
    }
  }
}

/** Write-class rights in a macOS ACL entry (`ls -le` vocabulary). */
const MAC_ACL_WRITE =
  /\b(write|append|add_file|add_subdirectory|delete|delete_child|writeattr|writeextattr|writesecurity|chown)\b/;

/**
 * Read through `/bin/ls -lde`: Node has no ACL API. A deny entry (macOS homes
 * carry "everyone deny delete") is not a grant. A principal may hold spaces
 * (`group:CORP\\Domain Users`), so it is not matched as one word.
 */
function macAclGrantsWrite(path: string): boolean {
  return macAclListingGrantsWrite(execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" }));
}

export function macAclListingGrantsWrite(listing: string): boolean {
  // The rights are the last word of an entry and hold no space, so a name
  // such as `group:Read and write` is never read as a right.
  return listing.split("\n").some((line) => {
    const rights = /^\s*\d+: .+ (?:inherited )?allow (\S+)\s*$/.exec(line)?.[1];
    return rights !== undefined && MAC_ACL_WRITE.test(rights);
  });
}

function runRootOwnerAlive(name: string): boolean {
  const match = new RegExp(`^${RUN_ROOT_PREFIX}(\\d+)-`).exec(name);
  if (match === null) return false;
  const pid = Number(match[1]);
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive but someone else's. Only ESRCH proves the owner is gone; a
    // reused pid keeps a dead run's root until a later prune, which is the
    // safe direction.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Session ids are orchestrator-minted, but a staging directory name must not be able to escape. */
function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40) || "session";
}
