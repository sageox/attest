/**
 * Satisfies the core-resolved file list (ADR-004 D3) by materializing it into
 * a staging root and bind-mounting it read-only. The staging root is forced:
 * `shuru` refuses any `--mount` whose source lies outside its CWD.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AttestError, offense } from "../../app/errors.js";
import {
  npmPackageNameSchema,
  projectBundleManifestSchema,
} from "../../contracts/project-bundle-manifest.js";
import {
  type ExecutorPackage,
  assertExecutorPackageFilePath,
  executorPackagesDigest,
} from "../../runtime/executor-packages.js";
import { FRAMEWORK_PACKAGE } from "../../runtime/framework-package.js";
import {
  type ClosureEdge,
  type PackageInstance,
  type PackageManifest,
  STRIPPED_SUFFIXES,
  closureLayout,
  walkPackageClosure,
} from "../../runtime/package-closure.js";
import { isFrameworkRuntimeModule } from "../../runtime/runtime-executors.js";
import {
  SESSION_BUNDLE_DIR,
  type SessionFile,
  coveringDirectories,
  materializeSessionFiles,
} from "../../runtime/session-files.js";
import { ATTEST_VERSION } from "../../version.js";
import { GUEST_FIXTURES_DIR } from "./config.js";
import type { StagedMount } from "./invocation.js";
import { GUEST_RUNTIME_DIR } from "./protocol.js";

const require = createRequire(import.meta.url);

/**
 * Third-party modules the in-session daemon imports on every session, staged
 * with their dependency closures. Exported so
 * `tests/backends/shuru/guest-runtime-deps.test.ts` can fail on a newly
 * reachable bare specifier. `@xterm/headless` is the `tui` executor's screen:
 * about 0.3 MB staged, with no dependencies of its own.
 */
export const GUEST_RUNTIME_DEPENDENCIES = ["zod", "@xterm/headless"] as const;

/**
 * Imported only dynamically and never staged: the `tui` executor loads
 * `node-pty` when it is there and otherwise uses `script(1)`, which is what
 * the Linux guest always gets (a host's node-pty build could not load there).
 */
export const GUEST_UNSTAGED_OPTIONAL_IMPORTS = ["node-pty"] as const;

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
 * The Stagehand modules the guest imports besides the package's root entry,
 * each for the one export named here. A one-file bundle has no such paths, so
 * the staged package maps each to a re-export of the bundle's own copy (one
 * class identity either way). `guest-runtime-deps.test.ts` fails on a subpath
 * import this does not list.
 */
export const GUEST_STAGEHAND_SUBPATH_EXPORTS = Object.freeze({
  "lib/v3/understudy/frame.js": "Frame",
  "lib/v3/understudy/locator.js": "Locator",
} as const);

/**
 * `off` stages the runtime as copied files and the browser dependencies as a
 * copied package closure, instead of a few bundled files. The escape hatch for
 * a release the bundler cannot follow; the copies are about 5,400 more files
 * to write and to import across the VM's file share.
 */
export const GUEST_BUNDLE_ENV = "ATTEST_GUEST_BUNDLE";

function guestBundleRequested(): boolean {
  return process.env[GUEST_BUNDLE_ENV] !== "off";
}

/**
 * What the framework's public entry (`@sageox/attest`) statically imports
 * beyond {@link GUEST_RUNTIME_DEPENDENCIES}. An executor package imports that
 * entry at runtime, so these are staged only into a runtime that carries one.
 * `guest-runtime-deps.test.ts` fails when the entry's graph grows another.
 */
export const GUEST_FRAMEWORK_API_DEPENDENCIES = [
  "@cucumber/gherkin",
  "@cucumber/messages",
  "yaml",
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
   * Absolute staging base and `shuru`'s CWD; every mount source is relative to
   * it. Shared by every run of this user: never write into it directly.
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
  /**
   * Core-resolved executor packages (`SessionSpec.executorPackages`), staged
   * into the shared runtime's `node_modules` beside an `@sageox/attest` that
   * is the runtime itself.
   */
  executorPackages?: readonly ExecutorPackage[];
}

/**
 * One staging root per staging base for the life of the process: the runtime
 * is derived from this build and the installed packages, both fixed, so one
 * copy serves every session.
 */
const runRoots = new Map<string, RunRoot>();

/** `runtimes` is keyed by {@link runtimeKey}. */
interface RunRoot {
  root: string;
  runtimes: Map<string, string>;
}
/**
 * Damaged run roots this process replaced. Kept until
 * {@link discardSharedStaging} because VMs may still mount them.
 */
const retiredRunRoots: string[] = [];

/** `lean` carries the always-staged deps; `browser` adds the Stagehand closure. */
type RuntimeVariant = "lean" | "browser";

/**
 * Which shared runtime a session gets. Executor packages are part of the key
 * by content, so two projects (or two installs of one package) in one process
 * never share a runtime stocked for the other.
 */
function runtimeKey(variant: RuntimeVariant, packages: readonly ExecutorPackage[]): string {
  // The bundled and the copied layout never share a tree, so a change of
  // GUEST_BUNDLE_ENV inside one process stages the other beside it.
  const layout = guestBundleRequested() ? variant : `${variant}-copied`;
  return packages.length === 0 ? layout : `${layout}+${executorPackagesDigest(packages)}`;
}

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
 * The runtime is staged once per install and shared, by this run's sessions
 * and by later runs (see `RUNTIME_CACHE_DIR`). A per-session copy (about 7,700
 * files) made macOS fseventsd's memory grow over a full suite.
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
  // Relative to the base, which is `shuru`'s CWD: the published runtimes sit
  // beside the run roots there, and Shuru mounts nothing outside its CWD.
  const runSource = `./${basename(run.root)}`;
  const sessionSource = `${runSource}/${posix.join(SESSIONS_STAGE, basename(sessionRoot))}`;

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
    runtimeDir = stageSharedRuntime(run, base, variant, options.executorPackages ?? []);
    mounts.push(
      {
        source: `./${posix.join(RUNTIME_CACHE_DIR, basename(runtimeDir))}`,
        location: GUEST_RUNTIME_DIR,
      },
      { source: `${sessionSource}/session`, location: options.sessionDir },
      ...fileMounts,
    );
  } catch (err) {
    rmSync(sessionRoot, { recursive: true, force: true });
    throw err;
  }

  return {
    root: base,
    sessionRoot,
    sessionSource,
    runtimeDir,
    configPath: `${runSource}/${SHURU_CONFIG_FILE}`,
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

function runRootFor(base: string): RunRoot {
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
  const run: RunRoot = { root, runtimes: new Map<string, string>() };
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
  run: RunRoot,
  base: string,
  variant: RuntimeVariant,
  packages: readonly ExecutorPackage[],
): string {
  const key = runtimeKey(variant, packages);
  const staged = run.runtimes.get(key);
  // A tree whose completion marker is gone (removed underneath the process)
  // is never repaired in place: VMs may still mount it, so it is left exactly
  // as it is and a NEW tree is staged beside it for the sessions after.
  if (staged !== undefined && existsSync(join(staged, RUNTIME_COMPLETE))) return staged;
  const runtimeDir = resolveRuntimeDir();
  const cache = runtimeCacheFor(base);
  // The variant leads the name so a listing of the cache reads without a key.
  const digest = `runtime-${variant}-${runtimeDigest(key, runtimeDir, variant === "browser", packages.length > 0)}`;
  // What an earlier run published is used as it stands: nothing is copied and
  // nothing is bundled.
  const published = publishedRuntime(cache, digest);
  if (published !== undefined) {
    run.runtimes.set(key, published);
    return published;
  }
  // Built under a name no run looks for, so a half-built tree is never
  // mounted: it takes its digest's name only once it is whole.
  const dest = mkdtempSync(join(cache, `${RUNTIME_BUILD_PREFIX}${process.pid}-`));
  let final: string;
  try {
    if (!(guestBundleRequested() && bundleRuntime(runtimeDir, dest))) {
      cpSync(runtimeDir, dest, { recursive: true, mode: CLONE_FILES });
    }
    stagingFaultHooks.afterRuntimeCopy?.(dest);
    // dist/ has no package.json of its own; without `type: module` Node would
    // treat every `.js` there as CommonJS and refuse the ESM syntax it contains.
    writeFileSync(join(dest, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
    stageGuestDependencies(join(dest, "node_modules"), variant === "browser", packages.length > 0);
    if (packages.length > 0) stageExecutorPackages(join(dest, "node_modules"), packages);
    // Written LAST: its presence is what makes the tree usable (above), and
    // its count is what a later run checks the tree against.
    writeFileSync(join(dest, RUNTIME_COMPLETE), `${JSON.stringify(countTree(dest))}\n`);
    final = publishRuntime(cache, digest, dest);
  } catch (err) {
    // Safe to remove: this tree was never returned, so no VM mounts it.
    rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  run.runtimes.set(key, final);
  return final;
}

/**
 * Published runtimes, under the staging base and outliving the run that built
 * them. Each is named by a digest of everything it was built from, so a second
 * `attest exec` with the same install stages nothing. Rules the sharing rests
 * on:
 *  - a tree is built under another name and renamed into place whole;
 *  - a published tree is never written to again, by any run: VMs of another
 *    run may be mounting it read-only right now;
 *  - a tree that no longer matches its own count is left as it is and a new
 *    one is published beside it;
 *  - only `attest prune` removes them, and only when no run is alive.
 */
const RUNTIME_CACHE_DIR = "runtime-cache";

/** Bumped when the layout of a published tree changes for the same inputs. */
const RUNTIME_CACHE_FORMAT = "1";

/** Names a tree still being built `build-<pid>-<random>`; never a digest. */
const RUNTIME_BUILD_PREFIX = "build-";

function runtimeCacheFor(base: string): string {
  const cache = join(base, RUNTIME_CACHE_DIR);
  const created = mkdirSync(cache, { recursive: true, mode: 0o700 });
  // Same reason as for a run root: an inheritable grant on the base would
  // otherwise reach every tree published here, executor packages included.
  if (created !== undefined && process.platform === "darwin") {
    execFileSync("/bin/chmod", ["-N", cache]);
  }
  // The base itself was vetted by `runRootFor`. This catches a cache another
  // account prepared inside it before the base's mode was tightened.
  if (!ownedAndClosed(cache)) {
    throw stagingOffense(
      `runtime cache ${cache} is not a directory owned by this user and writable by no one else; another local user could swap the code every session runs. Remove it and retry`,
      cache,
    );
  }
  return cache;
}

function ownedAndClosed(dir: string): boolean {
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  return stat.isDirectory() && (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
}

/**
 * Everything a staged runtime is a function of. Two installs that differ in
 * any of it get different trees; two runs that agree share one.
 */
function runtimeDigest(
  key: string,
  runtimeDir: string,
  realBrowser: boolean,
  frameworkApi: boolean,
): string {
  // Once per process: this build and the installed packages are fixed for its
  // life, and the key already names the layout and the executor packages.
  const known = runtimeDigests.get(key);
  if (known !== undefined) return known;
  const digest = computeRuntimeDigest(key, runtimeDir, realBrowser, frameworkApi);
  runtimeDigests.set(key, digest);
  return digest;
}

const runtimeDigests = new Map<string, string>();

function computeRuntimeDigest(
  key: string,
  runtimeDir: string,
  realBrowser: boolean,
  frameworkApi: boolean,
): string {
  const hash = createHash("sha256");
  const line = (text: string): void => {
    hash.update(`${text}\n`);
  };
  line(RUNTIME_CACHE_FORMAT);
  line(ATTEST_VERSION);
  // The variant, the layout and the executor packages' content.
  line(key);
  // A bundler release can emit different bytes from the same input.
  line(guestBundleRequested() ? `esbuild ${loadBundler()?.version ?? "absent"}` : "copied");
  // By content, not by version: a rebuilt checkout keeps its version number.
  for (const file of treeFiles(runtimeDir)) {
    line(
      `${file} ${createHash("sha256")
        .update(readFileSync(join(runtimeDir, file)))
        .digest("hex")}`,
    );
  }
  // Every installed package the tree is built from. Version and directory are
  // not enough: a patch tool or a hand edit changes the files in place.
  const closure = walkPackageClosure(
    guestDependencyEntries(realBrowser, frameworkApi),
    closureEdgesOf,
    missingGuestDependency,
  );
  for (const dir of [...closure.instances.keys()].sort()) {
    const instance = closure.instances.get(dir) as PackageInstance;
    line(`${instance.name}@${String(instance.manifest.version)} ${dir} ${installedStamp(dir)}`);
  }
  return hash.digest("hex").slice(0, 32);
}

/**
 * Changes when a file of one installed package does. Size and times, not
 * content: the closure is thousands of files and every run pays for this.
 *
 * @internal exported for its test only.
 */
export function installedStamp(dir: string): string {
  const hash = createHash("sha256");
  const visit = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      // A nested install is a package of its own in the closure.
      if (entry.name === "node_modules") continue;
      const path = join(at, entry.name);
      if (entry.isDirectory()) visit(path);
      else {
        const stat = lstatSync(path);
        // Not the change time: pnpm hard-links packages from one store, so
        // installing any other project would change it here too.
        hash.update(`${path} ${stat.size} ${stat.mtimeMs}\n`);
      }
    }
  };
  visit(dir);
  return hash.digest("hex");
}

/** Every file under `dir`, relative and sorted; symlinks are not followed. */
function treeFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? treeFiles(join(dir, entry.name), rel) : [rel];
    });
}

/** What a published tree must still hold to be used; the marker is not counted. */
function countTree(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const file of treeFiles(dir)) {
    if (file === RUNTIME_COMPLETE) continue;
    files += 1;
    bytes += lstatSync(join(dir, file)).size;
  }
  return { files, bytes };
}

/**
 * A published tree for `digest` that is still whole, if there is one. A tree
 * can lose files after it was published (the OS ages files out of a temp
 * directory), and a missing module would surface only inside a VM, so the
 * tree is counted against what its builder recorded before it is trusted.
 */
function publishedRuntime(cache: string, digest: string): string | undefined {
  return readdirSync(cache)
    .filter((name) => name === digest || name.startsWith(`${digest}.`))
    .sort()
    .map((name) => join(cache, name))
    .find(runtimeIsWhole);
}

function runtimeIsWhole(dir: string): boolean {
  try {
    if (!ownedAndClosed(dir)) return false;
    const recorded = JSON.parse(readFileSync(join(dir, RUNTIME_COMPLETE), "utf8")) as {
      files?: unknown;
      bytes?: unknown;
    };
    const actual = countTree(dir);
    return recorded.files === actual.files && recorded.bytes === actual.bytes;
  } catch {
    // No marker, an unreadable one, or a tree that vanished while counted.
    return false;
  }
}

/**
 * Gives a finished tree its digest's name. The rename is the publication: a
 * directory cannot be renamed onto one that has entries, so two runs building
 * the same digest at once cannot overwrite each other, and the loser uses the
 * winner's tree. A name held by a damaged tree is left to it.
 */
function publishRuntime(cache: string, digest: string, built: string): string {
  for (const name of [digest, `${digest}.${randomBytes(6).toString("hex")}`]) {
    const final = join(cache, name);
    try {
      renameSync(built, final);
      return final;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
    }
    if (runtimeIsWhole(final)) {
      rmSync(built, { recursive: true, force: true });
      return final;
    }
  }
  throw stagingOffense(
    `could not publish the staged session runtime under ${cache}: both names for ${digest} are held by damaged trees. Run \`attest prune\` and retry`,
    digest,
  );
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

/**
 * Derived from the installed tree, so the host's lockfile is the version
 * authority. The layout is npm-style nested (`closureLayout`): a flat copy of
 * a pnpm store collapses multi-version packages (Stagehand's closure carries
 * node-fetch 2 and 3).
 */
function stageGuestDependencies(
  destNodeModules: string,
  realBrowser: boolean,
  frameworkApi: boolean,
): void {
  // Bundled first: when no bundler can be loaded the browser dependencies
  // join the copied closure below, which is slower and otherwise the same.
  const browserBundled =
    realBrowser && guestBundleRequested() && bundleBrowserDependencies(destNodeModules);
  const closure = walkPackageClosure(
    guestDependencyEntries(realBrowser && !browserBundled, frameworkApi),
    closureEdgesOf,
    missingGuestDependency,
  );
  for (const { instance, dest } of closureLayout(closure)) {
    const target = join(destNodeModules, ...dest.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(instance.dir, target, {
      recursive: true,
      dereference: true,
      mode: CLONE_FILES,
      filter: (src) => !STRIPPED_SUFFIXES.some((suffix) => src.endsWith(suffix)),
    });
    // An npm layout can carry an inner node_modules; the layout decides which
    // versions sit where, and a parent is always placed before its children.
    rmSync(join(target, "node_modules"), { recursive: true, force: true });
    if (instance.name === "@browserbasehq/stagehand") {
      // The guest imports the ESM build only; the CJS twin and the packaged test
      // tree are about half the package's bytes. `force` keeps a layout change
      // from failing staging.
      rmSync(join(target, "dist", "cjs"), { recursive: true, force: true });
      rmSync(join(target, "dist", "esm", "tests"), { recursive: true, force: true });
    }
  }
}

function guestDependencyEntries(
  browser: boolean,
  frameworkApi: boolean,
): { name: string; dir: string }[] {
  return [
    ...GUEST_RUNTIME_DEPENDENCIES,
    ...(browser ? GUEST_BROWSER_RUNTIME_DEPENDENCIES : []),
    ...(frameworkApi ? GUEST_FRAMEWORK_API_DEPENDENCIES : []),
  ].map((name) => ({ name, dir: realpathSync(packageRoot(name)) }));
}

// An allowed optional is not optional at import time (see GUEST_CLOSURE_RULES).
function missingGuestDependency(edge: ClosureEdge, dependent: PackageInstance): AttestError {
  return stagingOffense(
    `guest runtime dependency "${edge.name}" (${edge.required ? "required" : "optionally declared"} by ${dependent.name}) is not installed, so the session could not import it. Reinstall dependencies (including optional ones) and retry.`,
    edge.name,
  );
}

/** Undefined when no bundler can be loaded on this host. */
function loadBundler(): typeof import("esbuild") | undefined {
  try {
    return require("esbuild") as typeof import("esbuild");
  } catch {
    return undefined;
  }
}

/**
 * The module {@link sessionRuntimePackages} is defined in, relative to the
 * runtime root. It finds the staged packages at `../node_modules/` from its
 * own file, so its code must stay one directory below the root.
 */
const PACKAGE_BINDING_MODULE_REL = "runtime/executor-package-binding.js";

/** Where the bundler puts code two entries share, relative to the runtime root. */
const RUNTIME_CHUNK_DIR = "runtime";

/**
 * Stages Attest's own runtime as a few bundled files in place of its ~370
 * modules, each of which the guest otherwise opens across the VM's file share
 * before the daemon can listen.
 *
 * Two entries, split rather than joined: the daemon, and the public entry an
 * executor package reaches through its `@sageox/attest` alias. Code both use
 * lands in shared chunks, so a package and the daemon still hold one instance
 * of every module (`instanceof MissingSessionResourceError` holds across
 * them), and the public entry's own imports (`yaml`, `@cucumber/*`) stay out
 * of a daemon boot that has no package. Every dynamic import keeps its own
 * chunk, so the browser code still loads only for a browser session.
 *
 * Third-party packages stay outside and resolve from the staged
 * `node_modules`, exactly as for the copied runtime.
 *
 * Returns false when no bundler can be loaded, so the caller copies the tree.
 */
function bundleRuntime(runtimeDir: string, dest: string): boolean {
  const esbuild = loadBundler();
  if (esbuild === undefined) return false;
  let outputs: Record<string, { inputs: Record<string, unknown> }>;
  try {
    outputs = esbuild.buildSync({
      // Keyed by output path: the daemon keeps the entry path the adapter
      // launches, and the root keeps the `index.js` the alias re-exports.
      entryPoints: {
        [GUEST_RUNTIME_ENTRY_REL.replace(/\.js$/, "")]: join(runtimeDir, GUEST_RUNTIME_ENTRY_REL),
        index: join(runtimeDir, "index.js"),
      },
      absWorkingDir: runtimeDir,
      // Absolute: a relative staging root would be read against the line above.
      outdir: resolve(dest),
      chunkNames: `${RUNTIME_CHUNK_DIR}/[name]-[hash]`,
      bundle: true,
      splitting: true,
      packages: "external",
      platform: "node",
      format: "esm",
      // The base image's Node line (scripts/attest-base/node-version.env).
      target: "node22",
      metafile: true,
      logLevel: "silent",
    }).metafile.outputs;
  } catch (err) {
    throw stagingOffense(
      `could not bundle the Attest session runtime: ${err instanceof Error ? err.message : String(err)}. remedy: set ${GUEST_BUNDLE_ENV}=off to stage it as copied files instead, and report this.`,
      runtimeDir,
    );
  }
  // Checked, not assumed: which file a module lands in is the bundler's
  // choice, and a move out of the chunk directory would make the daemon look
  // for executor packages in a directory that does not exist.
  for (const [output, { inputs }] of Object.entries(outputs)) {
    if (!(PACKAGE_BINDING_MODULE_REL in inputs)) continue;
    const rel = relative(resolve(dest), resolve(runtimeDir, output));
    if (dirname(rel) !== RUNTIME_CHUNK_DIR) {
      throw stagingOffense(
        `the bundled session runtime placed ${PACKAGE_BINDING_MODULE_REL} in ${rel}, outside ${RUNTIME_CHUNK_DIR}/, where it could not find the staged executor packages. remedy: set ${GUEST_BUNDLE_ENV}=off, and report this.`,
        rel,
      );
    }
  }
  return true;
}

/**
 * In an ESM bundle a bundled CommonJS module reaches Node's builtins through
 * `require`, which an ES module does not have.
 */
const BUNDLE_REQUIRE_BANNER =
  'import { createRequire as __attestCreateRequire } from "node:module";\nconst require = __attestCreateRequire(import.meta.url);';

/**
 * Stages each of {@link GUEST_BROWSER_RUNTIME_DEPENDENCIES} as one bundled ES
 * module under its own package name, built from the installed tree (so the
 * host's lockfile stays the version authority) and never published. The
 * copied closure is about 5,000 files: copying them dominated staging, and the
 * guest read each one across the VM's file share to import Stagehand.
 *
 * `zod` stays outside the bundle and is staged once as a package: the daemon
 * and Stagehand must share one copy, or neither recognises the other's
 * schemas. {@link GUEST_CLOSURE_RULES.excluded} stay outside for the reasons
 * given there.
 *
 * Returns false when no bundler can be loaded, so the caller copies the
 * closure instead. A bundler that loads and then fails is a refusal: falling
 * back silently would hide the slow path behind a run that still passes.
 */
function bundleBrowserDependencies(destNodeModules: string): boolean {
  const esbuild = loadBundler();
  if (esbuild === undefined) return false;
  // Resolved from this module, like `packageRoot`, so the bundle holds exactly
  // the versions the closure copy would have staged.
  const resolveDir = dirname(fileURLToPath(import.meta.url));
  const bundle = (name: string, source: string): void => {
    const target = join(destNodeModules, ...name.split("/"));
    mkdirSync(target, { recursive: true });
    try {
      esbuild.buildSync({
        stdin: { contents: source, resolveDir, loader: "js" },
        outfile: join(target, "index.mjs"),
        bundle: true,
        platform: "node",
        format: "esm",
        // The base image's Node line (scripts/attest-base/node-version.env).
        target: "node22",
        external: ["zod", ...GUEST_CLOSURE_RULES.excluded],
        banner: { js: BUNDLE_REQUIRE_BANNER },
        logLevel: "silent",
      });
    } catch (err) {
      throw stagingOffense(
        `could not bundle guest runtime dependency "${name}" for the session: ${err instanceof Error ? err.message : String(err)}. remedy: set ${GUEST_BUNDLE_ENV}=off to stage it as a copied package closure instead, and report this.`,
        name,
      );
    }
  };
  for (const name of GUEST_BROWSER_RUNTIME_DEPENDENCIES) {
    const subpaths = name === "@browserbasehq/stagehand" ? GUEST_STAGEHAND_SUBPATH_EXPORTS : {};
    const reexports = Object.entries(subpaths).map(([subpath, exported], index) => ({
      subpath,
      exported,
      alias: `__attest_${exported}_${index}`,
      file: `subpath-${index}.mjs`,
    }));
    bundle(
      name,
      [
        `export * from ${JSON.stringify(name)};`,
        ...reexports.map(
          (r) =>
            `export { ${r.exported} as ${r.alias} } from ${JSON.stringify(`${name}/${r.subpath}`)};`,
        ),
      ].join("\n"),
    );
    const target = join(destNodeModules, ...name.split("/"));
    for (const r of reexports) {
      writeFileSync(
        join(target, r.file),
        `export { ${r.alias} as ${r.exported} } from "./index.mjs";\n`,
      );
    }
    const installed = JSON.parse(
      readFileSync(join(realpathSync(packageRoot(name)), "package.json"), "utf8"),
    ) as { version?: string };
    writeFileSync(
      join(target, "package.json"),
      `${JSON.stringify(
        {
          name,
          // The installed version, so a guest stack trace still says which one.
          ...(installed.version !== undefined ? { version: installed.version } : {}),
          type: "module",
          exports: {
            ".": "./index.mjs",
            ...Object.fromEntries(reexports.map((r) => [`./${r.subpath}`, `./${r.file}`])),
          },
        },
        null,
        2,
      )}\n`,
    );
  }
  return true;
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
 * The framework an executor package imports is the runtime itself, never a
 * second copy: this alias re-exports the runtime's own root entry, so the
 * package and the daemon share one instance of every module (an
 * `instanceof MissingSessionResourceError` holds across them). Only the root
 * entry is exported; the adapter subpath is host-side.
 */
function stageFrameworkAlias(destNodeModules: string): void {
  const dir = join(destNodeModules, ...FRAMEWORK_PACKAGE.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: FRAMEWORK_PACKAGE,
        version: ATTEST_VERSION,
        type: "module",
        exports: { ".": "./index.js" },
      },
      null,
      2,
    )}\n`,
  );
  // node_modules/@sageox/attest/index.js → the runtime root's index.js.
  writeFileSync(join(dir, "index.js"), 'export * from "../../../index.js";\n');
}

/**
 * Writes each declared package's content at `node_modules/<name>/`. The
 * content crossed the adapter seam, so every name and path is checked before
 * it becomes a write, and a package may not land on anything the runtime
 * already stages: the daemon would version-check one tree and import another.
 */
function stageExecutorPackages(
  destNodeModules: string,
  packages: readonly ExecutorPackage[],
): void {
  stageFrameworkAlias(destNodeModules);
  const seen = new Set<string>();
  for (const pkg of packages) {
    if (!npmPackageNameSchema.safeParse(pkg.name).success || pkg.name === FRAMEWORK_PACKAGE) {
      throw stagingOffense(
        `executor package name ${JSON.stringify(pkg.name)} cannot be staged: it is not a package name, or it names the framework the session runtime already is`,
        pkg.name,
      );
    }
    const target = join(destNodeModules, ...pkg.name.split("/"));
    if (seen.has(pkg.name) || existsSync(target)) {
      throw stagingOffense(
        `executor package ${pkg.name} collides with ${seen.has(pkg.name) ? "another executor package of the same name" : "a package the session runtime stages for itself"}; rename or drop one of them`,
        pkg.name,
      );
    }
    seen.add(pkg.name);
    for (const file of pkg.files) {
      assertExecutorPackageFilePath(file.path);
      const dest = join(target, ...file.path.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(
        dest,
        file.content.kind === "text" ? file.content.text : file.content.bytes,
        file.executable === true ? { mode: 0o755 } : {},
      );
    }
    if (!existsSync(join(target, "package.json"))) {
      throw stagingOffense(
        `executor package ${pkg.name} arrived without its package.json, so the session could neither import nor version-check it`,
        pkg.name,
      );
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
    // Settled after the loop, once it is known whether any run is alive.
    if (entry.name === RUNTIME_CACHE_DIR) continue;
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
  // A live run's VMs mount published runtimes, and a run that has not staged
  // yet may be about to. With none alive nothing can be reading them. Not
  // counted in `removed`, which reports session staging trees.
  if (inUse === 0) {
    try {
      rmSync(join(base, RUNTIME_CACHE_DIR), { recursive: true, force: true });
    } catch {
      // Left for the operator to see, like a run root that would not go.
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
