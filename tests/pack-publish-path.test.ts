import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PUBLISH_DASHBOARD_OUTDIR,
  PUBLISH_FILES_ENTRIES,
  PUBLISH_PREPACK_COMMAND,
  STAGED_VERBATIM_PATHS,
  ignoreFilesUnder,
} from "./helpers/npm-pack.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// packTarball rebuilds into a staging tree instead of running `prepack`, so no
// test executes the real publish path. Each case pins one assumption that
// reimplementation makes. Kept out of pack.test.ts because packTarball refuses
// on drift inside that file's `beforeAll`; here the failure names the field.
describe("pack guard: the stage still mirrors what npm publish would do", () => {
  const manifest = z
    .object({
      files: z.array(z.string()),
      scripts: z.object({ prepack: z.string() }),
    })
    .parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")));

  it("prepackIsStillTheExactCommandTheStageReimplements", () => {
    expect(manifest.scripts.prepack).toBe(PUBLISH_PREPACK_COMMAND);
  });

  it("prepackStillBundlesTheDashboardIntoTheTreeFilesShips", () => {
    // The step must target a path under `dist`: the script's default output
    // (`src/dashboard/spa/dist`) is not in `files`, so the bundle would build
    // locally and be absent from the tarball.
    expect(manifest.scripts.prepack).toContain("src/dashboard/spa/build.mjs");
    expect(manifest.scripts.prepack).toContain(`--outdir ${PUBLISH_DASHBOARD_OUTDIR}`);
    expect(PUBLISH_DASHBOARD_OUTDIR.startsWith("dist/")).toBe(true);
    expect(manifest.files).toContain("dist");
  });

  it("buildAndPrepackStayTheSameCommandSoAMaintainerBuildsWhatAConsumerInstalls", () => {
    // `pnpm build` is what maintainers and `pretest` run; if it differs from
    // prepack, the bundle can exist locally and be missing from the tarball.
    const scripts = z
      .object({ scripts: z.object({ build: z.string(), prepack: z.string() }) })
      .parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))).scripts;
    expect(scripts.build).toBe(scripts.prepack);
  });

  it("filesIsStillTheInclusionSetTheStageReproduces", () => {
    // A `!`-prefixed entry names nothing to copy: npm applies it inside the
    // stage as it does on publish.
    expect(manifest.files).toEqual(PUBLISH_FILES_ENTRIES);
    expect([...STAGED_VERBATIM_PATHS].sort()).toEqual(
      ["package.json", ...manifest.files.filter((f) => f !== "dist" && !f.startsWith("!"))].sort(),
    );
  });

  it("prepackStillEmitsWhereTheFilesAllowlistExpectsIt", () => {
    // `--showConfig` gives the outDir resolved after tsconfig.build.json
    // extends tsconfig.json; reading either file alone can miss an override.
    const resolved = z
      .object({ compilerOptions: z.object({ outDir: z.string() }) })
      .parse(
        JSON.parse(
          execFileSync(
            join(repoRoot, "node_modules", ".bin", "tsc"),
            ["-p", join(repoRoot, "tsconfig.build.json"), "--showConfig"],
            { encoding: "utf8" },
          ),
        ),
      );
    expect(resolved.compilerOptions.outDir).toBe("./dist");
  }, 60_000);

  it("noIgnoreFileSubtractsPathsTheStageKeeps", () => {
    // The root `.gitignore`'s `dist/` does not count: a `files` entry outranks
    // it in npm's packlist.
    expect(existsSync(join(repoRoot, ".npmignore"))).toBe(false);
    const inspected: string[] = [];
    for (const entry of manifest.files) {
      const path = join(repoRoot, entry);
      if (!existsSync(path) || !statSync(path).isDirectory()) continue;
      inspected.push(entry);
      expect(ignoreFilesUnder(path)).toEqual([]);
    }
    // An absent directory would skip its iteration and pass without checking
    // anything, so assert what was walked.
    expect(inspected).toEqual(["dist", "skills", "scripts/attest-base"]);
  });
});
