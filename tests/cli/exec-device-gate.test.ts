import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baselineCommand, compileCommand, execCommand } from "../../src/cli/commands.js";
import { execSummarySchema } from "../../src/cli/exec-summary.js";
import { parseRunReport } from "../../src/contracts/report.js";
import { BASELINE_FILENAME } from "../../src/devices/baseline.js";

// In-process exec over a staged copy of the web fixture whose backend is a
// stand-in that reports a real browser and answers each device's controls
// (the spawned-CLI tests cannot: the fixture backend only simulates).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const webFixture = fileURLToPath(new URL("../fixtures/cli-web-app/", import.meta.url));

// desktop shows Export and uses it; phone shows a Reason field nothing uses.
const APP = `
import { createAttestApp, defineSurface } from "@sageox/attest";
import { webExecutor } from "./executors/web.js";

const SAVE = { page: "/", container: "main", role: "button", name: "Save" };
const EXPORT = { page: "/", container: "main", role: "button", name: "Export" };
const REASON = { page: "/", container: "form /delete", role: "textbox", name: "Reason" };

function envelope(device) {
  const controls =
    device === "desktop"
      ? { device, offered: [SAVE, EXPORT], used: [{ ...EXPORT, via: "click" }], sent: [] }
      : { device, offered: [SAVE, REASON], used: [{ ...SAVE, via: "click" }], sent: [] };
  return {
    version: 1,
    status: "completed",
    data: { opened: true },
    diagnostics: [],
    evidence: [],
    llm: [],
    subActions: [
      {
        seq: 1, executor: "web", kind: "act", label: "open", status: "completed",
        durationMs: 1, failureMessage: null, cacheStatus: null, llm: null, evidence: [], controls,
      },
    ],
    timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
  };
}

const provider = {
  name: "device-gate-stand-in",
  capabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: true },
  async provision(spec) {
    const client = {
      sessionId: spec.sessionId,
      health: () => ({ sessionId: spec.sessionId, status: "ok", executorCount: 0, verbCount: 0, browser: { mode: "real" } }),
      inventory: () => [],
      invoke: async () => envelope(spec.device),
      artifacts: () => [],
      readArtifact: async () => { throw new Error("no artifacts"); },
      prepareForCollection: async () => ({ diagnostics: [] }),
      dispose: async () => {},
    };
    return { client, teardown: async () => {} };
  },
};

const app = createAttestApp({
  project: {
    name: "device-gate-fixture",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: ["@wip"],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
});
app.useSessionProvider(provider);
const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(webExecutor);
export default app;
`;

const FEATURE = `Feature: Browse

  @smoke
  Scenario: Casey opens the home page
    When Casey opens the home page
`;

let stageRoot: string;
beforeEach(() => {
  stageRoot = mkdtempSync(join(tmpdir(), "attest-device-gate-"));
});
afterEach(() => {
  rmSync(stageRoot, { recursive: true, force: true });
});

async function stage(): Promise<string> {
  const dir = join(stageRoot, "project");
  cpSync(webFixture, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  writeFileSync(join(dir, "attest.server.ts"), APP);
  // `browser.runOn` is declared on the executor: an override may only change declared keys.
  const executor = join(dir, "executors", "web.ts");
  writeFileSync(
    executor,
    readFileSync(executor, "utf8").replace(
      "defaults: { ...(declaredModel ? { model: declaredModel } : {}) },",
      'defaults: { browser: { runOn: ["desktop", "phone"] } },',
    ),
  );
  writeFileSync(join(dir, "acceptance", "features", "browse.feature"), FEATURE);
  const errors: string[] = [];
  const code = await compileCommand({
    cwd: dir,
    vars: {},
    dryRun: false,
    stdout: () => {},
    stderr: (text) => errors.push(text),
  });
  if (code !== 0) throw new Error(`compile failed: ${errors.join("")}`);
  return dir;
}

async function exec(dir: string, extra: { tags?: string[]; runLabels?: { device: string } } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await execCommand({
    cwd: dir,
    vars: {},
    dryRun: false,
    json: true,
    quiet: true,
    serve: false,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...extra,
  });
  const json = out.join("").trim().split("\n").at(-1) ?? "";
  const summary = json.startsWith("{") ? execSummarySchema.parse(JSON.parse(json)) : undefined;
  const reportPath = summary?.reportPath;
  const report =
    reportPath !== undefined && existsSync(reportPath)
      ? parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")))
      : undefined;
  return { code, summary, report, stderr: err.join(""), stdout: out.join("") };
}

const baselineFile = (dir: string): string => join(dir, "acceptance", BASELINE_FILENAME);
const PHONE_REASON = {
  device: "phone",
  page: "/",
  container: "form /delete",
  role: "textbox",
  name: "Reason",
};
const desktopExport = {
  ...PHONE_REASON,
  device: "desktop",
  container: "main",
  role: "button",
  name: "Export",
};

describe("exec judges the devices of a full run", () => {
  // Red-first risk 8: a judged run that finds a gap is a failed run.
  it("failsAFullRunWithAnUncoveredControlAndExitsFour", async () => {
    const dir = await stage();
    const { code, summary, report, stderr } = await exec(dir);
    expect(code).toBe(4);
    expect(summary?.finalizeStatus).toBe("failed");
    expect(summary?.exitCode).toBe(4);
    expect(summary?.counts).toEqual({ passed: 2, failed: 0, unknown: 0, skipped: 0 });
    expect(summary?.devices).toEqual({
      names: ["desktop", "phone"],
      uniform: 0,
      splits: 1,
      incomparable: 0,
      gate: { status: "failed", uncovered: 1, baselined: 0, stale: 0 },
    });
    expect(report?.devices?.gate).toMatchObject({
      status: "failed",
      uncovered: [{ ...PHONE_REASON, lackingOn: ["desktop"], baselined: false }],
      baseline: null,
    });
    expect(report?.diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["error", "attest.device.uncovered-control"],
    ]);
    // Under --json every human line is on stderr.
    expect(stderr).toContain("devices desktop, phone · 0 uniform · 1 split · 0 incomparable");
    expect(stderr).toContain("device gate: failed · 1 uncovered · 0 stale");
  });

  it("onlyWarnsOnTheSameRunNarrowedByATag", async () => {
    const dir = await stage();
    const { code, summary, report } = await exec(dir, { tags: ["smoke"] });
    expect(code).toBe(0);
    expect(summary?.finalizeStatus).toBe("passed");
    expect(report?.devices?.gate).toMatchObject({
      status: "not-judged",
      reason: "filtered",
      uncovered: [{ ...PHONE_REASON, baselined: false }],
    });
    expect(report?.diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["warning", "attest.device.uncovered-control"],
    ]);
  });

  it("passesWhenTheGapIsBaselinedAndNamesTheFileInTheGate", async () => {
    const dir = await stage();
    writeFileSync(
      baselineFile(dir),
      `${JSON.stringify({ version: 1, uncovered: [PHONE_REASON] }, null, 2)}\n`,
    );
    const { code, report } = await exec(dir);
    expect(code).toBe(0);
    expect(report?.devices?.gate).toMatchObject({
      status: "passed",
      uncovered: [{ ...PHONE_REASON, baselined: true }],
      baseline: `acceptance/${BASELINE_FILENAME}`,
    });
  });

  it("failsAJudgedRunOnAStaleBaselineEntry", async () => {
    const dir = await stage();
    const stale = { ...desktopExport, name: "Gone" };
    writeFileSync(
      baselineFile(dir),
      `${JSON.stringify({ version: 1, uncovered: [stale, PHONE_REASON] }, null, 2)}\n`,
    );
    const { code, report } = await exec(dir);
    expect(code).toBe(4);
    expect(report?.devices?.gate).toMatchObject({ status: "failed", stale: [stale] });
    expect(report?.diagnostics.map((d) => d.code)).toEqual(["attest.device.baseline-stale"]);
  });

  // Its export would refuse the label, after every scenario had already run.
  it("refusesARunDeviceBeforeAnySessionStarts", async () => {
    const dir = await stage();
    const { code, summary, stderr } = await exec(dir, { runLabels: { device: "linux" } });
    expect(code).toBe(2);
    expect(summary).toBeUndefined();
    expect(stderr).toContain("drop --run-device");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("refusesAMalformedBaselineBeforeAnySessionStarts", async () => {
    const dir = await stage();
    writeFileSync(baselineFile(dir), JSON.stringify({ version: 1, uncovered: [], extra: 1 }));
    const { code, summary, stderr } = await exec(dir);
    expect(code).toBe(2);
    expect(summary).toBeUndefined();
    expect(stderr).toContain(BASELINE_FILENAME);
  });
});

describe("attest baseline", () => {
  async function baseline(dir: string, run: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await baselineCommand({
      cwd: dir,
      run,
      vars: {},
      dryRun: false,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  }
  const read = (dir: string) => JSON.parse(readFileSync(baselineFile(dir), "utf8"));

  it("adoptsEveryGapOfAJudgedRunThenTheNextRunPasses", async () => {
    const dir = await stage();
    const first = await exec(dir);
    expect(first.code).toBe(4);
    const adopted = await baseline(dir, first.summary?.runId ?? "");
    expect(adopted.code).toBe(0);
    expect(read(dir)).toEqual({ version: 1, uncovered: [PHONE_REASON] });
    expect((await exec(dir)).code).toBe(0);
  });

  it("refusesARunThatWasNotJudged", async () => {
    const dir = await stage();
    const narrowed = await exec(dir, { tags: ["smoke"] });
    const result = await baseline(dir, narrowed.summary?.runId ?? "");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("was not judged (filtered)");
    expect(existsSync(baselineFile(dir))).toBe(false);
  });

  it("dropsAStaleEntryAndNeverAddsANewGapToAnExistingFile", async () => {
    const dir = await stage();
    const stale = { ...desktopExport, name: "Gone" };
    writeFileSync(
      baselineFile(dir),
      `${JSON.stringify({ version: 1, uncovered: [stale] }, null, 2)}\n`,
    );
    const judged = await exec(dir);
    const result = await baseline(dir, judged.summary?.runId ?? "");
    expect(result.code).toBe(1);
    expect(read(dir)).toEqual({ version: 1, uncovered: [] });
    expect(result.stderr).toContain('phone textbox "Reason"');
  });
});
