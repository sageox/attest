// The render faults are injected by mocking the page renderers, because the builder has no
// natural input that overflows them. The command runs in-process so the mock reaches it.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ runPage: false, scenarioPage: false }));

vi.mock("../../src/dashboard/run-page.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/dashboard/run-page.js")>();
  return {
    ...actual,
    renderRunPageHtml: (...args: Parameters<typeof actual.renderRunPageHtml>) => {
      if (fault.runPage) throw new RangeError("Invalid string length");
      return actual.renderRunPageHtml(...args);
    },
    renderScenarioPageHtml: (...args: Parameters<typeof actual.renderScenarioPageHtml>) => {
      if (fault.scenarioPage) throw new RangeError("Invalid string length");
      return actual.renderScenarioPageHtml(...args);
    },
  };
});

import { reportCommand } from "../../src/cli/commands.js";
import { stageSyntheticRun, syntheticInstanceId } from "../helpers/synthetic-run.js";

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "attest-report-errors-"));
  runDir = stageSyntheticRun(root, { runId: "run_errors", scenarios: 1, shotsPerScenario: 1 });
});

afterEach(() => {
  fault.runPage = false;
  fault.scenarioPage = false;
  rmSync(root, { recursive: true, force: true });
});

async function report(): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await reportCommand({
    cwd: root,
    run: runDir,
    vars: {},
    dryRun: false,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

describe("a report failure names its real culprit", () => {
  it("aRunPageRenderFaultIsReportedAsARenderFaultNeverAsACorruptRecord", async () => {
    fault.runPage = true;
    const result = await report();
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      `attest report: could not render the report for ${runDir}: Invalid string length\n`,
    );
    expect(result.stderr).not.toContain("not a valid run report");
  });

  it("aScenarioPageRenderFaultNamesTheScenarioAndStillPrintsTheSummary", async () => {
    fault.scenarioPage = true;
    const result = await report();
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      `attest report: could not render the page for scenario ${syntheticInstanceId(0)}, so the report under ${join(runDir, "report")} was not updated: Invalid string length`,
    );
    expect(result.stderr).not.toContain("could not be written");
    expect(result.stderr).not.toContain("not a valid run report");
    expect(result.stdout).toContain("scenarios 1/1 passed");
    expect(result.stdout).not.toMatch(/^html /m);
  });

  it("aRecordThatFailsItsParseIsStillReportedAsAnInvalidRunReport", async () => {
    const reportPath = join(runDir, "run-report.json");
    writeFileSync(reportPath, "{ truncated");
    const result = await report();
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`attest report: ${reportPath} is not a valid run report: `);
  });

  it("anUnfaultedRunRendersAndWritesBothPages", async () => {
    // Guard the guard: the mock passes through when no fault is armed, so the
    // cells above fail for the injected reason and no other.
    const result = await report();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`html ${join(runDir, "report", "index.html")}`);
  });
});
