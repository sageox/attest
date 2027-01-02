import { spawn } from "node:child_process";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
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

const SUITES = `  suites: {
    casey: { scenarios: [${JSON.stringify(CASEY)}] },
    extra: { scope: ["features/extra"] },
  },`;

// Shared read-only templates built once in beforeAll so individual tests don't
// repeat identical `compile` and baseline `exec` subprocesses.
let templateRoot: string;
let compiledGangTemplate: string;
let compiledSuitesTemplate: string;
let failPostRunTemplate: { dir: string; runId: string };
let failBootDrewRunTemplate: { dir: string; runId: string };
let greenRunTemplate: { dir: string; runId: string };

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(dir: string, args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliEntry, ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`attest ${args.join(" ")} timed out after 90s`));
    }, 90_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr });
    });
  });
}

async function compiled(dir: string): Promise<void> {
  const result = await runCli(dir, ["compile"]);
  if (result.status !== 0) throw new Error(`compile failed: ${result.stderr}`);
}

function stageRaw(dest: string): void {
  cpSync(gangFixture, dest, { recursive: true });
  mkdirSync(join(dest, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dest, "node_modules", "@sageox", "attest"), "dir");
}

/** Adds config keys to the staged app, next to `personas`. */
function withConfig(dir: string, block: string): void {
  const app = join(dir, "attest.server.ts");
  const source = readFileSync(app, "utf8");
  const anchor = '  personas: "personas.md",\n';
  if (!source.includes(anchor)) throw new Error("fixture app moved its personas line");
  writeFileSync(app, source.replace(anchor, `${anchor}${block}\n`));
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

beforeAll(async () => {
  templateRoot = mkdtempSync(join(tmpdir(), "attest-cli-conv-tpl-"));

  compiledGangTemplate = join(templateRoot, "compiled-gang");
  stageRaw(compiledGangTemplate);
  await compiled(compiledGangTemplate);

  const suitesDir = join(templateRoot, "compiled-suites");
  stageRaw(suitesDir);
  withConfig(suitesDir, SUITES);

  const failPostDir = join(templateRoot, "run-fail-post");
  cpSync(compiledGangTemplate, failPostDir, { recursive: true, verbatimSymlinks: true });

  const failBootDrewDir = join(templateRoot, "run-fail-boot-drew");
  cpSync(compiledGangTemplate, failBootDrewDir, { recursive: true, verbatimSymlinks: true });

  const greenDir = join(templateRoot, "run-green");
  cpSync(compiledGangTemplate, greenDir, { recursive: true, verbatimSymlinks: true });

  const [, failPostRes, failBootDrewRes, greenRes] = await Promise.all([
    compiled(suitesDir),
    runCli(failPostDir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" }),
    runCli(failBootDrewDir, ["exec"], { ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew" }),
    runCli(greenDir, ["exec"]),
  ]);

  if (failPostRes.status !== 4) {
    throw new Error(`failPost template exited ${failPostRes.status}: ${failPostRes.stderr}`);
  }
  if (failBootDrewRes.status !== 2) {
    throw new Error(
      `failBootDrew template exited ${failBootDrewRes.status}: ${failBootDrewRes.stderr}`,
    );
  }
  if (greenRes.status !== 0) {
    throw new Error(`green template exited ${greenRes.status}: ${greenRes.stderr}`);
  }

  compiledSuitesTemplate = suitesDir;
  failPostRunTemplate = { dir: failPostDir, runId: finalRun(failPostRes) };
  failBootDrewRunTemplate = { dir: failBootDrewDir, runId: finalRun(failBootDrewRes) };
  greenRunTemplate = { dir: greenDir, runId: finalRun(greenRes) };
});

afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
});

type TemplateKind =
  | "raw"
  | "compiled"
  | "compiled-suites"
  | "fail-post"
  | "fail-boot-drew"
  | "green";

async function withProject(
  kind: TemplateKind,
  fn: (ctx: { dir: string; root: string; runId: string }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "attest-cli-conv-"));
  const dir = join(root, "proj");
  let runId = "";
  if (kind === "raw") {
    stageRaw(dir);
  } else if (kind === "compiled") {
    cpSync(compiledGangTemplate, dir, { recursive: true, verbatimSymlinks: true });
  } else if (kind === "compiled-suites") {
    cpSync(compiledSuitesTemplate, dir, { recursive: true, verbatimSymlinks: true });
  } else if (kind === "fail-post") {
    cpSync(failPostRunTemplate.dir, dir, { recursive: true, verbatimSymlinks: true });
    runId = failPostRunTemplate.runId;
  } else if (kind === "fail-boot-drew") {
    cpSync(failBootDrewRunTemplate.dir, dir, { recursive: true, verbatimSymlinks: true });
    runId = failBootDrewRunTemplate.runId;
  } else {
    cpSync(greenRunTemplate.dir, dir, { recursive: true, verbatimSymlinks: true });
    runId = greenRunTemplate.runId;
  }
  try {
    await fn({ dir, root, runId });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.concurrent("the run id comes first", () => {
  it(
    "execPrintsRunStartedBeforeTheVerdict: the same id, as soon as the run exists",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec"]);
        expect(result.status).toBe(0);
        const lines = result.stdout.split("\n");
        const runId = finalRun(result);
        const startedAt = lines.indexOf(`run ${runId}: started`);
        expect(startedAt).toBeGreaterThanOrEqual(0);
        expect(startedAt).toBeLessThan(lines.indexOf(`run ${runId}: passed`));
      }),
    120_000,
  );
});

describe.concurrent("progress and the end-of-run summary", () => {
  // One matcher for toMatch (no `g`: a stateful lastIndex would skip matches)
  // and a global copy for matchAll.
  const PROGRESS = /^\[(\d+)\/(\d+)\] (\S+) +(\S+) › (.+?) {2}(\d+\.\d)s$/m;
  const PROGRESS_ALL = new RegExp(PROGRESS.source, "gm");

  it(
    "progressStreamsOneStderrLinePerScenarioEvenWhenPiped",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec"], {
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
      }),
    120_000,
  );

  it(
    "quietDropsTheProgressLinesAndNothingElse",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec", "--quiet"], { ATTEST_FIXTURE_FAIL_POST: "1" });
        expect(result.status).toBe(4);
        expect(result.stderr).not.toMatch(PROGRESS);
        expect(result.stdout).toContain("scenarios: 0 passed, 2 failed, 0 unknown, 0 skipped\n");
      }),
    120_000,
  );

  it(
    "summaryCountsEveryOutcomeThenListsFailedBeforeUnknownWithAReason",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec"], {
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
      }),
    120_000,
  );
});

describe.concurrent("exec --json", () => {
  it(
    "printsExactlyOneJsonDocumentOnStdoutAndEveryHumanLineOnStderr",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec", "--json"], {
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
        expect(summary.reportPath).toBe(
          realpathSync(join(runsRootOf(dir), runId, "run-report.json")),
        );
        expect(reportOf(dir, runId).runId).toBe(runId);
        // The human lines all moved, none was lost.
        expect(result.stderr).toContain(`run ${runId}: started\n`);
        expect(result.stderr).toContain(`report ${summary.reportPath}\n`);
        expect(result.stderr).toContain("scenarios: 0 passed, 1 failed, 1 unknown, 0 skipped\n");
      }),
    120_000,
  );

  it(
    "aPassingRunReportsExitCodeZero",
    () =>
      withProject("compiled", async ({ dir }) => {
        const result = await runCli(dir, ["exec", "--json", "--quiet"]);
        expect(result.status).toBe(0);
        const summary = execSummarySchema.parse(JSON.parse(result.stdout));
        expect(summary.exitCode).toBe(0);
        expect(summary.finalizeStatus).toBe("passed");
        expect(summary.counts.passed).toBe(2);
      }),
    120_000,
  );
});

describe.concurrent("exec --rerun", () => {
  it(
    "rerunSelectsOnlyTheScenariosThatDidNotPass",
    () =>
      withProject("fail-boot-drew", async ({ dir, runId: firstRun }) => {
        const again = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(again.status).toBe(0);
        expect(again.stdout).toContain(
          `selected --rerun ${firstRun} (failed,unknown): 1 scenario(s)\n`,
        );
        const rerun = reportOf(dir, finalRun(again));
        expect(rerun.scenarios.map((s) => s.report.scenario)).toEqual([DREW]);
      }),
    120_000,
  );

  it(
    "rerunTakesARunDirectoryAsWellAsAnId",
    () =>
      withProject("fail-post", async ({ dir, runId: firstRun }) => {
        const runDir = join(runsRootOf(dir), firstRun);
        const again = await runCli(dir, ["exec", "--rerun", runDir]);
        expect(again.status).toBe(0);
        expect(reportOf(dir, finalRun(again)).scenarios).toHaveLength(2);
      }),
    120_000,
  );

  it(
    "rerunAndsWithTheOtherSelectors",
    () =>
      withProject("fail-post", async ({ dir, runId: firstRun }) => {
        const again = await runCli(dir, ["exec", "--rerun", firstRun, "--scenario", CASEY]);
        expect(again.status).toBe(0);
        expect(reportOf(dir, finalRun(again)).scenarios.map((s) => s.report.scenario)).toEqual([
          CASEY,
        ]);
      }),
    120_000,
  );

  it(
    "outcomeNarrowsWhatCountsAsNotPassed: nothing to rerun is exit 0 and no run",
    () =>
      withProject("fail-boot-drew", async ({ dir, runId: firstRun }) => {
        const before = runDirs(dir);

        const again = await runCli(dir, ["exec", "--rerun", firstRun, "--outcome", "failed"]);
        expect(again.status).toBe(0);
        expect(again.stdout).toBe(`nothing to rerun: ${firstRun} had no failed scenarios\n`);
        expect(runDirs(dir)).toEqual(before);
      }),
    120_000,
  );

  it(
    "rerunOfAGreenRunCreatesNoRun",
    () =>
      withProject("green", async ({ dir, runId: firstRun }) => {
        const again = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(again.status).toBe(0);
        expect(again.stdout).toBe(
          `nothing to rerun: ${firstRun} had no failed or unknown scenarios\n`,
        );
        expect(runDirs(dir)).toEqual([firstRun]);
      }),
    120_000,
  );

  it(
    "aScenarioGoneFromTheCorpusIsRefusedByName",
    () =>
      withProject("fail-post", async ({ dir, runId: firstRun }) => {
        const feature = join(dir, "acceptance", FEATURE);
        writeFileSync(
          feature,
          readFileSync(feature, "utf8").replace(`Scenario: ${DREW}`, "Scenario: Drew waves"),
        );
        await compiled(dir);
        const again = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(again.status).toBe(2);
        expect(again.stderr).toContain(`failed ${FEATURE} › ${DREW}\n`);
        expect(again.stderr).not.toContain(CASEY);
        expect(runDirs(dir)).toEqual([firstRun]);
      }),
    120_000,
  );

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

  it(
    "rerunRefusesAnExamplesRowThatMovedSinceThatRun: never a different example under the old name",
    () =>
      withProject("raw", async ({ dir }) => {
        const feature = join(dir, "acceptance", FEATURE);
        appendFileSync(feature, ROOMS_OUTLINE);
        await compiled(dir);
        const first = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
        expect(first.status).toBe(4);
        const firstRun = finalRun(first);

        // Control: rows that read as they ran are rerun.
        const unchanged = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(unchanged.status, unchanged.stderr).toBe(0);
        expect(unchanged.stdout).toContain(
          `selected --rerun ${firstRun} (failed,unknown): 4 scenario(s)\n`,
        );

        // Swapped, the lobby row's id names the kitchen row: matching by id alone
        // would run kitchen as lobby and pass without retrying lobby.
        writeFileSync(feature, readFileSync(feature, "utf8").replace(ROOMS, SWAPPED_ROOMS));
        await compiled(dir);
        const before = runDirs(dir);
        const swapped = await runCli(dir, ["exec", "--rerun", firstRun]);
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
      }),
    120_000,
  );

  it(
    "rerunRefusesRowsThatReadAlike: nothing on record says which of them ran",
    () =>
      withProject("raw", async ({ dir }) => {
        appendFileSync(
          join(dir, "acceptance", FEATURE),
          `
  Scenario Outline: Casey greets a room
    When Casey posts a greeting

    Examples:
      | room    |
${ROOMS}`,
        );
        await compiled(dir);
        const first = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
        expect(first.status).toBe(4);
        const firstRun = finalRun(first);

        const again = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(again.status).toBe(2);
        expect(again.stderr).toContain("the Examples rows of 2 selected scenario(s) changed");
        expect(again.stderr).toContain(`failed ${FEATURE} › Casey greets a room\n`);
        expect(runDirs(dir)).toEqual([firstRun]);
      }),
    120_000,
  );

  it(
    "aRunWithoutAReportIsRefusedNamingThePath",
    () =>
      withProject("compiled", async ({ dir }) => {
        mkdirSync(join(runsRootOf(dir), "run_crashed"), { recursive: true });
        const result = await runCli(dir, ["exec", "--rerun", "run_crashed"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(join("run_crashed", "run-report.json"));
        expect(runDirs(dir)).toEqual(["run_crashed"]);
      }),
    120_000,
  );
});

describe.concurrent("export", () => {
  it(
    "exportCommandWritesTheSamePackageTheSdkDoes",
    () =>
      withProject("fail-post", async ({ dir, root, runId }) => {
        const viaCli = join(root, "via-cli");
        const result = await runCli(dir, ["export", runId, "--out", viaCli]);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("export ");

        const viaSdk = join(root, "via-sdk");
        await exportFrozenRun({ runDir: join(runsRootOf(dir), runId), outDir: viaSdk });
        expect(JSON.parse(readFileSync(join(viaCli, "run.json"), "utf8"))).toEqual(
          JSON.parse(readFileSync(join(viaSdk, "run.json"), "utf8")),
        );
      }),
    120_000,
  );

  it(
    "exportRefusesANonEmptyOutputWithTheSdksMessage",
    () =>
      withProject("green", async ({ dir, root, runId }) => {
        const out = join(root, "taken");
        mkdirSync(out);
        writeFileSync(join(out, "keep.txt"), "mine");
        const result = await runCli(dir, ["export", runId, "--out", out]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("publication output directory must be empty");
        expect(readdirSync(out)).toEqual(["keep.txt"]);
      }),
    120_000,
  );

  it(
    "execExportWritesThePackageWhateverTheVerdict",
    () =>
      withProject("compiled", async ({ dir, root }) => {
        const out = join(root, "export");
        const result = await runCli(dir, ["exec", "--export", out], {
          ATTEST_FIXTURE_FAIL_POST: "1",
        });
        expect(result.status).toBe(4);
        const run = JSON.parse(readFileSync(join(out, "run.json"), "utf8")) as {
          source_run_id: unknown;
        };
        expect(run.source_run_id).toBe(finalRun(result));
      }),
    120_000,
  );

  it(
    "runLabelsGivenToExecReachThePackageAndExportAddsToThem",
    () =>
      withProject("compiled", async ({ dir, root }) => {
        const labelsIn = (out: string) =>
          z
            .object({
              extensions: z.object({
                "attest.title": z.string(),
                "attest.tags": z.array(z.string()),
                "attest.device": z.string(),
                "attest.device_name": z.string(),
              }),
            })
            .parse(JSON.parse(readFileSync(join(out, "run.json"), "utf8"))).extensions;
        const first = join(root, "first");
        const exec = await runCli(dir, [
          ...["exec", "--export", first, "--run-title", "Desktop nightly"],
          ...[
            "--run-tag",
            "@Nightly",
            "--run-device",
            "linux",
            "--run-device-name",
            "Omarchy 4.6.0",
          ],
        ]);
        expect(exec.status).toBe(0);
        const started = {
          "attest.title": "Desktop nightly",
          "attest.device": "linux",
          "attest.device_name": "Omarchy 4.6.0",
        };
        expect(labelsIn(first)).toEqual({ ...started, "attest.tags": ["nightly"] });

        const second = join(root, "second");
        const again = await runCli(dir, [
          ...["export", finalRun(exec), "--out", second, "--run-tag", "official"],
        ]);
        expect(again.status).toBe(0);
        expect(labelsIn(second)).toEqual({ ...started, "attest.tags": ["nightly", "official"] });
      }),
    120_000,
  );

  it(
    "aFailedExecExportWarnsAndLeavesTheExitCodeToTheRun",
    () =>
      withProject("compiled", async ({ dir, root }) => {
        const out = join(root, "taken");
        mkdirSync(out);
        writeFileSync(join(out, "keep.txt"), "mine");
        const result = await runCli(dir, ["exec", "--export", out]);
        expect(result.status).toBe(0);
        expect(result.stderr).toContain(`attest exec: warning: could not export the run to ${out}`);
        expect(result.stderr).toContain("attest export ");
      }),
    120_000,
  );
});

describe.concurrent("exec --suite", () => {
  it(
    "aSuiteAppliesItsSelectors",
    () =>
      withProject("compiled-suites", async ({ dir }) => {
        const result = await runCli(dir, ["exec", "--suite", "casey"]);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("selected --suite casey: 1 scenario(s)\n");
        expect(reportOf(dir, finalRun(result)).scenarios.map((s) => s.report.scenario)).toEqual([
          CASEY,
        ]);
      }),
    120_000,
  );

  it(
    "aSuiteAndsWithTheCliSelectorsRatherThanWideningThem",
    () =>
      withProject("compiled-suites", async ({ dir }) => {
        // An OR-merge would run both; AND leaves nothing, which is refused.
        const result = await runCli(dir, ["exec", "--suite", "casey", "--scenario", DREW]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("--suite casey matched no runnable scenario in scope");
        expect(runDirs(dir)).toEqual([]);
      }),
    120_000,
  );

  it(
    "aSuiteScopeNarrowsToItsFeaturesAndAndsWithThePositionalScope",
    () =>
      withProject("raw", async ({ dir }) => {
        withConfig(dir, SUITES);
        mkdirSync(join(dir, "acceptance", "features", "extra"));
        writeFileSync(
          join(dir, "acceptance", "features", "extra", "again.feature"),
          "Feature: Again\n\n  Scenario: Casey posts again\n    When Casey posts a greeting\n    Then Casey should see a welcome note\n",
        );
        await compiled(dir);
        const [scoped, disjoint] = await Promise.all([
          runCli(dir, ["exec", "--suite", "extra"]),
          runCli(dir, ["exec", "--suite", "extra", `acceptance/${FEATURE}`]),
        ]);
        expect(scoped.status).toBe(0);
        expect(reportOf(dir, finalRun(scoped)).scenarios.map((s) => s.report.scenario)).toEqual([
          "Casey posts again",
        ]);
        expect(disjoint.status).toBe(2);
        expect(disjoint.stderr).toContain("share no feature");
      }),
    120_000,
  );

  it(
    "aSuiteNameThatNoLongerMatchesExitsTwoNamingIt: a rename cannot silently shrink a suite",
    () =>
      withProject("raw", async ({ dir }) => {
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
        await compiled(dir);
        // Judged on its own: a CLI selector that leaves the missing name out does
        // not excuse it.
        const [result, narrowed] = await Promise.all([
          runCli(dir, ["exec", "--suite", "pair"]),
          runCli(dir, ["exec", "--suite", "pair", "--scenario", CASEY]),
        ]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(
          `suite "pair" names no runnable scenario in its own scope and tags for "${DREW}" — nothing to run.\n`,
        );
        expect(result.stderr).toContain('"Drew waves"');
        expect(result.stderr).not.toContain(`for "${CASEY}`);

        expect(narrowed.status).toBe(2);
        expect(narrowed.stderr).toContain(`suite "pair" names no runnable scenario`);
        expect(runDirs(dir)).toEqual([]);
      }),
    120_000,
  );

  it(
    "anUnselectedScenarioWhoseExpansionFailsBlocksNeitherASuiteNorARerun",
    () =>
      withProject("fail-post", async ({ dir, runId: firstRun }) => {
        withConfig(dir, SUITES);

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
        await compiled(dir);
        // Control: selected, it does block the run.
        const everything = await runCli(dir, ["exec"]);
        expect(everything.status).toBe(2);
        expect(everything.stderr).toContain("fails the RunPlan v1 contract");

        // Run sequentially: both `exec` calls materialize into the same `.attest/cache/bundle`.
        const suite = await runCli(dir, ["exec", "--suite", "casey"]);
        expect(suite.status, suite.stderr).toBe(0);
        expect(reportOf(dir, finalRun(suite)).scenarios.map((s) => s.report.scenario)).toEqual([
          CASEY,
        ]);

        const rerun = await runCli(dir, ["exec", "--rerun", firstRun]);
        expect(rerun.status, rerun.stderr).toBe(0);
        expect(
          reportOf(dir, finalRun(rerun))
            .scenarios.map((s) => s.report.scenario)
            .sort(),
        ).toEqual([CASEY, DREW]);
      }),
    120_000,
  );

  it(
    "anUnknownSuiteIsRefusedListingTheDefinedOnes",
    () =>
      withProject("compiled-suites", async ({ dir }) => {
        const result = await runCli(dir, ["exec", "--suite", "smoke"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain('no suite "smoke"');
        expect(result.stderr).toContain("suites defined: casey, extra\n");
      }),
    120_000,
  );
});

describe.concurrent("usage", () => {
  it.each([
    [["exec", "--outcome", "failed"], "--outcome says which outcomes --rerun selects"],
    [["exec", "--rerun", "run_x", "--outcome", "failed,passed"], "must be a comma list of"],
    [["exec", "--rerun", ""], "--rerun expects a non-empty value"],
    [["export", "run_x"], "export needs --out <dir>"],
    [["export", "--out", "x"], "export needs the run to export"],
    [["compile", "--rerun", "run_x"], "--rerun is an exec option"],
    [["report", "--json"], "--json is an exec option"],
    [["exec", "--out", "x"], "--out is an export, pack and unpack option"],
    [["exec", "--run-tag", "two words"], "a run tag is 1 to 40 characters"],
    [["exec", "--run-device-name", "Omarchy"], "--run-device-name describes --run-device"],
    [["compile", "--run-tag", "nightly"], "--run-tag is an exec and export option"],
  ])("%j is a usage error", async (argv, message) => {
    const result = await runCli(templateRoot, argv);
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

function configureSut(
  dir: string,
  opts: {
    port: number;
    listen: boolean | "on-term";
    timeoutMs: number;
  },
): void {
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
}

describe.skipIf(process.platform === "win32").concurrent("the system under test", () => {
  it(
    "isReadyBeforeTheRunAndItsWholeGroupIsGoneAfterIt",
    () =>
      withProject("compiled", async ({ dir }) => {
        const port = await freePort();
        configureSut(dir, { port, listen: true, timeoutMs: 30_000 });
        const result = await runCli(dir, ["exec"]);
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
      }),
    120_000,
  );

  it(
    "isStoppedAfterAFailedRunToo",
    () =>
      withProject("compiled", async ({ dir }) => {
        const port = await freePort();
        configureSut(dir, { port, listen: true, timeoutMs: 30_000 });
        const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
        expect(result.status).toBe(4);
        const { server, grandchild } = sutPids(dir);
        expect(groupAlive(server)).toBe(false);
        expect(alive(grandchild)).toBe(false);
      }),
    120_000,
  );

  it(
    "thatNeverAnswersExitsTwoWithItsLogTailAndRunsNothing",
    () =>
      withProject("compiled", async ({ dir }) => {
        const port = await freePort();
        configureSut(dir, { port, listen: false, timeoutMs: 1_500 });
        const result = await runCli(dir, ["exec"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(`did not answer http://127.0.0.1:${port}/ within 1.5s`);
        expect(result.stderr).toContain("  sut booting\n");
        expect(result.stdout).not.toContain("started");
        const { server, grandchild } = sutPids(dir);
        expect(groupAlive(server)).toBe(false);
        expect(alive(grandchild)).toBe(false);
      }),
    120_000,
  );

  it(
    "isStoppedWhenExecIsInterrupted",
    () =>
      withProject("compiled", async ({ dir }) => {
        const port = await freePort();
        configureSut(dir, { port, listen: false, timeoutMs: 60_000 });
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
      }),
    120_000,
  );

  it(
    "aSignalDuringTheReadyWaitDispatchesNothingThoughTheSystemStartsAnswering",
    () =>
      withProject("compiled", async ({ dir }) => {
        const port = await freePort();
        // Its SIGTERM handler starts the server, so the ready wait could pass
        // during the very shutdown the Ctrl-C began.
        configureSut(dir, { port, listen: "on-term", timeoutMs: 60_000 });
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
      }),
    120_000,
  );

  describe.concurrent("already running", () => {
    async function withListeningServer(fn: (port: number) => Promise<void>): Promise<void> {
      const server = createServer((_req, res) => {
        res.writeHead(200);
        res.end("up");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        await fn(port);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    it(
      "reuseExistingNeitherStartsNorStopsIt",
      () =>
        withListeningServer((port) =>
          withProject("compiled", async ({ dir }) => {
            withConfig(
              dir,
              `  systemUnderTest: {
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('started-anyway', '')"],
    ready: { url: "http://127.0.0.1:${port}/" },
    reuseExisting: true,
  },`,
            );
            const result = await runCli(dir, ["exec"]);
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(
              `system under test: reusing http://127.0.0.1:${port}/, already answering\n`,
            );
            expect(existsSync(join(dir, "started-anyway"))).toBe(false);
            expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
          }),
        ),
      120_000,
    );

    it(
      "withoutReuseExistingItIsRefusedBeforeAnythingStarts: the run would test the old server",
      () =>
        withListeningServer((port) =>
          withProject("compiled", async ({ dir }) => {
            withConfig(
              dir,
              `  systemUnderTest: {
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('started-anyway', '')"],
    ready: { url: "http://127.0.0.1:${port}/" },
    },`,
            );
            const result = await runCli(dir, ["exec"]);
            expect(result.status).toBe(2);
            expect(result.stderr).toContain(`http://127.0.0.1:${port}/ already answers`);
            expect(result.stderr).toContain(
              `Stop the server answering at http://127.0.0.1:${port}/`,
            );
            expect(result.stderr).toContain("reuseExisting: true");
            expect(existsSync(join(dir, "started-anyway"))).toBe(false);
            expect(result.stdout).not.toContain(": started");
            expect(runDirs(dir)).toEqual([]);
          }),
        ),
      120_000,
    );
  });
});

describe.concurrent("older runs are packed on their own", () => {
  /** The green run of the project, as if it had finished yesterday. */
  function ageRun(dir: string, runId: string): string {
    const runDir = join(runsRootOf(dir), runId);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    for (const path of [join(runDir, "run-report.json"), runDir])
      utimesSync(path, yesterday, yesterday);
    return runDir;
  }
  function withPlainRuns(dir: string, value: string): void {
    const app = join(dir, "attest.server.ts");
    const source = readFileSync(app, "utf8");
    const edited = source.replace("evidence: {", `evidence: { plainRuns: ${value},`);
    if (edited === source) throw new Error("fixture app moved its evidence line");
    writeFileSync(app, edited);
  }

  it(
    "execPacksTheOlderRunInTheBackground, and report opens it by run id",
    () =>
      withProject("green", async ({ dir, runId }) => {
        withPlainRuns(dir, "1");
        const older = ageRun(dir, runId);
        const before = readFileSync(join(older, "run-report.json"), "utf8");
        const result = await runCli(dir, ["exec"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("packing runs older than the newest 1;");
        // The lock goes last, so nothing is still writing when the project is deleted.
        await vi.waitFor(
          () => {
            expect(runDirs(dir)).toEqual([finalRun(result)]);
            expect(existsSync(`${older}.attestpack`)).toBe(true);
            expect(existsSync(join(runsRootOf(dir), ".packing"))).toBe(false);
          },
          { timeout: 60_000, interval: 100 },
        );

        const report = await runCli(dir, ["report", runId]);
        expect(report.status, report.stderr).toBe(0);
        expect(report.stdout).toContain(`run ${runId}: passed\n`);
        expect(readFileSync(join(older, "run-report.json"), "utf8")).toBe(before);
        // Opening an old run does not make it the newest.
        const newest = await runCli(dir, ["report"]);
        expect(newest.stdout).toContain(`run ${finalRun(result)}: passed\n`);
      }),
    120_000,
  );

  it(
    "plainRunsAllLeavesThemAlone, and pack --old still packs on request",
    () =>
      withProject("green", async ({ dir, runId }) => {
        withPlainRuns(dir, '"all"');
        ageRun(dir, runId);
        const result = await runCli(dir, ["exec"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).not.toContain("packing runs");

        const packed = await runCli(dir, ["pack", "--old", "--keep", "1"]);
        expect(packed.status, packed.stderr).toBe(0);
        expect(packed.stdout).toMatch(/^pack .*: 1 runs, /);
        expect(runDirs(dir)).toEqual([finalRun(result)]);
      }),
    120_000,
  );

  it(
    "packOldWithoutAnyCountLeavesTheNewestFive",
    () =>
      withProject("green", async ({ dir, runId }) => {
        const first = ageRun(dir, runId);
        const day = 24 * 60 * 60 * 1000;
        for (let age = 2; age <= 6; age++) {
          const copy = `${first}-${age}`;
          cpSync(first, copy, { recursive: true });
          const then = new Date(Date.now() - age * day);
          for (const path of [join(copy, "run-report.json"), copy]) utimesSync(path, then, then);
        }
        const packed = await runCli(dir, ["pack", "--old"]);
        expect(packed.status, packed.stderr).toBe(0);
        expect(runDirs(dir).sort()).toEqual(
          [runId, ...[2, 3, 4, 5].map((age) => `${runId}-${age}`)].sort(),
        );
        expect(existsSync(`${first}-6.attestpack`)).toBe(true);
      }),
    120_000,
  );

  it("packOldRefusesOptionsThatMeanOneRun", async () => {
    for (const [args, reason] of [
      [["pack", "--old", "run_x"], "pack --old takes only"],
      [["pack", "--old", "--remove"], "pack --old takes only"],
      [["pack", "run_x", "--keep", "2"], "--keep describes pack --old"],
      [["pack", "--old", "--keep", "few"], "must be a whole number"],
      [["pack", "--old", "--keep", "0"], "at least 1"],
    ] as const) {
      const result = await runCli(repoRoot, [...args]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(reason);
    }
  });
});
