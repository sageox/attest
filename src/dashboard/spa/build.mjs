// Kept as a plain `.mjs` so the build runs in any supported Node.js without a
// TypeScript runner.
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";
import { assertBundledPackagesAttributed, licenseBanner } from "./bundle-notices.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// `prepack` passes `--outdir dist/dashboard/spa` so the bundle lands in the
// published tree; the default is the repo-local dev output.
function outdirFromArgv() {
  const at = process.argv.indexOf("--outdir");
  if (at < 0) return path.join(HERE, "dist");
  const value = process.argv[at + 1];
  // `--outdir "$OUT"` with `OUT` unset passes "", which resolves to the cwd,
  // and `main()` deletes the outdir recursively.
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error("dashboard build: --outdir needs a directory argument");
  }
  // Resolved against the invoking cwd, not this file.
  const resolved = path.resolve(process.cwd(), value);
  // `.` and `../..` resolve to the cwd or an ancestor, which the clean-rebuild
  // `rm` would delete.
  const cwd = process.cwd();
  if (resolved === cwd || cwd.startsWith(resolved + path.sep)) {
    throw new Error(
      `dashboard build: refusing --outdir ${value} — it resolves to ${resolved}, which is (or contains) the current directory, and the build starts by deleting it`,
    );
  }
  return resolved;
}

const DIST = outdirFromArgv();
const ENTRY = path.join(HERE, "main.ts");
// The shared scenario CSS is extracted from the source by regex, not imported,
// so the build needs no TS toolchain.
const SHARED_VIEW_TS = path.join(HERE, "..", "scenario-view.ts");

const watch = process.argv.includes("--watch");

async function extractScenarioCss() {
  const src = await readFile(SHARED_VIEW_TS, "utf8");
  const m = /SCENARIO_INLINE_CSS\s*=\s*`([\s\S]*?)`\.trim\(\);/.exec(src);
  if (!m) {
    throw new Error(
      `dashboard build: failed to extract SCENARIO_INLINE_CSS from ${SHARED_VIEW_TS} — has the constant been renamed?`,
    );
  }
  return m[1].trim();
}

async function copyStatic() {
  await copyFile(path.join(HERE, "index.html"), path.join(DIST, "index.html"));
  await copyFile(path.join(HERE, "style.css"), path.join(DIST, "style.css"));
  const scenarioCss = await extractScenarioCss();
  await writeFile(path.join(DIST, "scenario.css"), scenarioCss);
}

async function main() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  // sourcemap under --watch only: the map embeds the source of every bundled
  // npm package and is over three times the size of bundle.js.
  /** @type {import("esbuild").BuildOptions} */
  const options = {
    entryPoints: [ENTRY],
    bundle: true,
    format: "esm",
    target: "es2022",
    sourcemap: watch,
    minify: true,
    outfile: path.join(DIST, "bundle.js"),
    logLevel: watch ? "silent" : "info",
    tsconfig: path.join(HERE, "tsconfig.json"),
    // Uncapped so CI prints every error, not the first six.
    logLimit: 0,
    banner: { js: await licenseBanner() },
    metafile: true,
  };

  if (watch) {
    const ctx = await esbuild.context(options);
    await copyStatic();
    await ctx.watch();
    process.stderr.write(`dashboard: watching ${ENTRY}\n`);
    // esbuild watches only its own graph, and nothing imports the HTML/CSS.
    const { watch: fsWatch } = await import("node:fs");
    for (const file of ["index.html", "style.css"]) {
      const fullPath = path.join(HERE, file);
      fsWatch(fullPath, { persistent: true }, () => {
        copyFile(fullPath, path.join(DIST, file)).catch((e) => {
          process.stderr.write(`dashboard: copy ${file} failed: ${e}\n`);
        });
      });
    }
    fsWatch(SHARED_VIEW_TS, { persistent: true }, () => {
      extractScenarioCss()
        .then((css) => writeFile(path.join(DIST, "scenario.css"), css))
        .catch((e) => {
          process.stderr.write(`dashboard: scenario.css refresh failed: ${e}\n`);
        });
    });
    return;
  }

  const result = await esbuild.build(options);
  assertBundledPackagesAttributed(result.metafile);
  await copyStatic();
  // stderr, not stdout: prepack runs this build, and `npm pack --json` prints
  // its JSON on the same stdout, so a line here makes that output unparseable.
  process.stderr.write(`dashboard: built ${path.relative(HERE, DIST)}/\n`);
}

main().catch((e) => {
  process.stderr.write(`dashboard build failed: ${e?.stack ?? e}\n`);
  process.exit(1);
});
