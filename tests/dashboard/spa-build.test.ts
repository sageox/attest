// Runs the real build script, which writes `src/dashboard/spa/dist`
// (gitignored), the same output as `pnpm dashboard:build`.

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SCENARIO_INLINE_CSS } from "../../src/dashboard/scenario-view.js";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const DIST = path.join(repoRoot, "src", "dashboard", "spa", "dist");

let builtIndexHtml = "";
const staged: string[] = [];

afterAll(() => {
  for (const dir of staged) rmSync(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  await run("node", [path.join("src", "dashboard", "spa", "build.mjs")], {
    cwd: repoRoot,
    // execFile rejects on a non-zero exit, so a script that throws fails here.
    timeout: 120_000,
  });
  builtIndexHtml = readFileSync(path.join(DIST, "index.html"), "utf8");
}, 130_000);

function referencedAssets(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1] as string)
    .filter((ref) => !/^[a-z]+:|^\/\//i.test(ref));
}

describe("the shipped dashboard build produces the page it advertises", () => {
  it("everyAssetTheBuiltIndexHtmlReferencesIsAnEmittedNonEmptyFile", () => {
    const refs = referencedAssets(builtIndexHtml);
    // An index.html that referenced nothing would pass a loop over an empty list.
    expect(refs.sort()).toEqual(["./bundle.js", "./scenario.css", "./style.css"]);
    for (const ref of refs) {
      const file = path.join(DIST, ref);
      expect(
        statSync(file, { throwIfNoEntry: false })?.size ?? 0,
        `${ref} is missing or empty`,
      ).toBeGreaterThan(0);
    }
  });

  it("theExtractedScenarioCssIsTheSharedStylesheetNotAnEmptyMatch", () => {
    const scenarioCss = readFileSync(path.join(DIST, "scenario.css"), "utf8");
    for (const cls of [".gherkin-list", ".checks", ".alert", ".badge.pass"]) {
      expect(scenarioCss, `scenario.css lost the ${cls} block`).toContain(cls);
    }
    expect(scenarioCss).toBe(SCENARIO_INLINE_CSS);
  });

  it("aRelativeOutdirLandsInTheInvokersTreeWhichIsWhereThePackedTarballExpectsIt", async () => {
    // `prepack` invokes the script with a relative `--outdir`, resolved against
    // the invoking cwd. Resolving it against the script instead would bury the
    // bundle under `src/dashboard/spa/dist` and publish a tarball with no dashboard.
    const stage = mkdtempSync(path.join(tmpdir(), "attest-spa-outdir-"));
    staged.push(stage);
    const relative = path.join("dist", "dashboard", "spa");
    const built = await run(
      "node",
      [path.join(repoRoot, "src", "dashboard", "spa", "build.mjs"), "--outdir", relative],
      {
        cwd: stage,
        timeout: 120_000,
      },
    );
    // `npm pack --json` runs this build as prepack and prints its JSON on the
    // same stdout, so one progress line here makes that output unparseable.
    expect(built.stdout).toBe("");

    for (const name of ["bundle.js", "index.html", "style.css", "scenario.css"]) {
      expect(
        statSync(path.join(stage, relative, name), { throwIfNoEntry: false })?.size ?? 0,
        `${name} did not land under the invoking cwd`,
      ).toBeGreaterThan(0);
    }
    // A dangling source map link would make every DevTools session request a 404.
    expect(
      statSync(path.join(stage, relative, "bundle.js.map"), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(readFileSync(path.join(stage, relative, "bundle.js"), "utf8")).not.toContain(
      "sourceMappingURL",
    );
    expect(
      statSync(path.join(repoRoot, "src", "dashboard", "spa", "dist", "dashboard"), {
        throwIfNoEntry: false,
      }),
    ).toBeUndefined();
  }, 130_000);

  it("aDestructiveOutdirIsRefusedBeforeTheCleanRebuildDeletesTheCallersTree", async () => {
    // The script deletes whatever `--outdir` resolves to, and an empty string (an
    // unset shell variable) resolves to the invoking cwd.
    for (const value of ["", ".", path.join("..", "..")]) {
      const stage = mkdtempSync(path.join(tmpdir(), "attest-spa-outdir-guard-"));
      staged.push(stage);
      // The cwd is nested two levels inside the stage so `../..` stays inside this
      // test's mkdtemp. Directly under the stage it would be the shared OS tmpdir,
      // and a guard regression would delete it.
      const cwd = path.join(stage, "a", "b", "work");
      mkdirSync(cwd, { recursive: true });
      const sentinel = path.join(cwd, "please-do-not-delete-me.txt");
      writeFileSync(sentinel, "the caller's working tree\n");

      await expect(
        run(
          "node",
          [path.join(repoRoot, "src", "dashboard", "spa", "build.mjs"), "--outdir", value],
          {
            cwd,
            timeout: 120_000,
          },
        ),
        `--outdir ${JSON.stringify(value)} was accepted`,
      ).rejects.toThrow();

      expect(
        statSync(sentinel, { throwIfNoEntry: false })?.size ?? 0,
        `--outdir ${JSON.stringify(value)} deleted the invoking tree`,
      ).toBeGreaterThan(0);
    }
  }, 130_000);

  it("theBundleIsTheSpaEntrypointsOwnModuleGraph", () => {
    const bundle = readFileSync(path.join(DIST, "bundle.js"), "utf8");
    // String literals survive minification. These come from main.ts, the reducer
    // and the view-model adapter.
    expect(bundle).toContain("/v1/events?since=");
    expect(bundle).toContain("/v1/sessions");
    expect(bundle).toContain("No sessions yet.");
  });
});

describe("third-party notices in bundle.js", () => {
  const notices = (): Promise<{
    BUNDLED_PACKAGES: string[];
    assertBundledPackagesAttributed: (metafile: { inputs: Record<string, unknown> }) => void;
  }> => import(path.join(repoRoot, "src", "dashboard", "spa", "bundle-notices.mjs"));

  it("opens with the full license of every bundled package", () => {
    const bundle = readFileSync(path.join(DIST, "bundle.js"), "utf8");
    const header = bundle.slice(0, bundle.indexOf("*/"));
    const zodRoot = path.dirname(createRequire(import.meta.url).resolve("zod/package.json"));
    const zodLicense = readFileSync(path.join(zodRoot, "LICENSE"), "utf8").trim();
    expect(header.startsWith("/*! Third-party code bundled into this file:")).toBe(true);
    expect(header).toContain(zodLicense);
  });

  it("refuses a bundled package that has no notice, wherever pnpm stored it", async () => {
    const { assertBundledPackagesAttributed } = await notices();
    const attributed = {
      inputs: {
        "node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/core/core.js": {},
        "src/dashboard/spa/main.ts": {},
      },
    };
    expect(() => assertBundledPackagesAttributed(attributed)).not.toThrow();
    for (const input of [
      "node_modules/.pnpm/left-pad@1.3.0/node_modules/left-pad/index.js",
      "node_modules/@scope/widget/dist/index.js",
      "node_modules/zod/node_modules/nested-dep/index.js",
    ]) {
      expect(
        () => assertBundledPackagesAttributed({ inputs: { ...attributed.inputs, [input]: {} } }),
        input,
      ).toThrow(/with no license notice/);
    }
  });
});
