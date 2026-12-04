// This file shims the platform opener onto PATH: the no-TTY rule (print the path, do not open)
// is not observable in stdout, and the shim records each launch as a file on disk. It also
// keeps the suite from opening a real browser window.

import { spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseRunReport } from "../../src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const boardFixture = fileURLToPath(new URL("../fixtures/cli-app/", import.meta.url));
const RUNS_ROOT = join(".attest", "runs");

let stageRoot: string;
let openerDir: string;
let openerLog: string;
let ttyPreload: string;

beforeEach(() => {
  stageRoot = mkdtempSync(join(tmpdir(), "attest-report-html-"));
  openerDir = join(stageRoot, "bin");
  openerLog = join(stageRoot, "opened.txt");
  ttyPreload = join(stageRoot, "force-tty.mjs");
  mkdirSync(openerDir, { recursive: true });
  // `--import`, not a wrapper script: cli.ts only runs `main` when `process.argv[1]` is the CLI entry.
  writeFileSync(ttyPreload, "process.stdout.isTTY = true;\n");
  // Every name commands.ts can reach for, so a missed opener name shows up as a real browser
  // window, not a silently passing test.
  for (const name of ["open", "xdg-open", "cmd"]) {
    const shim = join(openerDir, name);
    writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(openerLog)}\n`);
    chmodSync(shim, 0o755);
  }
});

afterEach(() => {
  rmSync(stageRoot, { recursive: true, force: true });
});

function stage(): string {
  const dir = mkdtempSync(join(stageRoot, "proj-"));
  cpSync(boardFixture, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  return dir;
}

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(dir: string, args: string[]): CliResult {
  return spawnCli(dir, [cliEntry, ...args]);
}

// A spawned child's stdout is a pipe, so the preload flips `process.stdout.isTTY` to reach
// the interactive arm without a pty.
function runCliTty(dir: string, args: string[]): CliResult {
  return spawnCli(dir, ["--import", pathToFileURL(ttyPreload).href, cliEntry, ...args]);
}

function spawnCli(dir: string, nodeArgs: string[]): CliResult {
  const result = spawnSync("node", nodeArgs, {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PATH: `${openerDir}${delimiter}${process.env.PATH ?? ""}` },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runCliOk(dir: string, args: string[]): CliResult {
  const result = runCli(dir, args);
  if (result.status !== 0) {
    throw new Error(
      `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    );
  }
  return result;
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

// The opener child is detached and unref'd, so its write can land after the CLI exits: poll.
// A case asserting no launch pays the whole window on every pass, so it uses the short one;
// any launch is already in flight when `spawnSync` returns.
const OPEN_WAIT_MS = 3_000;
const NO_OPEN_WAIT_MS = 400;

function openedUrls(waitMs: number = OPEN_WAIT_MS): string[] {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (existsSync(openerLog)) {
      const lines = readFileSync(openerLog, "utf8")
        .split("\n")
        .filter((l) => l.length > 0);
      if (lines.length > 0) return lines;
    }
    // Synchronous wait: this helper is called from synchronous spawnSync tests.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return [];
}

describe("attest report builds the page and opens it only for a human", () => {
  it("reportWritesTheHtmlInsideTheRunAndKeepsTheSummaryItAlwaysPrinted", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);

    const result = runCliOk(dir, ["report"]);
    expect(result.stdout).toContain("run-report.json");
    expect(result.stdout).toContain("scenarios 1/1 passed");

    const html = htmlPathOf(result);
    expect(html).toBe(join(soleRunDir(dir), "report", "index.html"));
    const page = readFileSync(html, "utf8");
    expect(page).toContain("<!doctype html>");
    expect(page).toContain("Attest run ");
    expect(page).not.toContain("<script");
  });

  it("reportWritesOneScenarioPagePerInstanceBesideIndexAndPrintsWhereTheyAre", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const runDir = soleRunDir(dir);

    const result = runCliOk(dir, ["report"]);
    const pagesDir = pagesDirOf(result);
    expect(pagesDir).toBe(join(runDir, "report", "scenarios"));
    const ids = scenarioIdsOf(runDir);
    expect(ids.length).toBeGreaterThan(0);
    expect(readdirSync(pagesDir).sort()).toEqual(ids.map((id) => `${id}.html`).sort());
    const index = readFileSync(htmlPathOf(result), "utf8");
    for (const id of ids) expect(index).toContain(`href="scenarios/${id}.html"`);
    expect(result.stdout.indexOf("html ")).toBeLessThan(result.stdout.indexOf("pages "));
  });

  it("noTtyMeansThePathIsPrintedAndNoBrowserIsLaunched", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const result = runCliOk(dir, ["report"]);

    expect(htmlPathOf(result).length).toBeGreaterThan(0);
    expect(openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
  });

  it("aTerminalGetsThePageOpenedWithoutTypingAnyFlag", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);

    const result = runCliTty(dir, ["report"]);
    expect(result.status, result.stderr).toBe(0);
    const opened = openedUrls();
    const url = opened.find((u) => u.startsWith("file://"));
    expect(url, `opener saw ${JSON.stringify(opened)}`).toBeDefined();
    expect(decodeURIComponent(url as string)).toContain(htmlPathOf(result));
  });

  it("aTerminalThatAskedForNoPageOpensNothingItDoesNotHave", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);

    const result = runCliTty(dir, ["report", "--no-html"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("scenarios 1/1 passed");
    expect(openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
  });

  it("openAsksThePlatformOpenerForTheFileUrlOfTheBuiltPage", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const result = runCliOk(dir, ["report", "--open"]);

    const opened = openedUrls();
    expect(opened.length).toBeGreaterThan(0);
    // A `file://` URL, not a path: some openers treat a path as a search term.
    const url = opened.find((u) => u.startsWith("file://"));
    expect(url, `opener saw ${JSON.stringify(opened)}`).toBeDefined();
    expect(decodeURIComponent(url as string)).toContain(htmlPathOf(result));
  });

  it("reportNamesItsRunByIdOrByDirectory", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const runDir = soleRunDir(dir);
    const runId = basename(runDir);

    expect(htmlPathOf(runCliOk(dir, ["report", runId]))).toBe(join(runDir, "report", "index.html"));
    expect(htmlPathOf(runCliOk(dir, ["report", runDir]))).toBe(
      join(runDir, "report", "index.html"),
    );
  });

  it("aNamedRunThatDoesNotExistIsAnInfraFaultWithBothPathsItLookedAt", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const result = runCli(dir, ["report", "run_does_not_exist"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("run_does_not_exist");
    expect(result.stderr).toContain(RUNS_ROOT);
  });
});

describe("losing the page must not lose the run", () => {
  it("aPageThatCannotBeWrittenCostsTheHtmlAndNothingElse", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    // A file takes the report directory's name, so the build renders and then cannot land: a
    // read-only mount staged without chmod, which root ignores.
    writeFileSync(join(soleRunDir(dir), "report"), "not a directory\n");

    const result = runCli(dir, ["report"]);
    expect(result.stdout).toContain("run-report.json");
    expect(result.stdout).toMatch(/^run .+: passed$/m);
    expect(result.stdout).toContain("scenarios 1/1 passed");
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("could not be written");
    expect(result.stdout).not.toContain("html ");
    expect(result.stdout).not.toContain("pages ");
  });

  it("noHtmlPrintsTheSummaryAndWritesNothingIntoTheRunDirectory", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const runDir = soleRunDir(dir);

    const result = runCliOk(dir, ["report", "--no-html"]);
    expect(result.stdout).toContain("scenarios 1/1 passed");
    expect(result.stdout).not.toContain("html ");
    expect(result.stdout).not.toContain("pages ");
    expect(existsSync(join(runDir, "report"))).toBe(false);
    expect(openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
  });

  it("noHtmlContradictsTheFlagsThatAskForAPageRatherThanDroppingOne", () => {
    const dir = stage();
    expect(runCli(dir, ["report", "--no-html", "--open"]).status).toBe(1);
    expect(runCli(dir, ["exec", "--report", "--no-html"]).status).toBe(1);
  });
});

describe("a bare `attest report` picks the run worth reading", () => {
  // A finished run plus a journal-only wreck that is strictly newer, so a plain
  // newest-by-mtime scan would pick the wreck.
  function stageFinishedAndNewerWreck(): { dir: string; finished: string; wreck: string } {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    const finished = soleRunDir(dir);
    const wreck = cloneRunAs(dir, finished, "run_wreckage");
    crashAfterLastStep(wreck);
    const t0 = Date.UTC(2026, 7, 26, 9, 0, 0);
    setMtime(join(finished, "run-report.json"), t0);
    setMtime(join(finished, "events.jsonl"), t0);
    setMtime(join(wreck, "events.jsonl"), t0 + 600_000);
    return { dir, finished, wreck };
  }

  it("aRunThatFINISHEDWinsOverANewerJournalOnlyWreck", () => {
    // ADR-007: the presence of run-report.json, not its timestamp, decides which run is finished.
    const { dir, finished } = stageFinishedAndNewerWreck();

    const result = runCliOk(dir, ["report"]);
    expect(htmlPathOf(result)).toBe(join(finished, "report", "index.html"));
    expect(result.stdout).toContain("run-report.json");
    expect(result.stdout).not.toContain("journal ");
    expect(result.stdout).not.toContain("unfinished");
  });

  it("withNoFinishedRunAtAllTheNewestWreckIsTheOnlyThingLeftToRead", () => {
    const { dir, finished, wreck } = stageFinishedAndNewerWreck();
    rmSync(join(finished, "run-report.json"));

    const result = runCliOk(dir, ["report"]);
    expect(htmlPathOf(result)).toBe(join(wreck, "report", "index.html"));
    expect(result.stdout).toContain("journal ");
    expect(result.stdout).toContain("unfinished");
  });
});

describe("a crashed run renders from its journal (R6)", () => {
  it("aRunThatDiedMidWalkStillOpensAsThePartialCrashedAfterStepView", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    crashAfterLastStep(soleRunDir(dir));

    const result = runCliOk(dir, ["report"]);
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
  });

  it("aJournalThatReachedTheEndButPublishedNoReportSaysThatInstead", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    runCliOk(dir, ["exec"]);
    rmSync(join(soleRunDir(dir), "run-report.json"));

    const page = readFileSync(htmlPathOf(runCliOk(dir, ["report"])), "utf8");
    expect(page).toContain("reached its final event but never published");
    expect(page).not.toContain("stopped after");
  });
});

describe("attest exec --report", () => {
  it("theRunEndsAndTheSameBuilderProducesThePageBesideTheRecord", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    const result = runCliOk(dir, ["exec", "--report"]);

    expect(result.stdout.indexOf("report ")).toBeLessThan(result.stdout.indexOf("html "));
    const html = htmlPathOf(result);
    const runDir = soleRunDir(dir);
    expect(html).toBe(join(runDir, "report", "index.html"));
    expect(readFileSync(html, "utf8")).toContain("Attest run ");
    const pagesDir = pagesDirOf(result);
    expect(pagesDir).toBe(join(runDir, "report", "scenarios"));
    expect(readdirSync(pagesDir)).toEqual(scenarioIdsOf(runDir).map((id) => `${id}.html`));
    expect(openedUrls(NO_OPEN_WAIT_MS)).toEqual([]);
  });

  it("execWithoutTheFlagWritesNoPageAtAll", () => {
    const dir = stage();
    runCliOk(dir, ["compile"]);
    const result = runCliOk(dir, ["exec"]);
    expect(result.stdout).not.toContain("html ");
    expect(existsSync(join(soleRunDir(dir), "report", "index.html"))).toBe(false);
  });
});
