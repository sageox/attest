import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execSummarySchema, exportFrozenRun, parseRunReport } from "../../src/index.js";

// Spawns the built CLI, like cli-commands.test.ts: the claims here are about
// what a user's terminal or CI log receives, and in what order.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
// Two scenarios, Casey and Drew. ATTEST_FIXTURE_FAIL_POST=1 fails both on a
// business assertion; ATTEST_FIXTURE_FAIL_BOOT_PERSONA=drew leaves Drew's
// `unknown` (his session never stands up).
const gangFixture = fileURLToPath(new URL("../fixtures/cli-gang-app/", import.meta.url));

const CASEY = "Casey posts a greeting";
const DREW = "Drew posts a greeting";
const FEATURE = "features/greeting.feature";

let stageRoot: string;

beforeEach(() => {
  stageRoot = mkdtempSync(join(tmpdir(), "attest-cli-conv-"));
});

afterEach(() => {
  rmSync(stageRoot, { recursive: true, force: true });
});

function stage(): string {
  const dir = mkdtempSync(join(stageRoot, "proj-"));
  cpSync(gangFixture, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  return dir;
}

/** Adds config keys to the staged app, next to `personas`. */
function withConfig(dir: string, block: string): void {
  const app = join(dir, "attest.server.ts");
  const source = readFileSync(app, "utf8");
  const anchor = '  personas: "personas.md",\n';
  if (!source.includes(anchor)) throw new Error("fixture app moved its personas line");
  writeFileSync(app, source.replace(anchor, `${anchor}${block}\n`));
}

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(dir: string, args: string[], env: Record<string, string> = {}): CliResult {
  const result = spawnSync("node", [cliEntry, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 90_000,
    env: { ...process.env, ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * For a test that serves HTTP from this process: spawnSync would block the
 * event loop, so the server could not answer the CLI it is waiting on.
 */
function runCliAsync(dir: string, args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliEntry, ...args], { cwd: dir, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}

function compiled(dir: string): void {
  const result = runCli(dir, ["compile"]);
  if (result.status !== 0) throw new Error(`compile failed: ${result.stderr}`);
}

function runsRootOf(dir: string): string {
  return join(dir, ".attest", "runs");
}

function runDirs(dir: string): string[] {
  const root = runsRootOf(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function finalRun(result: CliResult, stream: "stdout" | "stderr" = "stdout"): string {
  const match = /^run (run_\S+): (passed|failed|mixed|aborted)$/m.exec(result[stream]);
  if (match === null) throw new Error(`no final run line:\n${result.stdout}\n${result.stderr}`);
  return match[1] as string;
}

function reportOf(dir: string, runId: string) {
  return parseRunReport(
    JSON.parse(readFileSync(join(runsRootOf(dir), runId, "run-report.json"), "utf8")),
  );
}

describe("the run id comes first", () => {
  it("execPrintsRunStartedBeforeTheVerdict: the same id, as soon as the run exists", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec"]);
    expect(result.status).toBe(0);
    const lines = result.stdout.split("\n");
    const runId = finalRun(result);
    const startedAt = lines.indexOf(`run ${runId}: started`);
    expect(startedAt).toBeGreaterThanOrEqual(0);
    expect(startedAt).toBeLessThan(lines.indexOf(`run ${runId}: passed`));
  }, 120_000);
});

describe("progress and the end-of-run summary", () => {
  // One matcher for toMatch (no `g`: a stateful lastIndex would skip matches)
  // and a global copy for matchAll.
  const PROGRESS = /^\[(\d+)\/(\d+)\] (\S+) +(\S+) › (.+?) {2}(\d+\.\d)s$/m;
  const PROGRESS_ALL = new RegExp(PROGRESS.source, "gm");

  it("progressStreamsOneStderrLinePerScenarioEvenWhenPiped", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec"], {
      ATTEST_FIXTURE_FAIL_POST: "1",
      ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew",
    });
    expect(result.status).toBe(4);
    const lines = [...result.stderr.matchAll(PROGRESS_ALL)].map((m) => ({
      n: m[1],
      total: m[2],
      outcome: m[3],
      feature: m[4],
      name: m[5],
    }));
    expect(lines.map((l) => [l.n, l.total])).toEqual([
      ["1", "2"],
      ["2", "2"],
    ]);
    expect(lines.map((l) => `${l.outcome} ${l.name}`).sort()).toEqual([
      `failed ${CASEY}`,
      `unknown ${DREW}`,
    ]);
    expect(lines.every((l) => l.feature === FEATURE)).toBe(true);
    // Progress never reaches stdout, which a script may be parsing.
    expect(result.stdout).not.toMatch(PROGRESS);
  }, 120_000);

  it("quietDropsTheProgressLinesAndNothingElse", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec", "--quiet"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(result.status).toBe(4);
    expect(result.stderr).not.toMatch(PROGRESS);
    expect(result.stdout).toContain("scenarios: 0 passed, 2 failed, 0 unknown, 0 skipped\n");
  }, 120_000);

  it("summaryCountsEveryOutcomeThenListsFailedBeforeUnknownWithAReason", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec"], {
      ATTEST_FIXTURE_FAIL_POST: "1",
      ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew",
    });
    expect(result.status).toBe(4);
    const lines = result.stdout.split("\n");
    const at = lines.indexOf("scenarios: 0 passed, 1 failed, 1 unknown, 0 skipped");
    expect(at).toBeGreaterThan(lines.findIndex((line) => line.startsWith("report ")));
    expect(lines[at + 1]).toMatch(new RegExp(`^failed   ${FEATURE} › ${CASEY} — \\S`));
    expect(lines[at + 2]).toMatch(new RegExp(`^unknown  ${FEATURE} › ${DREW} — \\S`));
    expect(lines[at + 3]).toBe("");
  }, 120_000);
});

describe("exec --json", () => {
  it("printsExactlyOneJsonDocumentOnStdoutAndEveryHumanLineOnStderr", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec", "--json"], {
      ATTEST_FIXTURE_FAIL_POST: "1",
      ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew",
    });
    expect(result.status).toBe(4);
    const stdoutLines = result.stdout.split("\n").filter((line) => line !== "");
    expect(stdoutLines).toHaveLength(1);
    const summary = execSummarySchema.parse(JSON.parse(stdoutLines[0] as string));
    expect(summary.exitCode).toBe(result.status);
    expect(summary.finalizeStatus).not.toBe("passed");
    expect(summary.counts).toEqual({ passed: 0, failed: 1, unknown: 1, skipped: 0 });
    expect(summary.scenarios.map((s) => [s.name, s.outcome]).sort()).toEqual([
      [CASEY, "failed"],
      [DREW, "unknown"],
    ]);
    expect(summary.scenarios.every((s) => s.reason !== undefined)).toBe(true);
    // The report it names is the run's own, and it is on disk.
    const runId = finalRun(result, "stderr");
    expect(summary.runId).toBe(runId);
    // realpath: the CLI resolves the app directory, which on macOS puts /private in front of /var.
    expect(summary.reportPath).toBe(realpathSync(join(runsRootOf(dir), runId, "run-report.json")));
    expect(reportOf(dir, runId).runId).toBe(runId);
    // The human lines all moved, none was lost.
    expect(result.stderr).toContain(`run ${runId}: started\n`);
    expect(result.stderr).toContain(`report ${summary.reportPath}\n`);
    expect(result.stderr).toContain("scenarios: 0 passed, 1 failed, 1 unknown, 0 skipped\n");
  }, 120_000);

  it("aPassingRunReportsExitCodeZero", () => {
    const dir = stage();
    compiled(dir);
    const result = runCli(dir, ["exec", "--json", "--quiet"]);
    expect(result.status).toBe(0);
    const summary = execSummarySchema.parse(JSON.parse(result.stdout));
    expect(summary.exitCode).toBe(0);
    expect(summary.finalizeStatus).toBe("passed");
    expect(summary.counts.passed).toBe(2);
  }, 120_000);
});

describe("exec --rerun", () => {
  it("rerunSelectsOnlyTheScenariosThatDidNotPass", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew" });
    expect(first.status).toBe(2);
    const firstRun = finalRun(first);

    const again = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(
      `selected --rerun ${firstRun} (failed,unknown): 1 scenario(s)\n`,
    );
    const rerun = reportOf(dir, finalRun(again));
    expect(rerun.scenarios.map((s) => s.report.scenario)).toEqual([DREW]);
  }, 120_000);

  it("rerunTakesARunDirectoryAsWellAsAnId", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    const runDir = join(runsRootOf(dir), finalRun(first));
    const again = runCli(dir, ["exec", "--rerun", runDir]);
    expect(again.status).toBe(0);
    expect(reportOf(dir, finalRun(again)).scenarios).toHaveLength(2);
  }, 120_000);

  it("rerunAndsWithTheOtherSelectors", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(first.status).toBe(4);
    const again = runCli(dir, ["exec", "--rerun", finalRun(first), "--scenario", CASEY]);
    expect(again.status).toBe(0);
    expect(reportOf(dir, finalRun(again)).scenarios.map((s) => s.report.scenario)).toEqual([CASEY]);
  }, 120_000);

  it("outcomeNarrowsWhatCountsAsNotPassed: nothing to rerun is exit 0 and no run", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew" });
    const firstRun = finalRun(first);
    const before = runDirs(dir);

    const again = runCli(dir, ["exec", "--rerun", firstRun, "--outcome", "failed"]);
    expect(again.status).toBe(0);
    expect(again.stdout).toBe(`nothing to rerun: ${firstRun} had no failed scenarios\n`);
    expect(runDirs(dir)).toEqual(before);
  }, 120_000);

  it("rerunOfAGreenRunCreatesNoRun", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"]);
    expect(first.status).toBe(0);
    const firstRun = finalRun(first);
    const again = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(again.status).toBe(0);
    expect(again.stdout).toBe(`nothing to rerun: ${firstRun} had no failed or unknown scenarios\n`);
    expect(runDirs(dir)).toEqual([firstRun]);
  }, 120_000);

  it("aScenarioGoneFromTheCorpusIsRefusedByName", () => {
    const dir = stage();
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    const firstRun = finalRun(first);
    const feature = join(dir, "acceptance", FEATURE);
    writeFileSync(
      feature,
      readFileSync(feature, "utf8").replace(`Scenario: ${DREW}`, "Scenario: Drew waves"),
    );
    compiled(dir);
    const again = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain(`failed ${FEATURE} › ${DREW}\n`);
    expect(again.stderr).not.toContain(CASEY);
    expect(runDirs(dir)).toEqual([firstRun]);
  }, 120_000);

  // Rows that differ only in the name: the plain step is the fixture's own,
  // so each row fails or passes with ATTEST_FIXTURE_FAIL_POST like the rest.
  const ROOMS = "      | lobby   |\n      | kitchen |\n";
  const SWAPPED_ROOMS = "      | kitchen |\n      | lobby   |\n";
  const ROOMS_OUTLINE = `
  Scenario Outline: Casey greets the <room> room
    When Casey posts a greeting

    Examples:
      | room    |
${ROOMS}`;

  it("rerunRefusesAnExamplesRowThatMovedSinceThatRun: never a different example under the old name", () => {
    const dir = stage();
    const feature = join(dir, "acceptance", FEATURE);
    appendFileSync(feature, ROOMS_OUTLINE);
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(first.status).toBe(4);
    const firstRun = finalRun(first);

    // Control: rows that read as they ran are rerun.
    const unchanged = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(unchanged.status, unchanged.stderr).toBe(0);
    expect(unchanged.stdout).toContain(
      `selected --rerun ${firstRun} (failed,unknown): 4 scenario(s)\n`,
    );

    // Swapped, the lobby row's id names the kitchen row: matching by id alone
    // would run kitchen as lobby and pass without retrying lobby.
    writeFileSync(feature, readFileSync(feature, "utf8").replace(ROOMS, SWAPPED_ROOMS));
    compiled(dir);
    const before = runDirs(dir);
    const swapped = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(swapped.status).toBe(2);
    expect(swapped.stderr).toContain(
      "the Examples rows of 2 selected scenario(s) changed since that run — nothing to run.\n",
    );
    expect(swapped.stderr).toContain(`failed ${FEATURE} › Casey greets the lobby room\n`);
    expect(swapped.stderr).toContain(`failed ${FEATURE} › Casey greets the kitchen room\n`);
    expect(swapped.stderr).toContain("rerun it with --scenario instead");
    // The plain scenarios are unchanged and not named.
    expect(swapped.stderr).not.toContain(`› ${CASEY}`);
    expect(runDirs(dir)).toEqual(before);
  }, 120_000);

  it("rerunRefusesRowsThatReadAlike: nothing on record says which of them ran", () => {
    const dir = stage();
    appendFileSync(
      join(dir, "acceptance", FEATURE),
      `
  Scenario Outline: Casey greets a room
    When Casey posts a greeting

    Examples:
      | room    |
${ROOMS}`,
    );
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(first.status).toBe(4);
    const firstRun = finalRun(first);

    const again = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain("the Examples rows of 2 selected scenario(s) changed");
    expect(again.stderr).toContain(`failed ${FEATURE} › Casey greets a room\n`);
    expect(runDirs(dir)).toEqual([firstRun]);
  }, 120_000);

  it("aRunWithoutAReportIsRefusedNamingThePath", () => {
    const dir = stage();
    compiled(dir);
    mkdirSync(join(runsRootOf(dir), "run_crashed"), { recursive: true });
    const result = runCli(dir, ["exec", "--rerun", "run_crashed"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(join("run_crashed", "run-report.json"));
    expect(runDirs(dir)).toEqual(["run_crashed"]);
  }, 120_000);
});

describe("export", () => {
  it("exportCommandWritesTheSamePackageTheSdkDoes", async () => {
    const dir = stage();
    compiled(dir);
    const runId = finalRun(runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" }));
    const viaCli = join(stageRoot, "via-cli");
    const result = runCli(dir, ["export", runId, "--out", viaCli]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("export ");

    const viaSdk = join(stageRoot, "via-sdk");
    await exportFrozenRun({ runDir: join(runsRootOf(dir), runId), outDir: viaSdk });
    expect(JSON.parse(readFileSync(join(viaCli, "run.json"), "utf8"))).toEqual(
      JSON.parse(readFileSync(join(viaSdk, "run.json"), "utf8")),
    );
  }, 120_000);

  it("exportRefusesANonEmptyOutputWithTheSdksMessage", () => {
    const dir = stage();
    compiled(dir);
    const runId = finalRun(runCli(dir, ["exec"]));
    const out = join(stageRoot, "taken");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "mine");
    const result = runCli(dir, ["export", runId, "--out", out]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("publication output directory must be empty");
    expect(readdirSync(out)).toEqual(["keep.txt"]);
  }, 120_000);

  it("execExportWritesThePackageWhateverTheVerdict", () => {
    const dir = stage();
    compiled(dir);
    const out = join(stageRoot, "export");
    const result = runCli(dir, ["exec", "--export", out], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(result.status).toBe(4);
    const run = JSON.parse(readFileSync(join(out, "run.json"), "utf8")) as {
      source_run_id: unknown;
    };
    expect(run.source_run_id).toBe(finalRun(result));
  }, 120_000);

  it("aFailedExecExportWarnsAndLeavesTheExitCodeToTheRun", () => {
    const dir = stage();
    compiled(dir);
    const out = join(stageRoot, "taken");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "mine");
    const result = runCli(dir, ["exec", "--export", out]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`attest exec: warning: could not export the run to ${out}`);
    expect(result.stderr).toContain("attest export ");
  }, 120_000);
});

describe("exec --suite", () => {
  const SUITES = `  suites: {
    casey: { scenarios: [${JSON.stringify(CASEY)}] },
    extra: { scope: ["features/extra"] },
  },`;

  it("aSuiteAppliesItsSelectors", () => {
    const dir = stage();
    withConfig(dir, SUITES);
    compiled(dir);
    const result = runCli(dir, ["exec", "--suite", "casey"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("selected --suite casey: 1 scenario(s)\n");
    expect(reportOf(dir, finalRun(result)).scenarios.map((s) => s.report.scenario)).toEqual([
      CASEY,
    ]);
  }, 120_000);

  it("aSuiteAndsWithTheCliSelectorsRatherThanWideningThem", () => {
    const dir = stage();
    withConfig(dir, SUITES);
    compiled(dir);
    // An OR-merge would run both; AND leaves nothing, which is refused.
    const result = runCli(dir, ["exec", "--suite", "casey", "--scenario", DREW]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--suite casey matched no runnable scenario in scope");
    expect(runDirs(dir)).toEqual([]);
  }, 120_000);

  it("aSuiteScopeNarrowsToItsFeaturesAndAndsWithThePositionalScope", () => {
    const dir = stage();
    withConfig(dir, SUITES);
    mkdirSync(join(dir, "acceptance", "features", "extra"));
    writeFileSync(
      join(dir, "acceptance", "features", "extra", "again.feature"),
      "Feature: Again\n\n  Scenario: Casey posts again\n    When Casey posts a greeting\n    Then Casey should see a welcome note\n",
    );
    compiled(dir);
    const scoped = runCli(dir, ["exec", "--suite", "extra"]);
    expect(scoped.status).toBe(0);
    expect(reportOf(dir, finalRun(scoped)).scenarios.map((s) => s.report.scenario)).toEqual([
      "Casey posts again",
    ]);
    const disjoint = runCli(dir, ["exec", "--suite", "extra", `acceptance/${FEATURE}`]);
    expect(disjoint.status).toBe(2);
    expect(disjoint.stderr).toContain("share no feature");
  }, 120_000);

  it("aSuiteNameThatNoLongerMatchesExitsTwoNamingIt: a rename cannot silently shrink a suite", () => {
    const dir = stage();
    withConfig(
      dir,
      `  suites: {
    pair: { scenarios: [${JSON.stringify(CASEY)}, ${JSON.stringify(DREW)}] },
  },`,
    );
    const feature = join(dir, "acceptance", FEATURE);
    writeFileSync(
      feature,
      readFileSync(feature, "utf8").replace(`Scenario: ${DREW}`, "Scenario: Drew waves"),
    );
    compiled(dir);
    const result = runCli(dir, ["exec", "--suite", "pair"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `suite "pair" names no runnable scenario in its own scope and tags for "${DREW}" — nothing to run.\n`,
    );
    expect(result.stderr).toContain('"Drew waves"');
    expect(result.stderr).not.toContain(`for "${CASEY}`);
    expect(runDirs(dir)).toEqual([]);

    // Judged on its own: a CLI selector that leaves the missing name out does
    // not excuse it.
    const narrowed = runCli(dir, ["exec", "--suite", "pair", "--scenario", CASEY]);
    expect(narrowed.status).toBe(2);
    expect(narrowed.stderr).toContain(`suite "pair" names no runnable scenario`);
    expect(runDirs(dir)).toEqual([]);
  }, 120_000);

  it("anUnselectedScenarioWhoseExpansionFailsBlocksNeitherASuiteNorARerun", () => {
    const dir = stage();
    withConfig(dir, SUITES);
    compiled(dir);
    const first = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(first.status).toBe(4);
    const firstRun = finalRun(first);

    // An Examples value with an embedded quote: the assertion grammar cannot
    // carry it, so its scenario fails the moment it becomes a plan.
    const fence = "```";
    writeFileSync(
      join(dir, "acceptance", "business-actions", "name-room.md"),
      `---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} names the room"
---

# Business Action: Name the room

${fence}yaml runspec=primary
version: 2
source:
  kind: action
  id: name-room
operations:
  - call:
      surface: board
      module: greetings
      verb: post
    assert:
      - expr: ".data.echoed != $ROOM"
        check: the echo is not the room's name
${fence}
`,
    );
    appendFileSync(
      join(dir, "acceptance", FEATURE),
      `
  Scenario Outline: Casey names the <room> room
    When Casey names the room

    Examples:
      | room     |
      | say "hi" |
`,
    );
    compiled(dir);
    // Control: selected, it does block the run.
    const everything = runCli(dir, ["exec"]);
    expect(everything.status).toBe(2);
    expect(everything.stderr).toContain("fails the RunPlan v1 contract");

    const suite = runCli(dir, ["exec", "--suite", "casey"]);
    expect(suite.status, suite.stderr).toBe(0);
    expect(reportOf(dir, finalRun(suite)).scenarios.map((s) => s.report.scenario)).toEqual([CASEY]);

    const rerun = runCli(dir, ["exec", "--rerun", firstRun]);
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(
      reportOf(dir, finalRun(rerun))
        .scenarios.map((s) => s.report.scenario)
        .sort(),
    ).toEqual([CASEY, DREW]);
  }, 120_000);

  it("anUnknownSuiteIsRefusedListingTheDefinedOnes", () => {
    const dir = stage();
    withConfig(dir, SUITES);
    compiled(dir);
    const result = runCli(dir, ["exec", "--suite", "smoke"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no suite "smoke"');
    expect(result.stderr).toContain("suites defined: casey, extra\n");
  }, 120_000);
});

describe("usage", () => {
  it.each([
    [["exec", "--outcome", "failed"], "--outcome says which outcomes --rerun selects"],
    [["exec", "--rerun", "run_x", "--outcome", "failed,passed"], "must be a comma list of"],
    [["exec", "--rerun", ""], "--rerun expects a non-empty value"],
    [["export", "run_x"], "export needs --out <dir>"],
    [["export", "--out", "x"], "export needs the run to export"],
    [["compile", "--rerun", "run_x"], "--rerun is an exec option"],
    [["report", "--json"], "--json is an exec option"],
    [["exec", "--out", "x"], "--out is an export option"],
  ])("%j is a usage error", (argv, message) => {
    const result = runCli(stageRoot, argv);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

// The SUT script records its pid (the group leader) and a grandchild's, so a
// test can prove the whole group is gone. SUT_LISTEN=on-term starts answering
// only when told to stop and keeps answering until killed: a shutdown that a
// ready wait must not mistake for "ready".
const SUT_SCRIPT = `
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync("sut-pids.json", JSON.stringify({ server: process.pid, grandchild: grandchild.pid }));
console.log("sut booting");
const serve = () =>
  createServer((req, res) => { res.writeHead(200); res.end("ok"); })
    .listen(Number(process.env.SUT_PORT), "127.0.0.1", () => console.log("sut listening"));
if (process.env.SUT_LISTEN === "1") {
  serve();
} else {
  if (process.env.SUT_LISTEN === "on-term") process.on("SIGTERM", () => serve());
  setInterval(() => {}, 1000);
}
`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function sutPids(dir: string): { server: number; grandchild: number } {
  return JSON.parse(readFileSync(join(dir, "sut-pids.json"), "utf8"));
}

function stageWithSut(opts: {
  port: number;
  listen: boolean | "on-term";
  timeoutMs: number;
}): string {
  const dir = stage();
  writeFileSync(join(dir, "sut.mjs"), SUT_SCRIPT);
  const listen = opts.listen === "on-term" ? "on-term" : opts.listen ? "1" : "0";
  withConfig(
    dir,
    `  systemUnderTest: {
    command: process.execPath,
    args: ["sut.mjs"],
    env: { SUT_PORT: "${opts.port}", SUT_LISTEN: "${listen}" },
    ready: { url: "http://127.0.0.1:${opts.port}/", timeoutMs: ${opts.timeoutMs} },
  },`,
  );
  return dir;
}

describe.skipIf(process.platform === "win32")("the system under test", () => {
  it("isReadyBeforeTheRunAndItsWholeGroupIsGoneAfterIt", async () => {
    const port = await freePort();
    const dir = stageWithSut({ port, listen: true, timeoutMs: 30_000 });
    compiled(dir);
    const result = runCli(dir, ["exec"]);
    expect(result.status).toBe(0);
    const lines = result.stdout.split("\n");
    const ready = lines.findIndex((line) =>
      line.startsWith(`system under test: ready at http://127.0.0.1:${port}/ after `),
    );
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(ready).toBeLessThan(lines.findIndex((line) => line.endsWith(": started")));
    expect(readFileSync(join(runsRootOf(dir), "system-under-test.log"), "utf8")).toContain(
      "sut listening",
    );
    const { server, grandchild } = sutPids(dir);
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 120_000);

  it("isStoppedAfterAFailedRunToo", async () => {
    const port = await freePort();
    const dir = stageWithSut({ port, listen: true, timeoutMs: 30_000 });
    compiled(dir);
    const result = runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(result.status).toBe(4);
    const { server, grandchild } = sutPids(dir);
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 120_000);

  it("thatNeverAnswersExitsTwoWithItsLogTailAndRunsNothing", async () => {
    const port = await freePort();
    const dir = stageWithSut({ port, listen: false, timeoutMs: 1_500 });
    compiled(dir);
    const result = runCli(dir, ["exec"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`did not answer http://127.0.0.1:${port}/ within 1.5s`);
    expect(result.stderr).toContain("  sut booting\n");
    expect(result.stdout).not.toContain("started");
    const { server, grandchild } = sutPids(dir);
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 120_000);

  it("isStoppedWhenExecIsInterrupted", async () => {
    const port = await freePort();
    const dir = stageWithSut({ port, listen: false, timeoutMs: 60_000 });
    compiled(dir);
    const child = spawn("node", [cliEntry, "exec"], { cwd: dir, stdio: "ignore" });
    try {
      // Waits on a condition, not a clock: the system exists once it wrote its pids.
      await expect
        .poll(() => existsSync(join(dir, "sut-pids.json")), { timeout: 30_000, interval: 50 })
        .toBe(true);
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      child.kill("SIGINT");
      expect(await exited).toBe(130);
    } finally {
      child.kill("SIGKILL");
    }
    const { server, grandchild } = sutPids(dir);
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 120_000);

  it("aSignalDuringTheReadyWaitDispatchesNothingThoughTheSystemStartsAnswering", async () => {
    const port = await freePort();
    // Its SIGTERM handler starts the server, so the ready wait could pass
    // during the very shutdown the Ctrl-C began.
    const dir = stageWithSut({ port, listen: "on-term", timeoutMs: 60_000 });
    compiled(dir);
    const child = spawn("node", [cliEntry, "exec"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.resume();
    try {
      await expect
        .poll(() => existsSync(join(dir, "sut-pids.json")), { timeout: 30_000, interval: 50 })
        .toBe(true);
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      child.kill("SIGINT");
      expect(await closed).toBe(130);
    } finally {
      child.kill("SIGKILL");
    }
    expect(stdout).not.toContain("system under test: ready");
    expect(stdout).not.toContain(": started");
    // No run directory: nothing was dispatched.
    expect(runDirs(dir)).toEqual([]);
    const { server, grandchild } = sutPids(dir);
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 120_000);

  describe("already running", () => {
    let server: Server;
    let port: number;
    beforeEach(async () => {
      server = createServer((_req, res) => {
        res.writeHead(200);
        res.end("up");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("reuseExistingNeitherStartsNorStopsIt", async () => {
      const dir = stage();
      withConfig(
        dir,
        `  systemUnderTest: {
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('started-anyway', '')"],
    ready: { url: "http://127.0.0.1:${port}/" },
    reuseExisting: true,
  },`,
      );
      compiled(dir);
      const result = await runCliAsync(dir, ["exec"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `system under test: reusing http://127.0.0.1:${port}/, already answering\n`,
      );
      expect(existsSync(join(dir, "started-anyway"))).toBe(false);
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    }, 120_000);

    it("withoutReuseExistingItIsRefusedBeforeAnythingStarts: the run would test the old server", async () => {
      const dir = stage();
      withConfig(
        dir,
        `  systemUnderTest: {
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('started-anyway', '')"],
    ready: { url: "http://127.0.0.1:${port}/" },
  },`,
      );
      compiled(dir);
      const result = await runCliAsync(dir, ["exec"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`http://127.0.0.1:${port}/ already answers`);
      expect(result.stderr).toContain(`Stop the server answering at http://127.0.0.1:${port}/`);
      expect(result.stderr).toContain("reuseExisting: true");
      expect(existsSync(join(dir, "started-anyway"))).toBe(false);
      expect(result.stdout).not.toContain(": started");
      expect(runDirs(dir)).toEqual([]);
    }, 120_000);
  });
});
