import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  emitCorpus,
  expandCorpus,
  sha256ContentHashForFile,
  verifySelection,
} from "../../src/compiler/index.js";
import { flattenScenarioOperations } from "../../src/contracts/index.js";
import {
  ATTEST_VERSION,
  ENGINE_NAME,
  type RunReport,
  createAttestApp,
  defineExecutor,
  defineSurface,
  generateBundle,
  parseRunReport,
} from "../../src/index.js";
// Imported by source path: the fake provider is a test double, not a package
// export (ADR-004 decision 11).
import { createFakeSessionProvider } from "../../src/runtime/fake-provider.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../src/runtime/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const fixtureDir = fileURLToPath(new URL("../fixtures/e2e-app/", import.meta.url));

// Opaque (no credential shape), so only the env-binding value redactor can
// remove it; shape scrubbing cannot.
const SECRET = "FAKE-E2E-OPAQUE-SECRET-not-a-real-credential-5647382910";
const MASK = "<redacted-secret>";

const GANG_SCENARIO = "Casey posts and Drew sees the welcome";
const BROKEN_SCENARIO = "Casey posts a broken greeting";

let stageRoot: string;

beforeEach(() => {
  stageRoot = mkdtempSync(join(tmpdir(), "attest-e2e-exec-"));
});

afterEach(() => {
  rmSync(stageRoot, { recursive: true, force: true });
});

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function scenarioByName(report: RunReport, name: string) {
  const found = report.scenarios.find((s) => s.report.scenario === name);
  expect(found, `scenario "${name}" present in the report`).toBeDefined();
  return found as NonNullable<typeof found>;
}

// Differs by leg: the SDK leg names no project (both null), the CLI leg execs
// a staged project.
type ExpectedCorpus = { corpusRoot: string | null; corpusHash: string | null };

function assertReportShape(report: RunReport, corpus: ExpectedCorpus): void {
  expect(report.finalizeStatus).toBe("failed"); // one genuine business failure
  expect(report.scenarios).toHaveLength(2);
  expect(report.engine).toEqual({ name: ENGINE_NAME, version: ATTEST_VERSION, ...corpus });

  const gang = scenarioByName(report, GANG_SCENARIO);
  expect(gang.report.outcome).toBe("passed");
  expect(gang.report.sessionStatus).toBe("completed");
  const gangOps = flattenScenarioOperations(gang.report);
  expect(gangOps.map((s) => s.status)).toEqual(["passed", "passed"]);
  expect(gang.report.steps.map((s) => s.status)).toEqual(["passed", "passed"]);
  for (const step of gangOps) {
    expect(step.envelope, `operation ${step.call.verb} carries its envelope`).toBeDefined();
    expect(step.envelope?.status).toBe("completed");
    expect(step.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(step.envelope?.timing.startedAt ?? ""))).toBe(false);
  }
  // The post verb fed the secret back through business data, so the envelope
  // must carry the mask.
  const postStep = gangOps[0];
  if (postStep === undefined) throw new Error("gang scenario has no operations");
  expect((postStep.envelope?.data as { apiKey?: string }).apiKey).toBe(MASK);
  expect((postStep.envelope?.data as { posted?: boolean }).posted).toBe(true);

  // The session still ends cleanly: the business verdict is not the session
  // lifecycle (ADR-003).
  const broken = scenarioByName(report, BROKEN_SCENARIO);
  expect(broken.report.outcome).toBe("failed");
  expect(broken.report.sessionStatus).toBe("completed");
  const brokenOps = flattenScenarioOperations(broken.report);
  expect(brokenOps.map((s) => s.status)).toEqual(["failed"]);
  const stepFailed = (brokenOps[0]?.diagnostics ?? []).filter(
    (d) => d.code === "attest.runner.step-failed",
  );
  expect(stepFailed).toHaveLength(1);
  expect(stepFailed[0]?.message).toContain("the broken channel must reject the post");
  expect(broken.report.diagnostics.some((d) => d.code === "attest.runner.scenario-failed")).toBe(
    true,
  );
}

function subprocLogsUnder(runDir: string): string[] {
  return walk(runDir).filter((f) => f.endsWith(".log") && f.split("/").includes("subproc"));
}

async function assertRunDirRedaction(runDir: string): Promise<void> {
  // Four logs without polling: the daemon drains the runner's log writes before
  // each invoke envelope ships, and the evidence pull is awaited before the
  // report is written. Each of the two probes' logs lands twice: the
  // session-local original and the copy the runner pulled into the scenario
  // evidence tree.
  const logs = subprocLogsUnder(runDir);
  const pulled = logs.filter((f) => f.startsWith(join(runDir, "scenarios") + sep));
  expect(pulled).toHaveLength(2);
  expect(logs).toHaveLength(4);

  const files = walk(runDir);
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    expect(readFileSync(f, "utf8"), `no raw secret in ${f}`).not.toContain(SECRET);
  }
  const reportBytes = readFileSync(join(runDir, "run-report.json"), "utf8");
  expect(reportBytes).toContain(MASK);
  // The probe echoed the bound secret, so the mask proves the value flowed and
  // was scrubbed.
  expect(
    subprocLogsUnder(runDir)
      .map((f) => readFileSync(f, "utf8"))
      .join("\n"),
  ).toContain(MASK);
}

describe("e2e exec: SDK path through the public fake provider", () => {
  it("compileVerifyExecOverAGeneratedBundleProducesTheFullEvidence", async () => {
    // Staged so compiled artifacts land in a temp tree, never the committed
    // fixture.
    const acceptanceDir = join(stageRoot, "acceptance");
    cpSync(join(fixtureDir, "acceptance"), acceptanceDir, { recursive: true });

    const echoType = defineExecutor({
      id: "echo",
      defaults: { prefix: "echo:" },
      evidence: {},
      runtime: { module: "./executors/echo-factory.js", exportName: "createEchoExecutor" },
      actions: {
        echo: (text: string) => ({ executor: "echo", kind: "echo", payload: { text } }) as const,
      },
    });

    const app = createAttestApp({
      project: {
        name: "e2e-sdk",
        acceptanceRoot: pathToFileURL(`${acceptanceDir}/`),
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
    const board = app.registerSurface(defineSurface({ id: "board", title: "Board" }));
    app.registerDrivers({
      surface: board,
      root: new URL("acceptance/drivers/board/", pathToFileURL(`${fixtureDir}/`)),
    });
    app.registerExecutor(echoType);
    const registry = await app.finalize();

    const emitted = emitCorpus(registry.config, registry.drivers);
    expect(emitted.artifacts.map((a) => a.path)).toEqual(["compiled/collab.plan.json"]);
    expect(verifySelection(registry.config, registry.drivers).fresh).toBe(true);

    const bundleDir = join(stageRoot, "bundle");
    generateBundle({
      bundleDir,
      acceptanceRoot: "acceptance",
      envAllowlist: ["FIXTURE_API_KEY"],
      networkAllowlist: [],
      drivers: registry.drivers.map((d) => ({
        surface: d.surface,
        module: d.moduleId,
        sourceUrl: new URL(
          `acceptance/drivers/board/${d.specifier}`,
          pathToFileURL(`${fixtureDir}/`),
        ),
      })),
      executors: registry.executors.map((e) => ({
        id: e.id,
        exportName: e.manifestEntry.runtime.exportName,
        config: e.config,
        evidence: e.evidence,
        sourceUrl: new URL("executors/echo-factory.ts", pathToFileURL(`${fixtureDir}/`)),
      })),
    });

    const runsRoot = join(stageRoot, "runs");
    const orchestrator = new Orchestrator({
      // artifactsRoot is adapter config (ADR-004 decisions 7 and 9); the spec
      // carries no host path.
      provider: createFakeSessionProvider({ artifactsRoot: runsRoot }),
    });

    const plans = expandCorpus(registry.config, registry.drivers);
    expect(new Set(plans.map((p) => p.persona))).toEqual(new Set(["casey", "drew"]));

    // The subprocess probe reads the secret from its inherited env.
    process.env.FIXTURE_API_KEY = SECRET;
    let result: Awaited<ReturnType<typeof runPlans>>;
    try {
      result = await runPlans(plans, {
        orchestrator,
        baseUrl: "http://sut.example.com",
        runsRoot,
        // Names only (ADR-004 decision 5): the daemon resolves and redacts the value
        // from the session environment.
        secretNames: ["FIXTURE_API_KEY"],
        files: resolveBundleSessionFiles(bundleDir),
      });
    } finally {
      // Not `= undefined`: assigning undefined to process.env stores the string
      // "undefined".
      Reflect.deleteProperty(process.env, "FIXTURE_API_KEY");
    }

    expect(result.exitCode).toBe(1);

    const runDir = join(runsRoot, result.report.runId);
    const report = parseRunReport(
      JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8")),
    );
    assertReportShape(report, { corpusRoot: null, corpusHash: null });
    await assertRunDirRedaction(runDir);

    const sessions = orchestrator.snapshot().sessions;
    expect(sessions).toHaveLength(3);
    const gangSessions = sessions.filter((s) => s.scenarioName === GANG_SCENARIO);
    expect(gangSessions).toHaveLength(2);
    expect(new Set(gangSessions.map((s) => s.persona))).toEqual(new Set(["casey", "drew"]));
    expect(new Set(gangSessions.map((s) => s.scenarioInstanceId)).size).toBe(1);
    for (const s of gangSessions) {
      expect(s.status).toBe("ended");
      expect(s.scenarioOutcome).toBe("passed");
    }
    const brokenSession = sessions.find((s) => s.scenarioName === BROKEN_SCENARIO);
    expect(brokenSession?.status).toBe("ended");
    expect(brokenSession?.scenarioOutcome).toBe("failed");
    // Compile, bundle generation and three sessions spawning subprocesses: the 5s
    // default flakes on a loaded machine. Matches runCli's child timeout.
  }, 120_000);
});

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(dir: string, args: string[], env: Record<string, string> = {}): CliResult {
  try {
    const stdout = execFileSync("node", [cliEntry, ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, ...env },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("e2e exec: spawned attest CLI", () => {
  it("compileVerifyExecThroughTheBuiltBinProducesTheSameEvidence", async () => {
    // The framework is linked at its published specifier, as an installed
    // consumer resolves it.
    const dir = mkdtempSync(join(stageRoot, "proj-"));
    cpSync(fixtureDir, dir, { recursive: true });
    mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");

    expect(runCli(dir, ["compile"]).status).toBe(0);
    expect(runCli(dir, ["verify"]).status).toBe(0);

    // RUN_FAILED (4), not the infra (2) or stale (3) codes.
    const exec = runCli(dir, ["exec"], { FIXTURE_API_KEY: SECRET });
    expect(exec.status).toBe(4);

    const match = exec.stdout.match(/^report (.+)$/m);
    expect(match).not.toBeNull();
    const reportPath = (match as RegExpMatchArray)[1];
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    assertReportShape(report, {
      corpusRoot: "acceptance",
      corpusHash: sha256ContentHashForFile(
        join(dir, "acceptance", "compiled", "selection.manifest.json"),
      ),
    });

    const runDir = dirname(reportPath);
    await assertRunDirRedaction(runDir);

    // Drew's check session wrote no subprocess evidence, so its dir is absent:
    // artifact dirs are created by producers, never pre-created empty.
    const dirs = readdirSync(runDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    expect(dirs.map((d) => d.name)).toContain("scenarios");
    const sessionDirs = dirs.filter((e) => e.name !== "scenarios");
    expect(sessionDirs).toHaveLength(2);
    // Three spawned CLI runs, each transpiling TS; the 5s default flakes under
    // load.
  }, 120_000);
});
