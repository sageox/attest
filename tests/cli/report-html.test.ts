// This file shims the platform opener onto PATH: the no-TTY rule (print the path, do not open)
// is not observable in stdout, and the shim records each launch as a file on disk. It also
// keeps the suite from opening a real browser window.

import { spawn } from "node:child_process";
import {
  chmodSync,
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
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseRunReport } from "../../src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const boardFixture = fileURLToPath(new URL("../fixtures/cli-app/", import.meta.url));
const RUNS_ROOT = join(".attest", "runs");

// Shared read-only templates built once in beforeAll so individual tests don't
// repeat identical `compile` and `exec` subprocesses before exercising `report`.
let templateRoot: string;
let compiledTemplate: string;
let executedTemplate: string;
let ttyPreload: string;

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function spawnCli(
  dir: string,
  nodeArgs: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", nodeArgs, { cwd: dir, env });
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
      reject(new Error(`node ${nodeArgs.join(" ")} timed out after 60s`));
    }, 60_000);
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

async function runCliRawOk(dir: string, args: string[]): Promise<CliResult> {
  const result = await spawnCli(dir, [cliEntry, ...args]);
  if (result.status !== 0) {
    throw new Error(
      `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    );
  }
  return result;
}

beforeAll(async () => {
  templateRoot = mkdtempSync(join(tmpdir(), "attest-report-html-tpl-"));
  ttyPreload = join(templateRoot, "force-tty.mjs");
  // `--import`, not a wrapper script: cli.ts only runs `main` when `process.argv[1]` is the CLI entry.
  writeFileSync(ttyPreload, "process.stdout.isTTY = true;\n");

  compiledTemplate = join(templateRoot, "compiled");
  cpSync(boardFixture, compiledTemplate, { recursive: true });
  mkdirSync(join(compiledTemplate, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(compiledTemplate, "node_modules", "@sageox", "attest"), "dir");
  await runCliRawOk(compiledTemplate, ["compile"]);

  executedTemplate = join(templateRoot, "executed");
  cpSync(compiledTemplate, executedTemplate, { recursive: true, verbatimSymlinks: true });
  await runCliRawOk(executedTemplate, ["exec"]);
});

afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
});

interface TestEnv {
  dir: string;
  runCli: (args: string[]) => Promise<CliResult>;
  runCliOk: (args: string[]) => Promise<CliResult>;
  runCliTty: (args: string[]) => Promise<CliResult>;
  openedUrls: (waitMs?: number) => Promise<string[]>;
}

// The opener child is detached and unref'd, so its write can land after the CLI exits: poll.
// A case asserting no launch pays the whole window on every pass, so it uses the short one;
// any launch is already in flight when the CLI exits.
const OPEN_WAIT_MS = 3_000;
const NO_OPEN_WAIT_MS = 400;

async function withProject(
  kind: "raw" | "compiled" | "executed",
  fn: (env: TestEnv) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "attest-report-html-"));
  const openerDir = join(root, "bin");
  const openerLog = join(root, "opened.txt");
  const dir = join(root, "proj");
  mkdirSync(openerDir, { recursive: true });
  // Every name commands.ts can reach for, so a missed opener name shows up as a real browser
  // window, not a silently passing test.
  for (const name of ["open", "xdg-open", "cmd"]) {
    const shim = join(openerDir, name);
    writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(openerLog)}\n`);
    chmodSync(shim, 0o755);
  }
  if (kind === "raw") {
    cpSync(boardFixture, dir, { recursive: true });
    mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  } else {
    cpSync(kind === "compiled" ? compiledTemplate : executedTemplate, dir, {
      recursive: true,
      verbatimSymlinks: true,
    });
  }

  const childEnv = { ...process.env, PATH: `${openerDir}${delimiter}${process.env.PATH ?? ""}` };
  const runCli = (args: string[]) => spawnCli(dir, [cliEntry, ...args], childEnv);
  // A spawned child's stdout is a pipe, so the preload flips `process.stdout.isTTY` to reach
  // the interactive arm without a pty.
  const runCliTty = (args: string[]) =>
    spawnCli(dir, ["--import", pathToFileURL(ttyPreload).href, cliEntry, ...args], childEnv);
  const runCliOk = async (args: string[]) => {
    const result = await runCli(args);
    if (result.status !== 0) {
      throw new Error(
        `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
      );
    }
    return result;
  };
  const openedUrls = async (waitMs: number = OPEN_WAIT_MS): Promise<string[]> => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (existsSync(openerLog)) {
        const lines = readFileSync(openerLog, "utf8")
          .split("\n")
          .filter((l) => l.length > 0);
        if (lines.length > 0) return lines;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return [];
  };

  try {
    await fn({ dir, runCli, runCliOk, runCliTty, openedUrls });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function htmlPathOf(result: CliResult): string {
  const match = /^html (.+)$/m.exec(result.stdout);
  expect(
    match,
    `no html line in stdout:\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
  ).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

function pagesDirOf(result: CliResult): string {
  const match = /^pages (.+)$/m.exec(result.stdout);
  expect(
    match,
    `no pages line in stdout:\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
  ).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

function scenarioIdsOf(runDir: string): string[] {
  const report = parseRunReport(JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8")));
  return report.scenarios.map((s) => s.scenarioInstanceId);
}

// Real-pathed: macOS's `/var` -> `/private/var` symlink means the CLI prints the resolved form
// while a path built from the staged directory carries the symlinked one.
function soleRunDir(project: string): string {
  const root = join(project, RUNS_ROOT);
  const entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  expect(entries).toHaveLength(1);
  return realpathSync(join(root, (entries[0] as { name: string }).name));
}

// The shape a crash mid-walk leaves behind (ADR-007: the journal is a strict prefix, and a run
// that never finalized publishes no report), staged from a finished run to avoid killing a
// child mid-write.
function crashAfterLastStep(runDir: string): void {
  rmSync(join(runDir, "run-report.json"));
  const journal = join(runDir, "events.jsonl");
  const lines = readFileSync(journal, "utf8")
    .split("\n")
    .filter((l) => l.length > 0);
  const lastStep = lines.map((l) => l.includes('"kind":"step-finished"')).lastIndexOf(true);
  expect(lastStep, "the fixture run closed no step at all").toBeGreaterThanOrEqual(0);
  writeFileSync(journal, `${lines.slice(0, lastStep + 1).join("\n")}\n`);
}

function cloneRunAs(project: string, source: string, runId: string): string {
  const target = join(project, RUNS_ROOT, runId);
  cpSync(source, target, { recursive: true });
  return realpathSync(target);
}

function setMtime(file: string, epochMs: number): void {
  const when = new Date(epochMs);
  utimesSync(file, when, when);
}

describe.concurrent("attest report builds the page and opens it only for a human", () => {
  it("reportWritesTheHtmlInsideTheRunAndKeepsTheSummaryItAlwaysPrinted", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      const result = await runCliOk(["report"]);
      expect(result.stdout).toContain("run-report.json");
      expect(result.stdout).toContain("scenarios 1/1 passed");

      const html = htmlPathOf(result);
      expect(html).toBe(join(soleRunDir(dir), "report", "index.html"));
      const page = readFileSync(html, "utf8");
      expect(page).toContain("<!doctype html>");
      expect(page).toContain("Attest run ");
      expect(page).not.toContain("<script");
    }));

  it("reportWritesOneScenarioPagePerInstanceBesideIndexAndPrintsWhereTheyAre", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      const runDir = soleRunDir(dir);

      const result = await runCliOk(["report"]);
      const pagesDir = pagesDirOf(result);
      expect(pagesDir).toBe(join(runDir, "report", "scenarios"));
      const ids = scenarioIdsOf(runDir);
      expect(ids.length).toBeGreaterThan(0);
      expect(readdirSync(pagesDir).sort()).toEqual(ids.map((id) => `${id}.html`).sort());
      const index = readFileSync(htmlPathOf(result), "utf8");
      for (const id of ids) expect(index).toContain(`href="scenarios/${id}.html"`);
      expect(result.stdout.indexOf("html ")).toBeLessThan(result.stdout.indexOf("pages "));
    }));

  it("noTtyMeansThePathIsPrintedAndNoBrowserIsLaunched", () =>
    withProject("executed", async ({ runCliOk, openedUrls }) => {
      const result = await runCliOk(["report"]);

      expect(htmlPathOf(result).length).toBeGreaterThan(0);
      expect(await openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
    }));

  it("aTerminalGetsThePageOpenedWithoutTypingAnyFlag", () =>
    withProject("executed", async ({ runCliTty, openedUrls }) => {
      const result = await runCliTty(["report"]);
      expect(result.status, result.stderr).toBe(0);
      const opened = await openedUrls();
      const url = opened.find((u) => u.startsWith("file://"));
      expect(url, `opener saw ${JSON.stringify(opened)}`).toBeDefined();
      expect(decodeURIComponent(url as string)).toContain(htmlPathOf(result));
    }));

  it("aTerminalThatAskedForNoPageOpensNothingItDoesNotHave", () =>
    withProject("executed", async ({ runCliTty, openedUrls }) => {
      const result = await runCliTty(["report", "--no-html"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("scenarios 1/1 passed");
      expect(await openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
    }));

  it("openAsksThePlatformOpenerForTheFileUrlOfTheBuiltPage", () =>
    withProject("executed", async ({ runCliOk, openedUrls }) => {
      const result = await runCliOk(["report", "--open"]);

      const opened = await openedUrls();
      expect(opened.length).toBeGreaterThan(0);
      // A `file://` URL, not a path: some openers treat a path as a search term.
      const url = opened.find((u) => u.startsWith("file://"));
      expect(url, `opener saw ${JSON.stringify(opened)}`).toBeDefined();
      expect(decodeURIComponent(url as string)).toContain(htmlPathOf(result));
    }));

  it("reportNamesItsRunByIdOrByDirectory", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      const runDir = soleRunDir(dir);
      const runId = basename(runDir);

      expect(htmlPathOf(await runCliOk(["report", runId]))).toBe(
        join(runDir, "report", "index.html"),
      );
      expect(htmlPathOf(await runCliOk(["report", runDir]))).toBe(
        join(runDir, "report", "index.html"),
      );
    }));

  it("aNamedRunThatDoesNotExistIsAnInfraFaultWithBothPathsItLookedAt", () =>
    withProject("executed", async ({ runCli }) => {
      const result = await runCli(["report", "run_does_not_exist"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("run_does_not_exist");
      expect(result.stderr).toContain(RUNS_ROOT);
    }));
});

describe.concurrent("losing the page must not lose the run", () => {
  it("aPageThatCannotBeWrittenCostsTheHtmlAndNothingElse", () =>
    withProject("executed", async ({ dir, runCli }) => {
      // A file takes the report directory's name, so the build renders and then cannot land: a
      // read-only mount staged without chmod, which root ignores.
      writeFileSync(join(soleRunDir(dir), "report"), "not a directory\n");

      const result = await runCli(["report"]);
      expect(result.stdout).toContain("run-report.json");
      expect(result.stdout).toMatch(/^run .+: passed$/m);
      expect(result.stdout).toContain("scenarios 1/1 passed");
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("could not be written");
      expect(result.stdout).not.toContain("html ");
      expect(result.stdout).not.toContain("pages ");
    }));

  it("noHtmlPrintsTheSummaryAndWritesNothingIntoTheRunDirectory", () =>
    withProject("executed", async ({ dir, runCliOk, openedUrls }) => {
      const runDir = soleRunDir(dir);

      const result = await runCliOk(["report", "--no-html"]);
      expect(result.stdout).toContain("scenarios 1/1 passed");
      expect(result.stdout).not.toContain("html ");
      expect(result.stdout).not.toContain("pages ");
      expect(existsSync(join(runDir, "report"))).toBe(false);
      expect(await openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
    }));

  it("noHtmlContradictsTheFlagsThatAskForAPageRatherThanDroppingOne", () =>
    withProject("raw", async ({ runCli }) => {
      const [r1, r2] = await Promise.all([
        runCli(["report", "--no-html", "--open"]),
        runCli(["exec", "--report", "--no-html"]),
      ]);
      expect(r1.status).toBe(1);
      expect(r2.status).toBe(1);
    }));
});

describe.concurrent("a bare `attest report` picks the run worth reading", () => {
  // A finished run plus a journal-only wreck that is strictly newer, so a plain
  // newest-by-mtime scan would pick the wreck.
  function stageFinishedAndNewerWreck(dir: string): { finished: string; wreck: string } {
    const finished = soleRunDir(dir);
    const wreck = cloneRunAs(dir, finished, "run_wreckage");
    crashAfterLastStep(wreck);
    const t0 = Date.UTC(2026, 7, 26, 9, 0, 0);
    setMtime(join(finished, "run-report.json"), t0);
    setMtime(join(finished, "events.jsonl"), t0);
    setMtime(join(wreck, "events.jsonl"), t0 + 600_000);
    return { finished, wreck };
  }

  it("aRunThatFINISHEDWinsOverANewerJournalOnlyWreck", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      // ADR-007: the presence of run-report.json, not its timestamp, decides which run is finished.
      const { finished } = stageFinishedAndNewerWreck(dir);

      const result = await runCliOk(["report"]);
      expect(htmlPathOf(result)).toBe(join(finished, "report", "index.html"));
      expect(result.stdout).toContain("run-report.json");
      expect(result.stdout).not.toContain("journal ");
      expect(result.stdout).not.toContain("unfinished");
    }));

  it("withNoFinishedRunAtAllTheNewestWreckIsTheOnlyThingLeftToRead", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      const { finished, wreck } = stageFinishedAndNewerWreck(dir);
      rmSync(join(finished, "run-report.json"));

      const result = await runCliOk(["report"]);
      expect(htmlPathOf(result)).toBe(join(wreck, "report", "index.html"));
      expect(result.stdout).toContain("journal ");
      expect(result.stdout).toContain("unfinished");
    }));
});

describe.concurrent("a crashed run renders from its journal (R6)", () => {
  it("aRunThatDiedMidWalkStillOpensAsThePartialCrashedAfterStepView", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      crashAfterLastStep(soleRunDir(dir));

      const result = await runCliOk(["report"]);
      expect(result.stdout).toContain("journal ");
      expect(result.stdout).toContain("unfinished");
      const page = readFileSync(htmlPathOf(result), "utf8");
      expect(page).toContain("Partial report");
      expect(page).toContain(">UNFINISHED</span>");
      expect(page).toMatch(/stopped after \d+ completed steps?/);
      const pagesDir = pagesDirOf(result);
      const scenarioPages = readdirSync(pagesDir);
      expect(scenarioPages.length).toBeGreaterThan(0);
      for (const file of scenarioPages) {
        const scenarioPage = readFileSync(join(pagesDir, file), "utf8");
        expect(scenarioPage).toContain("Partial report");
        expect(scenarioPage).toContain("Gherkin steps");
      }
    }));

  it("aJournalThatReachedTheEndButPublishedNoReportSaysThatInstead", () =>
    withProject("executed", async ({ dir, runCliOk }) => {
      rmSync(join(soleRunDir(dir), "run-report.json"));

      const page = readFileSync(htmlPathOf(await runCliOk(["report"])), "utf8");
      expect(page).toContain("reached its final event but never published");
      expect(page).not.toContain("stopped after");
    }));
});

describe.concurrent("attest exec --report", () => {
  it("theRunEndsAndTheSameBuilderProducesThePageBesideTheRecord", () =>
    withProject("compiled", async ({ dir, runCliOk, openedUrls }) => {
      const result = await runCliOk(["exec", "--report"]);

      expect(result.stdout.indexOf("report ")).toBeLessThan(result.stdout.indexOf("html "));
      const html = htmlPathOf(result);
      const runDir = soleRunDir(dir);
      expect(html).toBe(join(runDir, "report", "index.html"));
      expect(readFileSync(html, "utf8")).toContain("Attest run ");
      const pagesDir = pagesDirOf(result);
      expect(pagesDir).toBe(join(runDir, "report", "scenarios"));
      expect(readdirSync(pagesDir)).toEqual(scenarioIdsOf(runDir).map((id) => `${id}.html`));
      expect(await openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
    }));

  it("execWithoutTheFlagWritesNoPageAtAll", () =>
    withProject("compiled", async ({ dir, runCliOk }) => {
      const result = await runCliOk(["exec"]);
      expect(result.stdout).not.toContain("html ");
      expect(existsSync(join(soleRunDir(dir), "report", "index.html"))).toBe(false);
    }));
});
