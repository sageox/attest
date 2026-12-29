import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { initCommand } from "../../src/cli/init.js";
import { PlanArtifactSchema, sha256ContentHashForFile } from "../../src/compiler/index.js";
import { parseCorpusSnapshot, parseProjectBundleManifest } from "../../src/contracts/index.js";
import { CORPUS_SNAPSHOT_FILENAME } from "../../src/events/index.js";
import { ATTEST_VERSION, ENGINE_NAME, exportFrozenRun, parseRunReport } from "../../src/index.js";
import { parseRunAdmission } from "../../src/publication/admission.js";
import {
  PUBLICATION_CORPUS_HASH_EXTENSION,
  RUN_ADMISSION_FILENAME,
  scenarioKey,
} from "../../src/publication/index.js";
import { ECHO_PACKAGE, installEchoPackage } from "../helpers/executor-package-fixture.js";

const receivedFilesSchema = z
  .object({
    locations: z.array(z.string()),
    manifest: z.object({ kind: z.literal("text"), text: z.string() }).strict(),
    browser: z.strictObject({ mode: z.enum(["real", "render"]) }).nullable(),
    executorPackages: z.array(z.strictObject({ name: z.string(), version: z.string() })),
  })
  .strict();

// Spawns the built dist CLI rather than importing it: that is what proves the shipped bin, the
// TS loader and the embedded orchestrator work together on stock Node.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const boardFixture = fileURLToPath(new URL("../fixtures/cli-app/", import.meta.url));
const webFixture = fileURLToPath(new URL("../fixtures/cli-web-app/", import.meta.url));
// Two personas and two scenarios, so one run can mix a bootstrap fault with a
// business-assertion failure.
const gangFixture = fileURLToPath(new URL("../fixtures/cli-gang-app/", import.meta.url));
const noBackendFixture = fileURLToPath(new URL("../fixtures/no-backend-app/", import.meta.url));

// Shared read-only templates compiled once in beforeAll so individual tests
// don't repeat identical `compile` / baseline `exec` subprocesses.
let templateRoot: string;
let compiledTemplates: Map<string, string>;
let executedBoardTemplate: { dir: string; runName: string };
const createdDirs: string[] = [];

function makeTempDir(prefix = "attest-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function stageInto(fixtureDir: string, dir: string): string {
  cpSync(fixtureDir, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  return dir;
}

// Symlinks `@sageox/attest` to the repo so the fixture resolves the framework by its published
// specifier while running the current build.
function stage(fixtureDir: string, parentDir?: string): string {
  const dir = parentDir ? mkdtempSync(join(parentDir, "proj-")) : makeTempDir("attest-cli-proj-");
  return stageInto(fixtureDir, dir);
}

function stageCompiled(fixtureDir: string): string {
  const tpl = compiledTemplates.get(fixtureDir);
  if (tpl === undefined) throw new Error(`no compiled template for ${fixtureDir}`);
  const dir = makeTempDir("attest-cli-proj-");
  cpSync(tpl, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

function stageExecutedBoard(): { dir: string; runDir: string } {
  const dir = makeTempDir("attest-cli-proj-");
  cpSync(executedBoardTemplate.dir, dir, { recursive: true, verbatimSymlinks: true });
  return { dir, runDir: join(dir, ".attest", "runs", executedBoardTemplate.runName) };
}

function stageEmpty(): string {
  const dir = makeTempDir("attest-cli-empty-");
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  return dir;
}

function findFiles(root: string, matches: (name: string) => boolean): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(full, matches));
    else if (matches(entry.name)) out.push(full);
  }
  return out;
}

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

// Async `spawn` rather than `spawnSync` so concurrent tests overlap child processes across cores.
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
      reject(new Error(`attest ${args.join(" ")} timed out after 60s`));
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

async function runCliOk(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<CliResult> {
  const result = await runCli(dir, args, env);
  if (result.status !== 0) {
    throw new Error(
      `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    );
  }
  return result;
}

function snapshotBeside(reportPath: string) {
  return parseCorpusSnapshot(
    JSON.parse(readFileSync(join(dirname(reportPath), CORPUS_SNAPSHOT_FILENAME), "utf8")),
  );
}

function reportPathOf(result: CliResult): string {
  const match = /^report (.+)$/m.exec(result.stdout);
  expect(
    match,
    `no report line in stdout:\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
  ).not.toBeNull();
  return (match as RegExpMatchArray)[1];
}

beforeAll(async () => {
  templateRoot = mkdtempSync(join(tmpdir(), "attest-cli-tpl-"));
  const fixtures = [
    ["board", boardFixture],
    ["web", webFixture],
    ["gang", gangFixture],
  ] as const;
  compiledTemplates = new Map();
  await Promise.all(
    fixtures.map(async ([name, fixtureDir]) => {
      const dir = join(templateRoot, `compiled-${name}`);
      stageInto(fixtureDir, dir);
      await runCliOk(dir, ["compile"]);
      compiledTemplates.set(fixtureDir, dir);
    }),
  );
  const execDir = join(templateRoot, "executed-board");
  cpSync(compiledTemplates.get(boardFixture) as string, execDir, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const execRes = await runCliOk(execDir, ["exec"]);
  executedBoardTemplate = { dir: execDir, runName: basename(dirname(reportPathOf(execRes))) };
});

afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.concurrent("attest CLI porcelain", () => {
  it("compileEmitsArtifactsAndManifest: compile exits 0 and names the emitted paths", async () => {
    const dir = stage(boardFixture);
    const result = await runCli(dir, ["compile"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("compiled compiled/greeting.plan.json");
    expect(result.stdout).toContain("manifest compiled/selection.manifest.json");
  });

  it("compile warns about every unmatched scenario while retaining the matched selection", async () => {
    const dir = stage(boardFixture);
    appendFileSync(
      join(dir, "acceptance/features/greeting.feature"),
      `
  Scenario: Missing email alias
    When Casey changes her email

  Scenario: Missing password alias
    When Casey changes her password

  @wip
  Scenario: Future passkey support
    When Casey confirms with a passkey
`,
    );
    const result = await runCliOk(dir, ["compile"]);
    expect(result.stderr).toContain("WARNING: 2 scenario(s) excluded");
    expect(result.stderr).toContain(
      'features/greeting.feature: scenario "Missing email alias" excluded (unmatched-step): "Casey changes her email"',
    );
    expect(result.stderr).toContain(
      'scenario "Missing password alias" excluded (unmatched-step): "Casey changes her password"',
    );
    expect(result.stderr).toContain("attest compile --strict");
    expect(result.stderr).toContain(
      "remedy: each step must match an alias in a business action or verification file (the `aliases:` list in its front matter)",
    );
    expect(result.stderr).not.toMatch(/\bL2\b/);
    expect(result.stderr).not.toContain("Future passkey support");
    expect(result.stdout).toContain("scenarios: 1 selected, 3 excluded (1 by tag, 2 unmatched)");
    const artifact = PlanArtifactSchema.parse(
      JSON.parse(readFileSync(join(dir, "acceptance/compiled/greeting.plan.json"), "utf8")),
    );
    expect(artifact.scenarios.map(({ name }) => name)).toEqual(["Casey posts a greeting"]);
    expect(artifact.excluded.map(({ name, reason }) => ({ name, reason }))).toEqual([
      { name: "Missing email alias", reason: "unmatched-step" },
      { name: "Missing password alias", reason: "unmatched-step" },
      { name: "Future passkey support", reason: "tag" },
    ]);
  });

  it.each([false, true])(
    "strict compile refuses unmatched exclusions before writing (existing artifacts: %s)",
    async (existing) => {
      const dir = existing ? stageCompiled(boardFixture) : stage(boardFixture);
      const compiledDir = join(dir, "acceptance/compiled");
      const oldFiles = existing
        ? new Map(
            readdirSync(compiledDir).map((name) => [name, readFileSync(join(compiledDir, name))]),
          )
        : undefined;
      appendFileSync(
        join(dir, "acceptance/features/greeting.feature"),
        `
  Scenario: Missing email alias
    When Casey changes her email
`,
      );
      const result = await runCli(dir, ["compile", "--strict"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("strict compilation failed");
      expect(result.stderr).toContain(
        'features/greeting.feature: scenario "Missing email alias" excluded (unmatched-step): "Casey changes her email"',
      );
      expect(result.stdout).toBe("");
      if (oldFiles) {
        expect(
          new Map(
            readdirSync(compiledDir).map((name) => [name, readFileSync(join(compiledDir, name))]),
          ),
        ).toEqual(oldFiles);
      } else {
        expect(existsSync(compiledDir)).toBe(false);
      }
    },
  );

  it("strict compile preserves configured pending and wip exclusions", async () => {
    const dir = stage(boardFixture);
    const app = join(dir, "attest.server.ts");
    writeFileSync(
      app,
      readFileSync(app, "utf8").replace(
        'excludedTags: ["@wip"]',
        'excludedTags: ["@pending", "@wip"]',
      ),
    );
    appendFileSync(
      join(dir, "acceptance/features/greeting.feature"),
      `
  @pending
  Scenario: Future passkey support
    When Casey confirms with a passkey

  @wip
  Scenario: Email change in progress
    When Casey changes her email
`,
    );
    const result = await runCliOk(dir, ["compile", "--strict"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("scenarios: 1 selected, 2 excluded (2 by tag, 0 unmatched)");
    const artifact = PlanArtifactSchema.parse(
      JSON.parse(readFileSync(join(dir, "acceptance/compiled/greeting.plan.json"), "utf8")),
    );
    expect(artifact.scenarios.map(({ name }) => name)).toEqual(["Casey posts a greeting"]);
    expect(artifact.excluded.map(({ name, reason }) => ({ name, reason }))).toEqual([
      { name: "Future passkey support", reason: "tag" },
      { name: "Email change in progress", reason: "tag" },
    ]);
  });

  it("compile rejects invalid alias structure with its source path", async () => {
    const dir = stage(boardFixture);
    const doc = join(dir, "acceptance/business-actions/post-greeting.md");
    writeFileSync(
      doc,
      `---
aliases:
  primary: "not a list"
---
`,
    );
    const result = await runCli(dir, ["compile"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`${doc}: invalid YAML frontmatter:`);
    expect(result.stderr).toContain(
      "aliases must be a list of non-empty strings or a map of such lists",
    );
    expect(existsSync(join(dir, "acceptance/compiled"))).toBe(false);
  });

  it("rejects --strict on commands that cannot enforce it", async () => {
    const result = await runCli(stageEmpty(), ["verify", "--strict"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--strict is a compile option");
  });

  it("verifyFreshExitsZero: a just-compiled corpus verifies fresh", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["verify"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("fresh");
  });

  it("verifyStaleArtifactsExitsThreeWithPerClassDetail: drift a feature → verify exits 3", async () => {
    const dir = stageCompiled(boardFixture);
    appendFileSync(join(dir, "acceptance", "features", "greeting.feature"), "\n# drift\n");

    const result = await runCli(dir, ["verify"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("stale");
    expect(result.stderr).toContain("[feature]");
  });

  it("execHappyPathRunsThroughFakeProviderAndWritesReport: exit 0 + passed report", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost"]);
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));

    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios).toHaveLength(1);
    const steps = report.scenarios[0].report.steps;
    expect(steps.map((s) => s.status)).toEqual(["passed", "passed"]);
    expect(steps[0].operations[0]?.envelope?.data).toEqual({
      posted: true,
      echoed: "echo:posted:general",
    });
    expect(steps[1].operations[0]?.envelope?.data).toEqual({ welcomed: true });
    expect(report.network).toEqual({ allowHosts: [], enforced: false, unrestricted: false });
    expect(report.browser).toBeUndefined();
    expect(report.engine).toEqual({
      name: ENGINE_NAME,
      version: ATTEST_VERSION,
      corpusRoot: "acceptance",
      corpusHash: sha256ContentHashForFile(
        join(dir, "acceptance", "compiled", "selection.manifest.json"),
      ),
    });
  });

  it("execWithTheGateOffAndNoManifestStatesANullCorpusHash: no committed corpus is a stated fact", async () => {
    const dir = stageCompiled(boardFixture);
    rmSync(join(dir, "acceptance", "compiled", "selection.manifest.json"));
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost"], {
      ATTEST_FIXTURE_GATE_OFF: "1",
    });
    expect(result.status, result.stderr).toBe(0);
    const report = parseRunReport(JSON.parse(readFileSync(reportPathOf(result), "utf8")));
    expect(report.engine.corpusHash).toBeNull();
    expect(report.engine.corpusRoot).toBe("acceptance");
  });

  it("execWithNoConfiguredBackendFailsInsteadOfRunningInTheHostProcess: exit 2 naming the remedy (ADR-004 D11)", async () => {
    const dir = stage(noBackendFixture);
    // Compile first, so the refusal below cannot be a corpus problem: the only thing wrong with
    // this project is that it configures no backend.
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no session backend is configured");
    expect(result.stderr).toContain("useSessionProvider");
    expect(result.stderr).toContain("attest.server.ts");
    expect(result.stderr).toContain("@sageox/attest/backends/shuru");
    expect(result.stdout).not.toMatch(/^report /m);
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execRefusesAMissingBackendBeforeTheFreshnessGate: the configuration error is the one the user is told about", async () => {
    // This fixture is never compiled, so the stale-artifact gate would refuse first (exit 3) if
    // the backend check ran after it.
    const dir = stage(noBackendFixture);
    const result = await runCli(dir, ["exec"]);
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain("stale");
  });

  it("execRefusesADeclaredAllowlistTheLocalBackendCannotEnforce: exit 2 before any session starts", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost"], {
      ATTEST_FIXTURE_ALLOW_HOSTS: "api.example.com,cdn.example.com",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("api.example.com");
    expect(result.stderr).toContain("enforcesNetworkAllowlist");
    expect(result.stderr).toContain("remedy");
    expect(result.stdout).not.toContain("report ");
  });

  it("execRoutesSubprocEvidenceUnderTheRunDirectory: subprocess logs land next to the run report, not in os tmpdir", async () => {
    // Proves the subproc log is written under <artifactsRoot>/<runId>/<sessionId>/subproc, not that
    // the CLI routes evidence: it sits beside run-report.json only because the fixture points its
    // adapter's `artifactsRoot` at the same runs root (ADR-004 D7). `--runs-root` relocates the run
    // report only, so no flag is passed.
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"]);
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    const runDir = dirname(reportPath); // <runsRoot>/<runId>
    const subprocLogs = findFiles(runDir, (name) => name.endsWith(".log")).filter((p) =>
      p.split("/").includes("subproc"),
    );
    expect(subprocLogs.length).toBeGreaterThan(0);
    for (const logPath of subprocLogs) {
      expect(logPath.startsWith(runDir)).toBe(true);
      expect(logPath).not.toContain(join(tmpdir(), "attest-orchestrator"));
    }
    expect(readFileSync(subprocLogs[0], "utf8")).toContain("# subproc invocation");
  });

  it("execRelocatesCapturedEvidenceWithTheRunsRootFlag: --runs-root moves the evidence, not just the report", async () => {
    // The fixture's adapter is pointed at a third directory (its own artifactsRoot, ADR-004 D7), so
    // co-location cannot make this pass: the only path from the guest's bytes to the runs root is the pull.
    const dir = stageCompiled(boardFixture);
    const backendRoot = makeTempDir("backend-artifacts-");
    const runsRoot = makeTempDir("relocated-runs-");

    const result = await runCli(dir, ["exec", "--runs-root", runsRoot], {
      ATTEST_CLI_RUNS_ROOT: backendRoot,
    });
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    expect(reportPath.startsWith(runsRoot)).toBe(true);
    expect(findFiles(backendRoot, (name) => name.endsWith(".log")).length).toBeGreaterThan(0);

    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    const scenario = report.scenarios[0];
    expect(scenario).toBeDefined();
    const persona = scenario?.report.sessions[0]?.persona;
    expect(persona).toBeDefined();
    const evidenceRoot = join(
      runsRoot,
      report.runId,
      "scenarios",
      scenario?.scenarioInstanceId ?? "",
      persona ?? "",
    );
    const pulled = findFiles(evidenceRoot, (name) => name.endsWith(".log"));
    expect(pulled.length).toBeGreaterThan(0);
    // Asked across every pulled `.log`, not `pulled[0]`: `findFiles` yields `readdirSync` order,
    // which depends on the platform and filesystem.
    expect(
      pulled.some((file) => readFileSync(file, "utf8").includes("# subproc invocation")),
      `no pulled .log carried the subproc transcript header: ${pulled.join(", ")}`,
    ).toBe(true);
    expect(
      scenario?.report.diagnostics.filter((d) => d.code.endsWith("evidence-pull-failed")),
    ).toEqual([]);
  });

  it("execRefusesStaleArtifactsWithVerifyExitCode: mutate a feature → exec exits 3", async () => {
    const dir = stageCompiled(boardFixture);
    appendFileSync(join(dir, "acceptance", "features", "greeting.feature"), "\n# drift\n");

    const result = await runCli(dir, ["exec"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("stale");
    expect(result.stderr).toContain("[feature]");
    expect(result.stderr).toContain("attest compile");
    // Pins the primary pre-session freshness gate: expandCorpus has a second stale guard
    // ("refusing to expand ...") that satisfies the assertions above on its own. This phrase comes
    // only from the gate that refuses before any session standup.
    expect(result.stderr).toContain("refusing to run");
  });

  it("execScenarioFailureExitsRunFailedNotInfra: a failed assertion → exit 4", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(result.status).toBe(4);
    expect(result.stdout).toContain("failed");

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).toBe("failed");
    expect(report.scenarios[0].report.steps[0].status).toBe("failed");
  });

  it("execBootstrapFaultExitsInfraNotRunFailed: a provider/daemon standup fault → exit 2", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_BOOT: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("bootstrap failed");

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).not.toBe("passed");
    const scenario = report.scenarios[0];
    expect(scenario.report.outcome).toBe("unknown");
    expect(scenario.report.diagnostics.map((d) => d.code)).toContain(
      "attest.runner.gang-bootstrap-failed",
    );
    expect(scenario.report.steps.every((s) => s.status === "skipped")).toBe(true);
  });

  it("execTeardownFaultOnPassingRunExitsInfraNotRunFailed: an all-passing run whose session teardown throws → exit 2, not 4", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_TEARDOWN: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("session lifecycle/teardown fault");

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).not.toBe("passed");
    expect(report.scenarios[0].report.outcome).toBe("passed");
    expect(report.scenarios[0].report.steps.every((s) => s.status === "passed")).toBe(true);
  });

  it("execHonorsAbsoluteRunsRoot: an absolute --runs-root receives the run report verbatim, not a cwd-mirrored phantom", async () => {
    const dir = stageCompiled(boardFixture);
    const runsRoot = makeTempDir("runs-");
    const result = await runCli(dir, ["exec", "--runs-root", runsRoot]);
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    expect(reportPath.startsWith(runsRoot)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    expect(existsSync(join(dir, runsRoot))).toBe(false);
  });

  // Every case stages a second feature beside the fixture's own: a run that selects everything
  // is indistinguishable from one that ignored the filter.

  const TAGGED_SCENARIO = "Drew posts a smoke greeting";

  function addTaggedFeature(dir: string): void {
    writeFileSync(
      join(dir, "acceptance", "features", "tagged.feature"),
      [
        "Feature: Tagged greetings",
        "",
        "  @smoke",
        `  Scenario: ${TAGGED_SCENARIO}`,
        "    When Drew posts a greeting",
        "    Then Drew should see a welcome note",
        "",
      ].join("\n"),
    );
  }

  function reportOf(result: CliResult) {
    return parseRunReport(JSON.parse(readFileSync(reportPathOf(result), "utf8")));
  }

  it("execPositionalFeatureRunsOnlyThatFeature: `attest exec <file.feature>` narrows the run to that feature", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    // Baseline: unscoped, both features run.
    expect(reportOf(await runCliOk(dir, ["exec"])).scenarios).toHaveLength(2);

    for (const scope of ["greeting.feature", "acceptance/features/greeting.feature"]) {
      const report = reportOf(await runCliOk(dir, ["exec", scope]));
      expect(report.finalizeStatus).toBe("passed");
      expect(report.scenarios.map((s) => s.feature)).toEqual(["features/greeting.feature"]);
    }
  });

  it("execDoubleStarGlobReachesTopLevelFeatures: `features/**/*.feature` selects a flat tree's features too", async () => {
    // `**/` means zero or more directories, so it must match on a flat tree.
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    for (const scope of ["features/**/*.feature", "**/*.feature"]) {
      const report = reportOf(await runCliOk(dir, ["exec", scope]));
      expect(report.scenarios.map((s) => s.feature).sort()).toEqual([
        "features/greeting.feature",
        "features/tagged.feature",
      ]);
    }
  });

  it("execScopeThatNamesNothingExitsInfra: a feature path that does not exist refuses the run", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec", "no-such.feature"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no feature file "no-such.feature"');
    expect(result.stdout).not.toContain("run ");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execTagFilterSelectsByTag: --tag runs only tagged scenarios, with the leading @ optional", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    for (const tag of ["smoke", "@smoke"]) {
      const result = await runCliOk(dir, ["exec", "--tag", tag]);
      expect(result.stdout).toContain("selected --tag @smoke: 1 scenario(s)\n");
      const report = reportOf(result);
      expect(report.scenarios.map((s) => s.report.scenario)).toEqual([TAGGED_SCENARIO]);
    }
  });

  it("execStatesWhatEachSelectorAdmitted: composed selectors each print their scenario count before the run line", async () => {
    // The --scenario count is taken under the --tag it ANDs with and counts scenario instances,
    // not expanded plans: the tagged scenario has two steps, so a plan count would print 2.
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCliOk(dir, ["exec", "--tag", "smoke", "--scenario", TAGGED_SCENARIO]);
    const lines = result.stdout.split("\n");
    const tagLine = lines.indexOf("selected --tag @smoke: 1 scenario(s)");
    const nameLine = lines.indexOf(`selected --scenario "${TAGGED_SCENARIO}": 1 scenario(s)`);
    const runLine = lines.findIndex((line) => line.startsWith("run "));
    expect(tagLine).toBeGreaterThanOrEqual(0);
    expect(nameLine).toBeGreaterThan(tagLine);
    expect(runLine).toBeGreaterThan(nameLine);
  });

  it("execTagZeroMatchExitsInfraListingTagsInScope: a tag matching nothing dispatches nothing", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec", "--tag", "nope"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--tag @nope matched no runnable scenario in scope");
    expect(result.stderr).toContain("tags in scope: @smoke");
    expect(result.stdout).not.toContain("run ");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execScenarioFilterSelectsTheExactName: --scenario runs only the named scenario", async () => {
    const dir = stageCompiled(gangFixture);
    expect(reportOf(await runCliOk(dir, ["exec"])).scenarios).toHaveLength(2);
    const result = await runCliOk(dir, ["exec", "--scenario", "Casey posts a greeting"]);
    expect(result.stdout).toContain(
      'selected --scenario "Casey posts a greeting": 1 scenario(s)\n',
    );
    const report = reportOf(result);
    expect(report.scenarios.map((s) => s.report.scenario)).toEqual(["Casey posts a greeting"]);

    const both = await runCliOk(dir, [
      "exec",
      "--scenario",
      "Drew posts a greeting",
      "--scenario",
      "Casey posts a greeting",
    ]);
    expect(both.stdout).toContain(
      'selected --scenario "Drew posts a greeting": 1 scenario(s)\n' +
        'selected --scenario "Casey posts a greeting": 1 scenario(s)\n',
    );
  });

  it("execUnmatchedScenarioNameExitsInfraEvenWhenASiblingMatched: per-name, not run-wide", async () => {
    const dir = stageCompiled(gangFixture);
    const result = await runCli(dir, [
      "exec",
      "--scenario",
      "Casey posts a greeting",
      "--scenario",
      "No Such Scenario",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('"No Such Scenario"');
    expect(result.stderr).toContain(
      'scenarios in scope: "Casey posts a greeting", "Drew posts a greeting"',
    );
    expect(result.stdout).not.toContain("run ");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execScenarioFilterCannotResurrectATagExcludedScenario: --scenario ANDs with --tag", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, [
      "exec",
      "--tag",
      "smoke",
      "--scenario",
      "Casey posts a greeting",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('matched no runnable scenario for "Casey posts a greeting"');
    const inScope = result.stderr.split("\n").find((line) => line.includes("scenarios in scope"));
    expect(inScope).toBe(`  scenarios in scope under --tag @smoke: "${TAGGED_SCENARIO}"`);
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  const WIP_SCENARIO = "Casey posts a greeting that is not built yet";

  function addWipFeature(dir: string): void {
    writeFileSync(
      join(dir, "acceptance", "features", "wip.feature"),
      [
        "Feature: Parked greetings",
        "",
        "  @wip",
        `  Scenario: ${WIP_SCENARIO}`,
        "    When Casey posts a greeting",
        "    Then Casey should see a welcome note",
        "",
      ].join("\n"),
    );
  }

  it("execSelectorsCannotResurrectACompileTimeExclusion: a @wip scenario is neither selectable nor in scope", async () => {
    // excludedTags drops the scenario from the artifact at compile time, so no selector can see it.
    const dir = stage(boardFixture);
    addWipFeature(dir);
    await runCliOk(dir, ["compile"]);

    const byName = await runCli(dir, ["exec", "--scenario", WIP_SCENARIO]);
    expect(byName.status).toBe(2);
    expect(byName.stderr).toContain(`matched no runnable scenario for "${WIP_SCENARIO}"`);
    const inScope = byName.stderr.split("\n").find((line) => line.includes("scenarios in scope:"));
    expect(inScope).toBe('  scenarios in scope: "Casey posts a greeting"');

    const byTag = await runCli(dir, ["exec", "--tag", "wip"]);
    expect(byTag.status).toBe(2);
    expect(byTag.stderr).toContain("tags in scope: (none)");
    expect(byTag.stderr).toContain(
      "@wip is excluded at compile time by compiler.excludedTags in the app file",
    );
    const typo = await runCli(dir, ["exec", "--tag", "wipp"]);
    expect(typo.status).toBe(2);
    expect(typo.stderr).not.toContain("excluded at compile time");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execUnfilteredEmptySelectionIsRefusedBeforeAnySession: a scope whose every scenario is compile-time excluded", async () => {
    const dir = stage(boardFixture);
    addWipFeature(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec", "wip.feature"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no runnable scenario selected — nothing to run");
    expect(result.stderr).toContain("compiler.excludedTags");
    expect(result.stderr).not.toContain("--var");
    expect(result.stdout).not.toContain("run ");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
    expect(findFiles(dir, (name) => name === CORPUS_SNAPSHOT_FILENAME)).toEqual([]);
    // A failing warm-up is armed to prove the refusal comes ahead of it.
    const warmed = await runCli(dir, ["exec", "wip.feature"], { ATTEST_FIXTURE_WARMUP: "fail" });
    expect(warmed.status).toBe(2);
    expect(warmed.stderr).toContain("no runnable scenario selected — nothing to run");
    expect(warmed.stderr).not.toContain("blocked");
    expect(warmed.stdout).not.toContain("warm-up");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execRecordsTheReferencesTheAppNames: each first-parent commit carries what the app's pattern captures", async () => {
    const dir = stage(boardFixture);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    await runCliOk(dir, ["compile"]);
    // History is recorded only from a clean checkout, so the run's own files stay ignored.
    writeFileSync(join(dir, ".gitignore"), ".attest/\nnode_modules/\n");
    git("init", "--initial-branch=main");
    git("add", "-A");
    git(
      ...["-c", "user.name=Attest CLI test", "-c", "user.email=attest@example.test"],
      ...["-c", "commit.gpgsign=false", "commit", "--quiet"],
      ...["-m", "feat: greeting board\n\nRefs: PROJ-42\nRefs: PROJ-7"],
    );
    const head = git("rev-parse", "HEAD");

    const result = await runCliOk(dir, ["exec", "--base-url", "http://localhost"], {
      ATTEST_FIXTURE_FIRST_PARENT_REFERENCES: "Refs: (\\S+)",
    });
    const admission = parseRunAdmission(
      JSON.parse(readFileSync(join(dirname(reportPathOf(result)), RUN_ADMISSION_FILENAME), "utf8")),
    );

    expect(admission.git.dirty).toBe(false);
    expect(admission.git.firstParent).toEqual([`${head} PROJ-42 PROJ-7`]);
  });

  it("execAdmitsRunsUnderAStableCorpusScope: published scenario keys survive a corpus edit between runs", async () => {
    const repoDir = makeTempDir("attest-cli-git-");
    const dir = stage(boardFixture, repoDir);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
      expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
    };
    git("init", "--initial-branch=main");
    git("remote", "add", "origin", "git@github.com:example-org/board-repo.git");
    const corpusKey = `attest:example-org/board-repo:${basename(dir)}/acceptance/features`;
    const runAndExport = async () => {
      await runCliOk(dir, ["compile"]);
      const runDir = dirname(
        reportPathOf(await runCliOk(dir, ["exec", "--base-url", "http://localhost"])),
      );
      const admission = parseRunAdmission(
        JSON.parse(readFileSync(join(runDir, RUN_ADMISSION_FILENAME), "utf8")),
      );
      const { run } = await exportFrozenRun({
        runDir,
        outDir: makeTempDir("export-"),
      });
      return { admission, run };
    };

    const first = await runAndExport();
    appendFileSync(
      join(dir, "acceptance", "business-actions", "post-greeting.md"),
      "\nReworded between runs.\n",
    );
    const second = await runAndExport();

    const firstHash = first.run.extensions[PUBLICATION_CORPUS_HASH_EXTENSION];
    const secondHash = second.run.extensions[PUBLICATION_CORPUS_HASH_EXTENSION];
    expect(firstHash).toMatch(/^sha256:/);
    expect(secondHash).toMatch(/^sha256:/);
    expect(secondHash).not.toBe(firstHash);
    expect(first.admission.corpusKey).toBe(corpusKey);
    expect(second.admission.corpusKey).toBe(corpusKey);
    expect(first.run.corpus.key).toBe(corpusKey);
    expect(second.run.corpus.key).toBe(corpusKey);
    const keys = (run: typeof first.run) =>
      run.outcomes.map((outcome) => (outcome.instance as { scenario_key: string }).scenario_key);
    expect(keys(first.run)).toEqual([
      scenarioKey(
        corpusKey,
        "features/greeting.feature",
        "Greeting board",
        null,
        "Casey posts a greeting",
      ),
    ]);
    expect(keys(second.run)).toEqual(keys(first.run));
  });

  it("execWritesTheCorpusSnapshotBesideTheRunReport: the whole corpus, stamped with the run id and the report's corpus hash", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCliOk(dir, ["exec", "--base-url", "http://localhost"]);
    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    const snapshot = snapshotBeside(reportPath);

    expect(snapshot.runId).toBe(report.runId);
    expect(snapshot.corpusHash).toBe(
      sha256ContentHashForFile(join(dir, "acceptance", "compiled", "selection.manifest.json")),
    );
    expect(snapshot.corpusHash).toBe(report.engine.corpusHash);
    expect(snapshot.selection).toEqual({ features: [], tags: [], scenarios: [] });
    expect(snapshot.compiler).toMatchObject({
      excludedTags: ["@wip"],
      featuresDir: "features",
      compiledRoot: "compiled",
    });
    expect(snapshot.features).toHaveLength(1);
    const greeting = snapshot.features[0];
    expect(greeting).toMatchObject({
      path: "features/greeting.feature",
      capability: "",
      title: "Greeting board",
      titleSource: "authored",
      plan: { status: "present", path: "compiled/greeting.plan.json" },
    });
    expect(greeting?.scenarios.map((s) => [s.name, s.status.kind, s.scenarioInstanceId])).toEqual([
      ["Casey posts a greeting", "compiled", report.scenarios[0]?.scenarioInstanceId],
    ]);
    expect(snapshot.diagnostics).toEqual([]);
  });

  it("execScopedRunSnapshotsTheWholeCorpusAndRecordsTheScope: the out-of-scope feature is in the snapshot, not the report", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    const scoped = await runCliOk(dir, ["exec", "greeting.feature"]);
    const report = reportOf(scoped);
    const snapshot = snapshotBeside(reportPathOf(scoped));
    expect(report.scenarios.map((s) => s.feature)).toEqual(["features/greeting.feature"]);
    expect(snapshot.features.map((f) => f.path)).toEqual([
      "features/greeting.feature",
      "features/tagged.feature",
    ]);
    expect(snapshot.selection.features).toEqual(["features/greeting.feature"]);
    const tagged = snapshot.features[1]?.scenarios[0];
    expect(tagged).toMatchObject({
      name: TAGGED_SCENARIO,
      status: { kind: "compiled" },
      tags: { own: ["@smoke"], merged: ["@smoke"] },
    });
    expect(report.scenarios.map((s) => s.scenarioInstanceId)).not.toContain(
      tagged?.scenarioInstanceId,
    );

    const filtered = await runCliOk(dir, ["exec", "--tag", "smoke", "--scenario", TAGGED_SCENARIO]);
    expect(snapshotBeside(reportPathOf(filtered)).selection).toEqual({
      features: [],
      tags: ["@smoke"],
      scenarios: [TAGGED_SCENARIO],
    });
  });

  it("execWipScenarioIsSnapshottedAsExcludedTag: a compile-time exclusion is a pending fact in the snapshot", async () => {
    const dir = stage(boardFixture);
    addWipFeature(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCliOk(dir, ["exec"]);
    const snapshot = snapshotBeside(reportPathOf(result));
    const wip = snapshot.features.find((f) => f.path === "features/wip.feature");
    expect(wip?.plan.status).toBe("present");
    expect(wip?.scenarios).toEqual([
      expect.objectContaining({
        name: WIP_SCENARIO,
        kind: "scenario",
        tags: { own: ["@wip"], merged: ["@wip"] },
        status: { kind: "excluded-tag", excludedTags: ["@wip"] },
      }),
    ]);
  });

  it("execFailedRunStillHasTheSnapshot: written before dispatch, so the exit-4 run carries it too", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_POST: "1" });
    expect(result.status).toBe(4);
    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).toBe("failed");
    expect(snapshotBeside(reportPath).runId).toBe(report.runId);
  });

  it("execNeverFoldsVarValuesIntoTheSnapshot: --var seeds substitutions and lands in no committed-shaped file", async () => {
    const SECRET = "hunter2-k9q";
    const dir = stageCompiled(boardFixture);
    const result = await runCliOk(dir, ["exec", "--var", `SECRET=${SECRET}`]);
    const reportPath = reportPathOf(result);
    // The raw-bytes check covers the whole artifact (keys, diagnostics text), which a typed walk
    // of known fields cannot.
    const snapshot = snapshotBeside(reportPath);
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    const bytes = readFileSync(join(dirname(reportPath), CORPUS_SNAPSHOT_FILENAME), "utf8");
    expect(bytes).not.toContain(SECRET);
    expect(bytes).not.toContain("SECRET");
  });

  it("execFreshnessGateStillFiresUnderAScope: drift OUTSIDE the scope still refuses the scoped run", async () => {
    const dir = stage(boardFixture);
    addTaggedFeature(dir);
    await runCliOk(dir, ["compile"]);
    appendFileSync(join(dir, "acceptance", "features", "tagged.feature"), "\n# drift\n");
    const result = await runCli(dir, ["exec", "greeting.feature"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("compiled artifacts are stale");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  // The fixture declares its warm-up only under ATTEST_FIXTURE_WARMUP: `pass` asserts what the
  // echo path returns, `fail` asserts what it never will.

  const WARMUP_SCENARIO = "Warm the greeting board";
  const WARMUP_CHECK = "the board echoes a greeting before scenarios begin";

  it("execFailingWarmupBlocksTheRoundBeforeAnyVisibleRun: exit 2, the failed check named, nothing dispatched", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_WARMUP: "fail" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`blocked: warm-up "${WARMUP_SCENARIO}" failed — `);
    expect(result.stderr).toContain(WARMUP_CHECK);
    // Asserted per file, not as "no runs directory": this fixture's backend files each session's
    // captured output under `<runsRoot>/<runId>/`, so a bare directory for the warm-up's session may exist.
    expect(result.stdout).not.toContain("run ");
    expect(findFiles(join(dir, ".attest", "runs"), (n) => n === "run-report.json")).toEqual([]);
    expect(findFiles(join(dir, ".attest", "runs"), (n) => n === "events.jsonl")).toEqual([]);
  });

  it("execRefusesAWarmupWhoseCallAddressResolvesToNoDriverVerb: exit 2 naming the address, before any session", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_WARMUP: "typo" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`warm-up "${WARMUP_SCENARIO}" calls board/greetings/postt`);
    expect(result.stderr).toContain("resolves to no registered driver verb");
    expect(result.stderr).not.toContain("blocked");
    expect(result.stderr).not.toContain(WARMUP_CHECK);
    expect(result.stdout).not.toContain("run ");
    expect(existsSync(join(dir, ".attest", "runs"))).toBe(false);
  });

  it("execBlockedWarmupNamesTheSessionFaultBesideTheFailedCheck: a verb that threw is attributed to the verb, not the route", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_WARMUP: "throw" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`blocked: warm-up "${WARMUP_SCENARIO}" failed — `);
    expect(result.stderr).toContain(WARMUP_CHECK);
    expect(result.stderr).toContain("board/greetings/post threw");
    expect(result.stderr).toContain("the board is unreachable");
    expect(result.stdout).not.toContain("run ");
    expect(findFiles(join(dir, ".attest", "runs"), (n) => n === "run-report.json")).toEqual([]);
  });

  it("execPassingWarmupLeavesTheVisibleRunUntouched: one INFO line, and the report never lists it", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCliOk(dir, ["exec"], { ATTEST_FIXTURE_WARMUP: "pass" });
    expect(result.stdout).toContain(`warm-up "${WARMUP_SCENARIO}": passed`);
    const report = reportOf(result);
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios.map((s) => s.report.scenario)).toEqual(["Casey posts a greeting"]);
    expect(JSON.stringify(report)).not.toContain(WARMUP_SCENARIO);
    const runs = join(dir, ".attest", "runs");
    expect(findFiles(runs, (n) => n === "run-report.json")).toHaveLength(1);
    expect(findFiles(runs, (n) => n === "events.jsonl")).toHaveLength(1);
  });

  const WEB_WARMUP_SCENARIO = "Warm the home route";

  // The app registers the web surface and executor only under ATTEST_FIXTURE_WEB=1, so every
  // other test here keeps a corpus with no web step.
  function addWebFeature(dir: string): void {
    for (const rel of [
      "acceptance/features/browse.feature",
      "acceptance/business-actions/open-home.md",
      "acceptance/drivers/web/nav.ts",
      "executors/web-factory.ts",
    ]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      cpSync(join(webFixture, rel), join(dir, rel));
    }
  }

  it("execSkipsAWebWarmupWhenNoSelectedScenarioTakesTheWebPath: a selection with no web step skips a web-shaped warm-up, visibly", async () => {
    const dir = stage(boardFixture);
    addWebFeature(dir);
    const env = { ATTEST_FIXTURE_WEB: "1", ATTEST_FIXTURE_WARMUP: "web" };
    await runCliOk(dir, ["compile"], env);
    // Control: with the web scenario selected the warm-up runs through the simulator. The board
    // fixture's backend declares no real browser, so --dry-run is the only way a web selection can run.
    const full = await runCliOk(dir, ["exec", "--dry-run"], env);
    expect(full.stdout).toContain(`warm-up "${WEB_WARMUP_SCENARIO}": passed`);
    expect(
      reportOf(full)
        .scenarios.map((s) => s.report.scenario)
        .sort(),
    ).toEqual(["Casey opens the home page", "Casey posts a greeting"]);
    const scoped = await runCliOk(dir, ["exec", "greeting.feature"], env);
    expect(scoped.stdout).toContain(
      `warm-up "${WEB_WARMUP_SCENARIO}": skipped — it warms the web path, and no selected scenario takes it`,
    );
    expect(scoped.stdout).not.toContain(`warm-up "${WEB_WARMUP_SCENARIO}": passed`);
    const report = reportOf(scoped);
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios.map((s) => s.report.scenario)).toEqual(["Casey posts a greeting"]);
    expect(report.browser).toBeUndefined();
  });

  it("execWithoutAWarmupDeclaredNeitherRunsNorMentionsOne: the undeclared shape is today's exec", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCliOk(dir, ["exec"]);
    expect(result.stdout).not.toContain("warm-up");
    expect(reportOf(result).scenarios.map((s) => s.report.scenario)).toEqual([
      "Casey posts a greeting",
    ]);
  });

  it("warmupSeamRefusesAnUnknownKindRatherThanReadingAsNoWarmup: a typo'd ATTEST_FIXTURE_WARMUP fails the app load, in both fixtures", async () => {
    // Guards the seam itself: an unchecked typo in the env value would declare a passing warm-up
    // or none, and the warm-up tests would go green having done nothing.
    for (const fixture of [boardFixture, webFixture]) {
      const dir = stage(fixture);
      const result = await runCli(dir, ["compile"], { ATTEST_FIXTURE_WARMUP: "pas" });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('ATTEST_FIXTURE_WARMUP="pas"');
      expect(result.stdout).not.toContain("compiled ");
    }
  });

  it("subcommandVersionPrintsVersion: `exec --version` prints the version and exits 0 without running", async () => {
    const dir = stage(boardFixture);
    const result = await runCli(dir, ["exec", "--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.stdout).not.toContain("run ");
  });

  it("reportPrintsLatestRunSummary: report exits 0 and names the newest run", async () => {
    const { dir } = stageExecutedBoard();
    const result = await runCli(dir, ["report"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("run-report.json");
    expect(result.stdout).toContain("scenarios 1/1 passed");
  });

  it("reportRendersAnExplicitRunDirectoryWithNoProjectInSight: an unpacked artifact needs no attest.server.ts", async () => {
    const { runDir } = stageExecutedBoard();

    const artifactRoot = makeTempDir("artifact-");
    const unpacked = join(artifactRoot, "run_unpacked");
    cpSync(runDir, unpacked, { recursive: true });
    // Precondition: nothing above the artifact is a project, so a passing render cannot be an
    // app found by the upward search.
    expect(findFiles(artifactRoot, (n) => n === "attest.server.ts")).toEqual([]);

    const result = await runCli(artifactRoot, ["report", unpacked]);
    expect(
      result.status,
      `report <runDir> failed:\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    ).toBe(0);
    expect(result.stdout).toContain("scenarios 1/1 passed");
    const htmlMatch = /^html (.+)$/m.exec(result.stdout);
    expect(htmlMatch, `no html line in stdout:\n${result.stdout}`).not.toBeNull();
    const htmlPath = (htmlMatch as RegExpMatchArray)[1];
    expect(htmlPath.startsWith(unpacked)).toBe(true);
    expect(readFileSync(htmlPath, "utf8")).toContain("<!doctype html>");

    const summaryOnly = await runCli(artifactRoot, ["report", unpacked, "--no-html"]);
    expect(summaryOnly.status).toBe(0);
    expect(summaryOnly.stdout).toContain("scenarios 1/1 passed");
    expect(summaryOnly.stdout).not.toMatch(/^html /m);
  });

  it("reportResolvesARunIdUnderAnExplicitRunsRootWithoutAnApp: --runs-root answers the only question the app was for", async () => {
    const { runDir: producedRun } = stageExecutedBoard();
    const artifactRoot = makeTempDir("runs-root-artifact-");
    const copiedRun = join(artifactRoot, "run_copied");
    cpSync(producedRun, copiedRun, { recursive: true });
    // A second finished run, so "the newest run" is not satisfied by any resolution strategy.
    // Finished runs rank by `run-report.json` mtime, so that is the stamp moved; `run_newer`
    // sorting after `run_copied` by name is incidental.
    const newerRun = join(artifactRoot, "run_newer");
    cpSync(producedRun, newerRun, { recursive: true });
    const newerReport = join(newerRun, "run-report.json");
    const later = new Date(statSync(join(copiedRun, "run-report.json")).mtimeMs + 60_000);
    utimesSync(newerReport, later, later);
    const bareCwd = makeTempDir("bare-");

    // The run id in the headline comes from the copied report body, which both copies share, so
    // only the path distinguishes the two.
    const newest = await runCli(bareCwd, ["report", "--runs-root", artifactRoot]);
    expect(newest.status, `--runs-root report failed:\n${newest.stderr}`).toBe(0);
    expect(reportPathOf(newest)).toBe(newerReport);
    expect(newest.stdout).toContain("scenarios 1/1 passed");

    const byId = await runCli(bareCwd, ["report", "run_copied", "--runs-root", artifactRoot]);
    expect(byId.status, `--runs-root report by id failed:\n${byId.stderr}`).toBe(0);
    expect(byId.stdout).toContain("scenarios 1/1 passed");
  });

  it("reportWithoutARunDirectoryStillNeedsTheProject: a bare report outside a project exits 2 and says how to render one anyway", async () => {
    const bareCwd = makeTempDir("noproject-");
    const result = await runCli(bareCwd, ["report"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("attest report:");
    expect(result.stderr).toContain("no attest.server.ts found");
    expect(result.stderr).toContain("attest report <runDir>");

    const byId = await runCli(bareCwd, ["report", "run_nonexistent"]);
    expect(byId.status).toBe(2);
    expect(byId.stderr).toContain("is not a run directory");
    expect(byId.stderr).toContain("--runs-root");
  });

  it("execAndCompileWithoutAnAppExitInfra: no discoverable attest.server.ts → exit 2 with actionable stderr", async () => {
    const emptyDir = makeTempDir("noapp-");

    const exec = await runCli(emptyDir, ["exec"]);
    expect(exec.status).toBe(2);
    expect(exec.stderr).toContain("attest exec:");

    const compile = await runCli(emptyDir, ["compile"]);
    expect(compile.status).toBe(2);
    expect(compile.stderr).toContain("attest compile:");
  });

  it("reportRejectsMalformedRunReportJson: a garbled report on disk → exit 2 with a strict-parse diagnostic", async () => {
    const dir = stageCompiled(boardFixture);
    const execResult = await runCli(dir, ["exec"]);
    expect(execResult.status).toBe(0);
    const reportPath = reportPathOf(execResult);

    // Valid JSON but not a RunReport shape, so the failure is the strict parse, not unreadable bytes.
    writeFileSync(reportPath, '{"runId": 42, "not": "a report"}');

    const result = await runCli(dir, ["report"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("not a valid run report");
  });

  it("defaultExecRefusesRealModeAgainstANonDeclaringBackend: exit 2 naming supportsRealBrowser and --dry-run", async () => {
    const dir = stageCompiled(webFixture);
    const result = await runCli(dir, ["exec"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("supportsRealBrowser");
    expect(result.stderr).toContain("--dry-run");
    expect(result.stderr).toContain('"attest-test-fixture"');
    expect(result.stdout).not.toContain("run ");
  });

  it("defaultExecAllowsARealWebRunWithNoDeclaredModel: deterministic actions need no model", async () => {
    const dir = stageCompiled(webFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_REAL_BROWSER: "1" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("passed");
  });

  it("defaultExecRefusesARealWebRunWhoseProviderHostIsNotAllowlisted: exit 2 naming the exact entry", async () => {
    const dir = stage(webFixture);
    await runCliOk(dir, ["compile"], { ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5" });
    const result = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_REAL_BROWSER: "1",
      ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('session: { allowHosts: ["api.anthropic.com"] }');
    expect(result.stderr).toContain("--dry-run");
    expect(result.stdout).not.toContain("run ");
  });

  it("defaultExecRefusesARealWebRunWhoseProviderKeyNameIsNotApproved: exit 2 naming the secretNames entry", async () => {
    const dir = stage(webFixture);
    const env = {
      ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5",
      ATTEST_FIXTURE_ALLOW_HOSTS: "api.anthropic.com",
    };
    await runCliOk(dir, ["compile"], env);
    const result = await runCli(dir, ["exec"], { ...env, ATTEST_FIXTURE_REAL_BROWSER: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('session: { secretNames: ["ANTHROPIC_API_KEY"] }');
    expect(result.stderr).toContain("--dry-run");
    expect(result.stdout).not.toContain("run ");
  });

  it("defaultExecRefusesAPlainHttpBaseUrlUnderAnArmedAllowlist: exit 2 naming HTTPS-or-allowAllHosts", async () => {
    const dir = stage(webFixture);
    const env = {
      ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5",
      ATTEST_FIXTURE_ALLOW_HOSTS: "api.anthropic.com,sut.example.com",
      ATTEST_FIXTURE_SECRET_NAMES: "ANTHROPIC_API_KEY",
    };
    await runCliOk(dir, ["compile"], env);
    const result = await runCli(dir, ["exec", "--base-url", "http://sut.example.com:8080"], {
      ...env,
      ATTEST_FIXTURE_REAL_BROWSER: "1",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("TLS SNI");
    expect(result.stderr).toContain("http://sut.example.com:8080");
    expect(result.stderr).toContain("allowAllHosts: true");
    expect(result.stderr).toContain("--dry-run");
    expect(result.stdout).not.toContain("run ");
  });

  it("execRefusesAPlainHttpWarmupTargetUnderAnArmedAllowlist: the warm-up's web step bodies face the SNI gate too", async () => {
    const dir = stage(webFixture);
    const env = {
      ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5",
      ATTEST_FIXTURE_ALLOW_HOSTS: "api.anthropic.com,sut.example.com",
      ATTEST_FIXTURE_SECRET_NAMES: "ANTHROPIC_API_KEY",
      ATTEST_FIXTURE_WARMUP: "plain-http",
    };
    await runCliOk(dir, ["compile"], env);
    const result = await runCli(dir, ["exec", "--base-url", "https://sut.example.com"], {
      ...env,
      ATTEST_FIXTURE_REAL_BROWSER: "1",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("TLS SNI");
    expect(result.stderr).toContain("http://sut.example.com:3000/sign-in");
    expect(result.stderr).toContain("allowAllHosts: true");
    expect(result.stdout).not.toContain("warm-up");
    expect(result.stdout).not.toContain("run ");
  });

  it("execRefusesAllowAllHostsAgainstANonEnforcingBackend: exit 2, exactly like a non-empty list", async () => {
    // Under --dry-run, so the browser gates cannot mask the network gate.
    const dir = stage(webFixture);
    const env = { ATTEST_FIXTURE_ALLOW_ALL_HOSTS: "1" };
    await runCliOk(dir, ["compile"], env);
    const result = await runCli(dir, ["exec", "--dry-run"], env);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("allowAllHosts");
    expect(result.stderr).toContain("enforcesNetworkAllowlist");
    expect(result.stderr).toContain("remedy");
    expect(result.stdout).not.toContain("run ");
  });

  it("dryRunIgnoresTheRealModeConfig: a declared model neither requires nor triggers a preflight", async () => {
    const dir = stage(webFixture);
    const env = { ATTEST_FIXTURE_WEB_MODEL: "anthropic/claude-sonnet-5" };
    await runCliOk(dir, ["compile"], env);
    const result = await runCli(dir, ["exec", "--dry-run"], env);
    expect(result.status).toBe(0);
    const reportPath = reportPathOf(result);
    expect(parseRunReport(JSON.parse(readFileSync(reportPath, "utf8"))).browser).toEqual({
      mode: "simulated",
    });
  });

  it("dryRunWebScenarioRunsWithoutABrowserAndTheReportSaysSimulated", async () => {
    const dir = stageCompiled(webFixture);
    const result = await runCli(dir, ["exec", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("passed");
    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.browser).toEqual({ mode: "simulated" });
  });

  it("realBrowserFlagIsGone: exec --real-browser is a usage error, not a mode", async () => {
    const dir = stage(webFixture);
    const result = await runCli(dir, ["exec", "--real-browser"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--real-browser");
  });

  it("execHonorsAbsoluteConfigRunsRoot: an absolute evidence.runsRoot (config default, no --runs-root) is honored verbatim, not mirrored under the app dir", async () => {
    // The cli-app fixture reads evidence.runsRoot from ATTEST_CLI_RUNS_ROOT so this test can point
    // it at an absolute temp dir.
    const dir = stage(boardFixture);
    const absRuns = makeTempDir("cfgruns-");
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec"], { ATTEST_CLI_RUNS_ROOT: absRuns });
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    expect(reportPath.startsWith(absRuns)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    expect(existsSync(join(dir, absRuns))).toBe(false);
  });

  it("execRedactsApprovedHostEnvSecretFromPersistedEvidence: a config-approved host secret is masked in every on-disk artifact", async () => {
    // The secret is opaque (no credential shape), so only value-based env-binding redaction can
    // remove it. This covers the CLI wiring that decides which env vars become secrets;
    // redaction.test.ts injects the secret resolver and cannot.
    const SECRET = "FAKE-OPAQUEVALUE-not-a-real-secret-91827364";
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { FIXTURE_API_KEY: SECRET });
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    const runDir = dirname(reportPath);
    for (const f of findFiles(runDir, () => true)) {
      expect(readFileSync(f, "utf8")).not.toContain(SECRET);
    }
    // Masked, not merely absent: the redaction marker proves the bound value reached the session
    // and was scrubbed.
    const subprocLogs = findFiles(runDir, (name) => name.endsWith(".log")).filter((p) =>
      p.split("/").includes("subproc"),
    );
    expect(subprocLogs.length).toBeGreaterThan(0);
    const logBytes = subprocLogs.map((p) => readFileSync(p, "utf8")).join("\n");
    expect(logBytes).toContain("<redacted-secret>");
  });

  it("execMixedBootstrapAndAssertionFailureExitsRunFailed: one scenario fails on bootstrap, another on a business assertion → exit 4, not 2", async () => {
    // Bootstrap faults map to infra (2) only when they are the only thing wrong; a genuine
    // business failure beside them makes the run 4.
    const dir = stageCompiled(gangFixture);
    const result = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_FAIL_POST: "1",
      ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew",
    });
    expect(result.status).toBe(4);

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).not.toBe("passed");
    expect(report.scenarios).toHaveLength(2);

    const bootstrap = report.scenarios.filter((s) =>
      s.report.diagnostics.some((d) => d.code === "attest.runner.gang-bootstrap-failed"),
    );
    const assertionOnly = report.scenarios.filter(
      (s) =>
        s.report.outcome === "failed" &&
        !s.report.diagnostics.some((d) => d.code === "attest.runner.gang-bootstrap-failed"),
    );
    expect(bootstrap).toHaveLength(1); // Drew: session never stood up
    expect(assertionOnly).toHaveLength(1); // Casey: the SUT is wrong
    expect(assertionOnly[0].report.steps.some((s) => s.status === "failed")).toBe(true);
    expect(bootstrap[0].report.steps.every((s) => s.status === "skipped")).toBe(true);
  });

  it("provisionFailureKeepsItsDiagnosticWhenSecretNamesAreDeclared: end to end, through the CLI", async () => {
    const dir = stageCompiled(gangFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_FAIL_BOOT_PERSONA: "drew" });

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    const bootstrapDiags = report.scenarios.flatMap((s) =>
      s.report.diagnostics.filter((d) => d.code === "attest.runner.gang-bootstrap-failed"),
    );
    expect(bootstrapDiags.length).toBeGreaterThan(0);
    for (const d of bootstrapDiags) {
      expect(d.message).toContain('simulated provision failure for persona "drew"');
    }
  });

  it("execHandsAConfiguredAdapterTheCoreResolvedFileList: the project's bundle arrives on the SPEC, not from adapter config (ADR-004 D3)", async () => {
    const dir = stage(boardFixture);
    const recordPath = join(dir, "received-files.json");
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost:1"], {
      ATTEST_FIXTURE_RECORD_FILES: recordPath,
    });
    expect(result.status).toBe(0);

    const received = receivedFilesSchema.parse(JSON.parse(readFileSync(recordPath, "utf8")));
    expect(received.locations.sort()).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/modules/drivers/board/greetings.js",
      "/attest/bundle/modules/executors/echo.js",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);
    const manifest = parseProjectBundleManifest(JSON.parse(received.manifest.text));
    expect(manifest.drivers).toEqual([
      {
        surface: "board",
        module: "greetings",
        specifier: "./modules/drivers/board/greetings.js",
      },
    ]);
    expect(manifest.executors.map((e) => e.id)).toEqual(["echo"]);
    expect(manifest.envAllowlist).toEqual(["FIXTURE_API_KEY"]);
  });

  it("execRunsAProjectRegisteringABuiltInExecutor: a `@sageox/attest` factory is bound by the session runtime, not bundled", async () => {
    // ADR-004 D10: the adapter supplies the session runtime, so a built-in's factory is already
    // inside the session and the bundle carries only its declaration. The daemon instantiates every
    // manifest executor at session boot, so exit 0 is only reachable if the declaration is bound.
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_BUILTIN_EXECUTOR: "1" });
    expect(result.status).toBe(0);

    const reportPath = reportPathOf(result);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).toBe("passed");

    const bundleDir = join(dir, ".attest", "cache", "bundle");
    const manifest = parseProjectBundleManifest(
      JSON.parse(readFileSync(join(bundleDir, "manifest.json"), "utf8")),
    );
    const builtIn = manifest.executors.find((e) => e.id === "cli");
    expect(builtIn?.runtime).toEqual({
      module: "@sageox/attest",
      exportName: "createCliExecutor",
    });
    // A transpiled copy of the framework's own factory in the bundle would be a second runtime
    // in the session.
    expect(existsSync(join(bundleDir, "modules", "executors", "cli.js"))).toBe(false);
    expect(existsSync(join(bundleDir, "modules", "executors", "echo.js"))).toBe(true);
  });

  it("execBindsAnExecutorPackageInstalledInTheProject: declared, shipped as content, staged and bound", async () => {
    // Every manifest executor is instantiated at session boot, so exit 0 is only
    // reachable if the package was collected from THIS project's node_modules,
    // staged by the backend and bound at its installed version.
    const dir = stage(boardFixture);
    installEchoPackage(dir);
    const recordPath = join(dir, "received-files.json");
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_EXECUTOR_PACKAGE: "1",
      ATTEST_FIXTURE_RECORD_FILES: recordPath,
    });
    expect(result.status, result.stderr).toBe(0);
    const received = receivedFilesSchema.parse(JSON.parse(readFileSync(recordPath, "utf8")));
    expect(received.executorPackages).toEqual([{ name: ECHO_PACKAGE, version: "1.2.3" }]);
    // Never bundle material: the package travels beside the file list.
    expect(received.locations.some((location) => location.includes("echo-executor"))).toBe(false);
    const manifest = parseProjectBundleManifest(JSON.parse(received.manifest.text));
    expect(manifest.executors.find((e) => e.id === "echo-pkg")?.package).toEqual({
      name: ECHO_PACKAGE,
      version: "1.2.3",
    });
  });

  it("execRefusesAnExecutorPackageTheProjectHasNotInstalled: exit 2 naming the install command", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_EXECUTOR_PACKAGE: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("could not build the session bundle");
    expect(result.stderr).toContain(`npm install --save-dev ${ECHO_PACKAGE}`);
  });

  it("execRefusesAnExecutorPackageOnABackendThatCannotStageIt: one message before any session", async () => {
    const dir = stage(boardFixture);
    installEchoPackage(dir);
    await runCliOk(dir, ["compile"]);
    const result = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_EXECUTOR_PACKAGE: "1",
      ATTEST_FIXTURE_NO_PACKAGE_SUPPORT: "1",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("supportsExecutorPackages");
    expect(result.stderr).toContain(ECHO_PACKAGE);
    expect(result.stdout).not.toContain("run ");
  });

  it("execAsksForARenderOnlyBrowserWhenADrawingExecutorIsRegistered", async () => {
    const dir = stage(boardFixture);
    const recordPath = join(dir, "received-files.json");
    await runCliOk(dir, ["compile"]);
    const drawing = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_SCREEN: "1",
      ATTEST_FIXTURE_RECORD_FILES: recordPath,
      ATTEST_FIXTURE_RECORD_CLAIMS_BROWSER: "1",
    });
    expect(drawing.status, drawing.stderr).toBe(0);
    expect(receivedFilesSchema.parse(JSON.parse(readFileSync(recordPath, "utf8"))).browser).toEqual(
      { mode: "render" },
    );

    const plain = await runCli(dir, ["exec"], {
      ATTEST_FIXTURE_RECORD_FILES: recordPath,
      ATTEST_FIXTURE_RECORD_CLAIMS_BROWSER: "1",
    });
    expect(plain.status, plain.stderr).toBe(0);
    expect(
      receivedFilesSchema.parse(JSON.parse(readFileSync(recordPath, "utf8"))).browser,
    ).toBeNull();
  });

  it("legacyProviderHandleIsRefusedInsteadOfSilentlyIgnored: a non-adapter `{ passEnv }` object fails the run", async () => {
    const dir = stageCompiled(boardFixture);
    const result = await runCli(dir, ["exec"], { ATTEST_FIXTURE_LEGACY_PROVIDER: "1" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("does not implement the backend contract");
    expect(result.stderr).toContain("session.secretNames");
    expect(result.stdout).not.toMatch(/^report /m);
  });

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    "reportIoFaultMapsToInfraNotUnhandledRejection: an unreadable runs dir surfaces exit 2 with a diagnostic, never Node's exit 1",
    async () => {
      // Skipped when running as root (root bypasses the permission bit).
      const dir = stageCompiled(boardFixture);
      await runCliOk(dir, ["exec"]);
      const runsDir = join(dir, ".attest", "runs");
      chmodSync(runsDir, 0o000);
      try {
        const result = await runCli(dir, ["report"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("attest:");
      } finally {
        // Restore so afterEach's recursive rmSync can traverse and clean up.
        chmodSync(runsDir, 0o755);
      }
    },
  );

  it("pruneInvokesTheConfiguredBackendsCleanupAndPrintsItsReport", async () => {
    const dir = stage(boardFixture);
    const log = join(makeTempDir("cleanup-"), "cleanup.log");
    const result = await runCli(dir, ["prune"], { ATTEST_FIXTURE_CLEANUP_LOG: log });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("reclaimed 2 leftover instances");
    expect(readFileSync(log, "utf8")).toBe("cleanup\n");
  });

  it("execNeverPrunesTheBackendOnItsOwn: cleanup runs only when a human asks", async () => {
    // `shuru prune` cannot tell a leftover from a concurrent run's live VM, so an automatic prune
    // at startup would kill another run's session mid-scenario.
    const dir = stage(boardFixture);
    const log = join(makeTempDir("never-called-"), "never-called.log");
    await runCliOk(dir, ["compile"], { ATTEST_FIXTURE_CLEANUP_LOG: log });
    await runCliOk(dir, ["exec", "--base-url", "http://localhost"], {
      ATTEST_FIXTURE_CLEANUP_LOG: log,
    });
    expect(existsSync(log)).toBe(false);
  });

  it("pruneOnABackendWithNothingToReclaimSaysSoInsteadOfFakingSuccess", async () => {
    const dir = stage(boardFixture);
    const result = await runCli(dir, ["prune"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("no cleanup to perform");
  });

  it("pruneWithNoConfiguredBackendFailsInsteadOfReportingNothingToDo", async () => {
    const dir = stage(noBackendFixture);
    const result = await runCli(dir, ["prune"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no session backend is configured");
    expect(result.stdout).toBe("");
  });

  it("pruneIsDocumentedInHelpWithItsConcurrencyWarning", async () => {
    const dir = stage(boardFixture);
    const result = await runCli(dir, ["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("prune");
    expect(result.stdout).toContain("NEVER run automatically");
  });

  it("initScaffoldsAProjectThatCompiles: empty dir → attest init → attest compile exits 0", async () => {
    const dir = stageEmpty();
    const init = await runCliOk(dir, ["init"]);
    expect(init.stdout).toContain("created tests/bdd/attest.server.ts");

    const compiled = await runCliOk(dir, ["compile", "--app", "tests/bdd"]);
    expect(compiled.stdout).toContain("compiled compiled/session-sanity.plan.json");
    expect(compiled.stdout).toContain("compiled compiled/app-home.plan.json");
    expect(compiled.stdout).toContain("manifest compiled/selection.manifest.json");

    // Exit 0 and those lines are also what an unmatched sample step prints (a soft exclusion
    // still writes a plan), so the artifact itself is read.
    const compiledDir = join(dir, "tests", "bdd", "acceptance", "compiled");
    const plan = PlanArtifactSchema.parse(
      JSON.parse(readFileSync(join(compiledDir, "session-sanity.plan.json"), "utf8")),
    );
    expect(plan.excluded).toEqual([]);
    expect(plan.scenarios).toHaveLength(1);
    expect(plan.scenarios[0]?.steps.map((step) => step.source.l2File)).toEqual([
      "business-actions/run-sanity-command.md",
      "verifications/session-release-visible.md",
    ]);

    const webPlanPath = join(compiledDir, "app-home.plan.json");
    const webPlan = PlanArtifactSchema.parse(JSON.parse(readFileSync(webPlanPath, "utf8")));
    expect(webPlan.scenarios).toEqual([]);
    expect(webPlan.excluded).toEqual([
      { index: 0, name: "Robin opens the app's home page", reason: "tag", tags: ["@web"] },
    ]);

    expect((await runCliOk(dir, ["verify", "--app", "tests/bdd"])).stdout).toContain("fresh");

    const appFile = join(dir, "tests", "bdd", "attest.server.ts");
    const appSource = readFileSync(appFile, "utf8");
    expect(appSource).toContain('excludedTags: ["@wip", "@web"]');
    writeFileSync(
      appFile,
      appSource.replace('excludedTags: ["@wip", "@web"]', 'excludedTags: ["@wip"]'),
    );
    await runCliOk(dir, ["compile", "--app", "tests/bdd"]);
    const enabled = PlanArtifactSchema.parse(JSON.parse(readFileSync(webPlanPath, "utf8")));
    expect(enabled.excluded).toEqual([]);
    expect(enabled.scenarios[0]?.steps.map((step) => step.source.l2File)).toEqual([
      "business-actions/open-the-app.md",
      "verifications/app-page-loaded.md",
    ]);

    // The whole tree, not SKILL.md alone: the skill links references/*.md by relative path.
    const skillSource = join(repoRoot, "skills", "attest");
    const skillFiles = findFiles(skillSource, () => true).map((abs) => relative(skillSource, abs));
    expect(skillFiles.length).toBeGreaterThan(1);
    for (const dest of [".claude/skills/attest", ".agents/skills/attest"]) {
      for (const rel of skillFiles) {
        const copied = join(dir, dest, rel);
        expect(existsSync(copied), `${dest}/${rel} was not copied`).toBe(true);
        expect(readFileSync(copied, "utf8")).toBe(readFileSync(join(skillSource, rel), "utf8"));
      }
    }
  });

  it("initScaffoldLoadsForEveryAppUrlShape: an IP-literal or unparseable APP_URL never lands in allowHosts", async () => {
    const dir = stageEmpty();
    await runCliOk(dir, ["init"]);
    const compileUrls = [
      "https://[2001:db8::1]/",
      "https://192.0.2.10:8443/",
      "https://app.example.test/",
      "http://app.example.test:3000/",
      "not a url",
    ];
    await Promise.all(
      compileUrls.map(async (appUrl) => {
        const copy = makeTempDir("attest-cli-init-url-");
        cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
        const result = await runCli(copy, ["compile", "--app", "tests/bdd"], { APP_URL: appUrl });
        expect(result.status, `APP_URL=${appUrl}\n${result.stderr}`).toBe(0);
      }),
    );

    const appEntry = join(dir, "tests", "bdd", "attest.server.ts");
    const allowHostsFor = (appUrl: string): Promise<string[]> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          "node",
          [
            "--input-type=module",
            "-e",
            `const { loadApp } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, "dist", "cli", "load-app.js")).href)});
             const { registry } = await loadApp(process.argv[1]);
             console.log(JSON.stringify(registry.config.session.allowHosts));`,
            appEntry,
          ],
          { env: { ...process.env, APP_URL: appUrl } },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (status) => {
          try {
            expect(status, stderr).toBe(0);
            resolve(z.array(z.string()).parse(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")));
          } catch (err) {
            reject(err);
          }
        });
      });

    const probeCases: Array<[string, string[]]> = [
      ["HTTPS://App.Example.test/", ["app.example.test"]],
      ["https://[2001:db8::1]/", []],
      ["https://192.0.2.10:8443/", []],
      ["http://app.example.test:3000/", []],
      ["https://app.example.test/", ["app.example.test"]],
      ["not a url", []],
    ];
    const results = await Promise.all(probeCases.map(([url]) => allowHostsFor(url)));
    for (let i = 0; i < probeCases.length; i++) {
      expect(results[i]).toEqual(probeCases[i][1]);
    }
  });

  it("initTakesADirectoryOperand: `attest init ./dir` scaffolds there, not in the cwd", async () => {
    const dir = stageEmpty();
    await runCliOk(dir, ["init", "./acceptance-tests"]);
    expect(existsSync(join(dir, "acceptance-tests", "tests", "bdd", "attest.server.ts"))).toBe(
      true,
    );
    expect(existsSync(join(dir, "tests", "bdd", "attest.server.ts"))).toBe(false);
    // Node resolves node_modules upward, so the nested project finds the linked framework.
    await runCliOk(join(dir, "acceptance-tests", "tests", "bdd"), ["compile"]);
  });

  it("initRefusesToClobberAnExistingProject: a rerun exits 2 and leaves the app file alone", async () => {
    const dir = stageEmpty();
    await runCliOk(dir, ["init"]);
    const appPath = join(dir, "tests", "bdd", "attest.server.ts");
    appendFileSync(appPath, "\n// a registration the user added by hand\n");
    const before = readFileSync(appPath, "utf8");

    const result = await runCli(dir, ["init"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("refusing to overwrite");
    expect(readFileSync(appPath, "utf8")).toBe(before);
  });

  it("initLeavesNoAppEntryWhenAWriteFails: a blocked scaffold is finished by a rerun, not refused forever", async () => {
    // A regular file named `tests/bdd/scripts` makes the mkdir for
    // tests/bdd/scripts/session-image.sh throw mid-scaffold.
    const dir = stageEmpty();
    mkdirSync(join(dir, "tests", "bdd"), { recursive: true });
    writeFileSync(join(dir, "tests", "bdd", "scripts"), "a file where the scaffold needs a dir\n");

    const blocked = await runCli(dir, ["init"]);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain("INCOMPLETE");
    expect(blocked.stderr).toContain("run `attest init` again");
    expect(existsSync(join(dir, "tests", "bdd", "attest.server.ts"))).toBe(false);

    rmSync(join(dir, "tests", "bdd", "scripts"));
    const rerun = await runCli(dir, ["init"]);
    expect(rerun.status).toBe(0);
    expect(rerun.stdout).toContain("created tests/bdd/attest.server.ts");
    expect(rerun.stdout).toContain("kept tests/bdd/README.md (already present)");
    await runCliOk(dir, ["compile", "--app", "tests/bdd"]);
    expect((await runCliOk(dir, ["verify", "--app", "tests/bdd"])).stdout).toContain("fresh");
  });

  it("initOnAnUnsupportedPlatformEmitsAProjectThatStillCompiles: authoring works everywhere", async () => {
    // The platform is injected in-process because no flag or env var can fake `process.arch`
    // across a spawn.
    const dir = stageEmpty();
    let out = "";
    const code = await initCommand(
      {
        cwd: dir,
        stdout: (text) => {
          out += text;
        },
        stderr: () => {},
      },
      { platform: { os: "win32", arch: "x64" } },
    );
    expect(code).toBe(0);
    expect(out).toContain("created tests/bdd/attest.server.ts");
    expect(out).not.toContain("brew tap superhq-ai/tap");
    expect(out).not.toContain("attest-base/build.sh");
    expect(out).toContain("npx --no-install attest compile");
    expect(readFileSync(join(dir, "tests", "bdd", "README.md"), "utf8")).not.toContain(
      "brew tap superhq-ai/tap",
    );
    await runCliOk(dir, ["compile", "--app", "tests/bdd"]);
    const exec = await runCli(dir, ["exec", "--app", "tests/bdd"]);
    expect(exec.status).toBe(2);
    expect(exec.stderr).toContain("no session backend is configured");
  });

  it("initOnASupportedPlatformEmitsAProviderCallThatLoads: the Shuru branch compiles off-host", async () => {
    // Which branch initScaffoldsAProjectThatCompiles exercises depends on the test host; injecting
    // the platform makes the `shuruProvider({})` emission load on every host.
    const dir = stageEmpty();
    let out = "";
    const code = await initCommand(
      {
        cwd: dir,
        stdout: (text) => {
          out += text;
        },
        stderr: () => {},
      },
      { platform: { os: "darwin", arch: "arm64" } },
    );
    expect(code).toBe(0);
    expect(readFileSync(join(dir, "tests", "bdd", "attest.server.ts"), "utf8")).toContain(
      "app.useSessionProvider(shuruProvider({}));",
    );
    // Constructing the provider does no platform probing, so the emission loads anywhere.
    await runCliOk(dir, ["compile", "--app", "tests/bdd"]);
    expect(out).toContain("brew install superhq-ai/tap/shuru");
    expect(out).toContain("attest-base/build.sh");
  });

  it("unknownCommandUnchanged: an unrecognized command exits 1 with a help pointer", async () => {
    const dir = stage(boardFixture);
    const result = await runCli(dir, ["frob"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown command 'frob'");
    expect(result.stderr).toContain("--help");
  });
});
