import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { z } from "zod";

// Entries are strict; the surrounding record is not, because npm adds
// record-level metadata across versions.
const PackEntrySchema = z.strictObject({
  path: z.string(),
  size: z.number(),
  mode: z.number(),
});

const PackManifestSchema = z
  .array(
    z.object({
      filename: z.string(),
      files: z.array(PackEntrySchema),
    }),
  )
  .length(1);

export interface PackResult {
  filename: string;
  paths: string[];
  /** Tarball mode bits per path: the executable bit on `scripts/attest-base/`
   *  has to survive packaging. */
  modes: Record<string, number>;
}

// packTarball does not run `npm pack` in the repo; it rebuilds into a stage.
// The constants below pin what that assumes about the real publish path, and
// assertStageMatchesPublishPath fails when package.json drifts from them.

// esbuild is a devDependency, so the SPA bundle is built at pack time and
// shipped in the tarball.
export const PUBLISH_DASHBOARD_OUTDIR = "dist/dashboard/spa";
export const PUBLISH_PREPACK_COMMAND = `tsc -p tsconfig.build.json && node src/dashboard/spa/build.mjs --outdir ${PUBLISH_DASHBOARD_OUTDIR}`;

// Must deep-equal package.json `files`.
export const PUBLISH_FILES_ENTRIES = [
  "dist",
  "skills",
  "scripts/attest-base",
  // The stage copies the directory whole and lets npm apply the negation.
  "!scripts/attest-base/README.md",
  "README.md",
  "LICENSE",
];

// The non-`dist` `files` entries plus package.json, which npm always ships.
export const STAGED_VERBATIM_PATHS = [
  "package.json",
  "README.md",
  "LICENSE",
  "skills",
  "scripts/attest-base",
];

const PackagePublishFieldsSchema = z.object({
  files: z.array(z.string()),
  scripts: z.object({ prepack: z.string() }),
  // npm ships the named deps' installed trees inside the tarball; the stage has
  // no node_modules, so it could not reproduce that.
  bundleDependencies: z.unknown().optional(),
  bundledDependencies: z.unknown().optional(),
});

function fail(message: string): never {
  throw new Error(
    `packTarball reimplements the publish path, and that reimplementation has drifted: ${message}. Update tests/helpers/npm-pack.ts to match package.json, or revert the package change.`,
  );
}

// npm honours `.npmignore` (or `.gitignore` as its fallback) inside a packed
// directory. The stage does not model them, so their existence is drift.
export function ignoreFilesUnder(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === ".npmignore" || entry.name === ".gitignore") found.push(path);
    }
  };
  walk(dir);
  return found;
}

export function assertStageMatchesPublishPath(cwd: string): void {
  const manifest = PackagePublishFieldsSchema.parse(
    JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")),
  );
  if (manifest.scripts.prepack !== PUBLISH_PREPACK_COMMAND) {
    fail(
      `package.json scripts.prepack is "${manifest.scripts.prepack}", but the stage runs "${PUBLISH_PREPACK_COMMAND}"`,
    );
  }
  if (JSON.stringify(manifest.files) !== JSON.stringify(PUBLISH_FILES_ENTRIES)) {
    fail(
      `package.json files is ${JSON.stringify(manifest.files)}, but the stage reproduces ${JSON.stringify(PUBLISH_FILES_ENTRIES)}`,
    );
  }
  if (manifest.bundleDependencies !== undefined || manifest.bundledDependencies !== undefined) {
    fail("package.json declares bundled dependencies, which the stage's empty node_modules omits");
  }
  if (existsSync(join(cwd, ".npmignore"))) {
    fail(".npmignore exists at the package root, and the stage applies no exclusions");
  }
  const nested = manifest.files
    .flatMap((entry) => ignoreFilesUnder(join(cwd, entry)))
    .map((path) => relative(cwd, path));
  if (nested.length > 0) {
    fail(
      `ignore files inside packed directories (${nested.join(", ")}) exclude paths the stage keeps`,
    );
  }
}

// Serializes concurrent packs across test workers.
const LOCK_DIR = join(tmpdir(), "attest-packtarball.lock");
// A lock held longer than this is treated as abandoned by a killed worker:
// above a cold build and pack, below the callers' test timeouts.
const LOCK_STALE_MS = 240_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withBuildLock<T>(fn: () => T): T {
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      break;
    } catch (e) {
      // Only EEXIST means another worker holds the lock; any other failure
      // would otherwise retry forever.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(LOCK_DIR).mtimeMs > LOCK_STALE_MS) {
          rmSync(LOCK_DIR, { recursive: true, force: true });
        }
      } catch {
        // Lock vanished between mkdir and stat — the next mkdir retries cleanly.
      }
      sleepSync(100);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

const CachedPackResultSchema = z.strictObject({
  filename: z.string(),
  paths: z.array(z.string()),
  modes: z.record(z.string(), z.number()),
});

export interface PackTarballOptions {
  /** Force a fresh staged build and pack instead of reading the run-scoped cache.
   *  Still populates the cache so subsequent callers in the same run can reuse it. */
  bypassCache?: boolean;
}

// Packs a fresh build of current src, not whatever `dist/` holds. When Vitest's
// run-scoped cache dir is set, the first caller builds and packs once and later
// callers in the same run reuse the exact tarball and manifest unless they
// explicitly bypass the cache to assert on the build itself.
export function packTarball(
  cwd: string,
  destDir: string,
  options?: PackTarballOptions,
): PackResult {
  return withBuildLock(() => {
    const cacheRoot = process.env.ATTEST_PACK_CACHE_DIR;
    if (cacheRoot && existsSync(cacheRoot)) {
      const key = createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16);
      const entryDir = join(cacheRoot, key);
      const manifestPath = join(entryDir, "result.json");
      if (!options?.bypassCache && existsSync(manifestPath)) {
        const cached = CachedPackResultSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
        const cachedTarball = join(entryDir, cached.filename);
        if (existsSync(cachedTarball)) {
          copyFileSync(cachedTarball, join(destDir, cached.filename));
          return cached;
        }
      }
      const result = packTarballLocked(cwd, destDir);
      mkdirSync(entryDir, { recursive: true });
      copyFileSync(join(destDir, result.filename), join(entryDir, result.filename));
      writeFileSync(manifestPath, JSON.stringify(result));
      return result;
    }
    return packTarballLocked(cwd, destDir);
  });
}

// Builds into a staging copy, never the repo's `dist/`: other suites run
// `node dist/cli.js` in parallel and would import half-written modules.
// `--ignore-scripts` keeps `npm pack` from re-running prepack inside the stage.
function packTarballLocked(cwd: string, destDir: string): PackResult {
  assertStageMatchesPublishPath(cwd);
  const stage = mkdtempSync(join(tmpdir(), "attest-pack-stage-"));
  try {
    // tsc is invoked directly, as prepack does: a release host may have no pnpm.
    execFileSync(join(cwd, "node_modules", ".bin", "tsc"), [
      "-p",
      join(cwd, "tsconfig.build.json"),
      "--outDir",
      join(stage, "dist"),
    ]);
    execFileSync(
      process.execPath,
      [
        join(cwd, "src", "dashboard", "spa", "build.mjs"),
        "--outdir",
        join(stage, ...PUBLISH_DASHBOARD_OUTDIR.split("/")),
      ],
      { cwd },
    );
    // cpSync preserves mode: the executable bit on the base-image recipe has to
    // survive.
    for (const name of STAGED_VERBATIM_PATHS) {
      const dest = join(stage, name);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(join(cwd, name), dest, { recursive: true });
    }
    return packStagedTarball(stage, destDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function packStagedTarball(cwd: string, destDir: string): PackResult {
  const out = execFileSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", destDir],
    {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  // npm can print a lifecycle banner on stdout ahead of the JSON; parse from
  // the first `[`.
  const manifest = PackManifestSchema.parse(JSON.parse(out.slice(out.indexOf("["))));
  return {
    filename: manifest[0].filename,
    paths: manifest[0].files.map((f) => f.path),
    modes: Object.fromEntries(manifest[0].files.map((f) => [f.path, f.mode])),
  };
}
