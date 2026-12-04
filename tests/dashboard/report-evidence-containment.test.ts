import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildStaticReport,
  renderStaticReport,
  scenarioPagePath,
} from "../../src/dashboard/report-build.js";
import { must } from "../helpers/must.js";
import { stageSyntheticRun, syntheticInstanceId } from "../helpers/synthetic-run.js";

const CANARY = "SYNTHETIC-CANARY-NOT-A-REAL-SECRET";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "attest-report-containment-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("report evidence stays within the canonical run directory", () => {
  it.each([
    ["outside", false],
    ["run-root", false],
    ["inside", true],
    ["ordinary", true],
  ] as const)("scenario root at %s: evidence is readable = %s", (location, readable) => {
    const runDir = stageSyntheticRun(root, {
      runId: "run_containment",
      scenarios: 1,
      shotsPerScenario: 0,
      consoleLogsPerScenario: 1,
    });
    const instance = syntheticInstanceId(0);
    const scenarioRoot = join(runDir, "scenarios", instance);
    rmSync(scenarioRoot, { recursive: true });
    const target = {
      // A sibling sharing the run's name must not pass a string-prefix check.
      outside: `${runDir}-outside`,
      "run-root": runDir,
      inside: join(runDir, "evidence"),
      ordinary: scenarioRoot,
    }[location];
    mkdirSync(join(target, "tina", "web"), { recursive: true });
    writeFileSync(join(target, "tina", "web", "000-console.log"), CANARY);
    if (target !== scenarioRoot) symlinkSync(target, scenarioRoot, "dir");

    const rendered = renderStaticReport({ runDir });
    const counters = { inlined: 0, linked: 0 };
    const html = must(rendered.scenarioPages[0]).render(counters);
    const build = buildStaticReport({ runDir });
    const page = readFileSync(scenarioPagePath(dirname(build.path), instance), "utf8");
    for (const content of [html, page]) {
      if (readable) expect(content).toContain(CANARY);
      else expect(content).not.toContain(CANARY);
    }
    expect(counters.inlined).toBe(readable ? 1 : 0);
    expect(build.inlined).toBe(readable ? 1 : 0);
  });
});
