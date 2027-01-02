import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MAX_INLINE_PAGE_BYTES,
  SCENARIO_PAGES_DIR_NAME,
  buildStaticReport,
  renderStaticReport,
  writeStaticReport,
} from "../../src/dashboard/report-build.js";
import { exportFrozenRun } from "../../src/index.js";
import {
  SHOT_DATA_URL_CHARS,
  SYNTHETIC_SHOT_BYTES,
  stageSyntheticRun,
  syntheticInstanceId,
} from "../helpers/synthetic-run.js";

const SCENARIOS = 50;
const SHOTS_PER_SCENARIO = 11;
const failing = (i: number): boolean => i % 10 === 0;

const V8_MAX_STRING_LENGTH = 2 ** 29 - 24;

// Depends on the scenario count alone, never on evidence size. A row is well
// under a kilobyte.
const RUN_PAGE_MAX_BYTES = 96 * 1024 + SCENARIOS * 2 * 1024;

function scenarioLinks(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)]
    .map((m) => m[1] as string)
    .filter((href) => href.startsWith(`${SCENARIO_PAGES_DIR_NAME}/`));
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function drawnShots(html: string): string[] {
  return [...html.matchAll(/<img class="screenshot[^"]*" loading="lazy" src="([^"]*)"/g)].map(
    (m) => m[1] as string,
  );
}

function filesUnder(dir: string): { paths: string[]; bytes: number } {
  const paths: string[] = [];
  let bytes = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    paths.push(path);
    bytes += statSync(path).size;
  }
  return { paths, bytes };
}

let root: string;
let runDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "attest-report-scale-"));
  if (!SCALE) return;
  runDir = stageSyntheticRun(root, {
    runId: "run_scale_fixture",
    scenarios: SCENARIOS,
    shotsPerScenario: SHOTS_PER_SCENARIO,
    failing,
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The full-scale cells write ~2.2 GB of temp HTML and copy ~825 MB of evidence,
// so they run only when ATTEST_SCALE_TESTS=1 (CI's "Report scale" step sets it).
const SCALE = process.env.ATTEST_SCALE_TESTS === "1";

describe.skipIf(!SCALE)(
  "a run whose screenshots, embedded, exceed V8's maximum string length (ATTEST_SCALE_TESTS=1)",
  () => {
    it("isReallyThatLarge: the fixture's screenshots as data URLs are over twice the old single-string budget", () => {
      // If the fixture shrank, the cells below would pass without reaching the size
      // that overflows a V8 string.
      expect(SCENARIOS * SHOTS_PER_SCENARIO * SHOT_DATA_URL_CHARS).toBeGreaterThan(
        2 * V8_MAX_STRING_LENGTH,
      );
    });

    it("buildsTheReportWithASmallRunPageThatLinksEveryScenarioPage", () => {
      const page = renderStaticReport({ runDir });
      const build = writeStaticReport(page);

      const index = readFileSync(build.path, "utf8");
      expect(statSync(build.path).size).toBeLessThan(RUN_PAGE_MAX_BYTES);
      expect(index).not.toContain("data:image/png");
      expect(build.scenarioCount).toBe(SCENARIOS);
      expect(build.passedCount).toBe(SCENARIOS - Math.ceil(SCENARIOS / 10));

      const links = scenarioLinks(index);
      expect(links).toHaveLength(SCENARIOS);
      expect(new Set(links).size).toBe(SCENARIOS);
      for (const href of links) {
        expect(statSync(resolve(dirname(build.path), decodeURIComponent(href))).isFile()).toBe(
          true,
        );
      }
      expect(index).toContain("scenario 0 saw the wrong page");

      expect(build.scenarioPages).toHaveLength(SCENARIOS);
      let detailChars = 0;
      for (const scenarioPage of build.scenarioPages) {
        const html = readFileSync(scenarioPage.path, "utf8");
        expect(drawnShots(html)).toHaveLength(SHOTS_PER_SCENARIO);
        detailChars += html.length;
      }
      expect(detailChars).toBeLessThan(SYNTHETIC_SHOT_BYTES);
      expect(build.linked).toBe(SCENARIOS * SHOTS_PER_SCENARIO);
    }, 600_000);

    it("exportsTheRunForPublicationWithEveryEntrypointResolving", async () => {
      const outDir = join(root, "export");
      const exported = await exportFrozenRun({ runDir, outDir });

      expect(exported.run.outcomes).toHaveLength(SCENARIOS);
      for (const outcome of exported.run.outcomes as Array<{ evidence_entrypoint?: string }>) {
        const entrypoint = outcome.evidence_entrypoint;
        expect(entrypoint).toBeDefined();
        expect(statSync(join(outDir, entrypoint ?? "")).isFile()).toBe(true);
      }
      const index = join(outDir, "report", "index.html");
      expect(statSync(index).size).toBeLessThan(RUN_PAGE_MAX_BYTES);
      expect(scenarioLinks(readFileSync(index, "utf8"))).toHaveLength(SCENARIOS);
    }, 600_000);
  },
);

describe("a screenshot costs a page one link, however many panels name it", () => {
  const target = (pagePath: string, ref: string): string =>
    resolve(dirname(pagePath), decodeURIComponent(ref));

  it("oneCaptureNamedByManyPanelsPutsItsBytesOnThePageZeroTimes", () => {
    const PANELS = 19;
    const dir = stageSyntheticRun(mkdtempSync(join(root, "reuse-")), {
      runId: "run_reuse_fixture",
      scenarios: 1,
      shotsPerScenario: PANELS,
      reuseOneShot: true,
    });
    const build = buildStaticReport({ runDir: dir });
    const pagePath = build.scenarioPages[0]?.path ?? "";
    const html = readFileSync(pagePath, "utf8");

    const shots = drawnShots(html);
    expect(shots).toHaveLength(PANELS);
    expect(new Set(shots).size).toBe(1);
    expect(statSync(target(pagePath, shots[0] ?? "")).size).toBe(SYNTHETIC_SHOT_BYTES);
    expect(html).not.toContain("data:");
    expect(html).not.toContain("base64");
    expect(html.length).toBeLessThan(SYNTHETIC_SHOT_BYTES / 10);
    expect(build.inlined).toBe(0);
    expect(build.linked).toBe(1);
  }, 120_000);

  it("aScenarioWithMoreCapturesThanAPageCouldEmbedStillDrawsEveryOne", () => {
    const shots = Math.floor(MAX_INLINE_PAGE_BYTES / SHOT_DATA_URL_CHARS) + 4;
    const dir = stageSyntheticRun(mkdtempSync(join(root, "many-")), {
      runId: "run_many_fixture",
      scenarios: 1,
      shotsPerScenario: shots,
    });
    const lastShot = join(
      dir,
      "scenarios",
      syntheticInstanceId(0),
      "tina",
      `web/${String(shots - 1).padStart(3, "0")}-capture.png`,
    );
    rmSync(lastShot);
    writeFileSync(lastShot, Buffer.alloc(SYNTHETIC_SHOT_BYTES, 0x20));
    const build = buildStaticReport({ runDir: dir });
    const pagePath = build.scenarioPages[0]?.path ?? "";
    const html = readFileSync(pagePath, "utf8");

    expect(drawnShots(html)).toHaveLength(shots - 1);
    expect(html).toContain("Screenshot not shown here — 1.4 MB · not a readable PNG.");
    expect(html).not.toContain("this page already embeds");
    expect(build.inlined).toBe(0);
    expect(build.linked).toBe(shots);
    expect(html.length).toBeLessThan(SYNTHETIC_SHOT_BYTES / 10);
    for (const ref of drawnShots(html)) expect(statSync(target(pagePath, ref)).isFile()).toBe(true);
  }, 120_000);

  it("anExportDrawsEveryScreenshotFromAFileTheExportHolds", async () => {
    const SCENARIOS_HERE = 3;
    const SHOTS_HERE = 4;
    const dir = stageSyntheticRun(mkdtempSync(join(root, "export-run-")), {
      runId: "run_export_fixture",
      scenarios: SCENARIOS_HERE,
      shotsPerScenario: SHOTS_HERE,
    });
    const outDir = join(mkdtempSync(join(root, "export-out-")), "export");
    await exportFrozenRun({ runDir: dir, outDir });
    const exportRoot = realpathSync(outDir);

    const pages = filesUnder(join(outDir, "report")).paths.filter((path) => path.endsWith(".html"));
    expect(pages).toHaveLength(SCENARIOS_HERE + 1);
    const drawn = new Set<string>();
    let images = 0;
    for (const pagePath of pages) {
      const html = readFileSync(pagePath, "utf8");
      expect(html).not.toContain("data:");
      for (const ref of drawnShots(html)) {
        images += 1;
        const file = realpathSync(target(pagePath, ref));
        expect(relative(exportRoot, file).startsWith(join("scenarios", ""))).toBe(true);
        expect(statSync(file).size).toBe(SYNTHETIC_SHOT_BYTES);
        drawn.add(file);
      }
    }
    const evidence = filesUnder(join(outDir, "scenarios"));
    expect(drawn).toEqual(new Set(evidence.paths.map((path) => realpathSync(path))));
    // Every shot is still drawn, and the synthetic ones are all the same picture.
    expect(images).toBeGreaterThanOrEqual(SCENARIOS_HERE * SHOTS_HERE);
    expect(evidence.bytes).toBe(SYNTHETIC_SHOT_BYTES);
    expect(filesUnder(outDir).bytes - evidence.bytes).toBeLessThan(SYNTHETIC_SHOT_BYTES / 4);
  }, 120_000);
});

describe("one scenario page embeds at most its inline budget of text", () => {
  it("aTextCaptureIsChargedItsRenderedSizeNotItsBytes", () => {
    // A 256 KB log of short lines renders ~85x larger than its bytes, so the page
    // budget charges the rendered worst case: one fits and the rest link.
    const dir = stageSyntheticRun(mkdtempSync(join(root, "text-budget-")), {
      runId: "run_text_budget_fixture",
      scenarios: 1,
      shotsPerScenario: 0,
      consoleLogsPerScenario: 3,
    });
    const build = buildStaticReport({ runDir: dir });
    const html = readFileSync(build.scenarioPages[0]?.path ?? "", "utf8");
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(2);
    expect(
      occurrences(html, "linked (this page already embeds its 32.0 MB of evidence)"),
    ).toBeGreaterThanOrEqual(2);
    expect(html.length).toBeLessThan(MAX_INLINE_PAGE_BYTES);
  }, 120_000);
});
