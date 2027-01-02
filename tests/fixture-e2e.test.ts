import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { sha256ContentHashForFile } from "../src/compiler/index.js";
import { parseRunReport } from "../src/index.js";
import { packTarball } from "./helpers/npm-pack.js";

// Proves the packed tarball resolves and runs under real Node from a clean
// project outside the repo. Nothing here may read back into the repo's src/ or
// dist/.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const pkgVersion = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))).version;

const ProbeOutputSchema = z.strictObject({
  version: z.string(),
  resolved: z.string(),
});

const TracerStageSchema = z.discriminatedUnion("stage", [
  z.strictObject({ stage: z.literal("run-spec"), version: z.literal(2), operations: z.number() }),
  z.strictObject({ stage: z.literal("run-plan"), version: z.literal(1), steps: z.number() }),
  z.strictObject({
    stage: z.literal("finalize"),
    surfaces: z.array(z.string()),
    executors: z.array(z.string()),
    prefix: z.string(),
  }),
  z.strictObject({
    stage: z.literal("dispatch"),
    statuses: z.array(z.string()),
    echoed: z.array(z.string()),
  }),
  z.strictObject({ stage: z.literal("envelope"), statuses: z.array(z.string()) }),
  z.strictObject({
    stage: z.literal("report"),
    outcome: z.string(),
    steps: z.array(z.string()),
  }),
]);

const CompilerStageSchema = z.discriminatedUnion("stage", [
  z.strictObject({
    stage: z.literal("compile"),
    artifacts: z.array(z.string()),
    manifestPath: z.string(),
  }),
  z.strictObject({ stage: z.literal("verify-fresh"), fresh: z.literal(true) }),
  z.strictObject({
    stage: z.literal("verify-stale"),
    fresh: z.literal(false),
    classes: z.array(z.string()),
    details: z.array(z.string()),
  }),
  z.strictObject({ stage: z.literal("verify-restored"), fresh: z.literal(true) }),
  z.strictObject({
    stage: z.literal("expand"),
    plans: z.number(),
    personas: z.array(z.string()),
    planIds: z.array(z.string()),
    calls: z.array(z.string()),
  }),
]);

let fixtureDir: string;
let packDir: string;
let attestBin: string;
let installedBrowserAutomation: string[] = [];
const BROWSER_AUTOMATION_PACKAGES = [
  "playwright",
  "playwright-core",
  "puppeteer-core",
  "patchright-core",
];

function filesUnder(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out.sort();
}

beforeAll(() => {
  // Under os.tmpdir(), outside the repo tree, so the fixture has no filesystem
  // path back into src/ or dist/.
  packDir = mkdtempSync(join(tmpdir(), "attest-e2e-pack-"));
  fixtureDir = mkdtempSync(join(tmpdir(), "attest-e2e-fixture-"));

  // packTarball builds current src into a staging copy and packs that, so the
  // dist/ other suites are executing is not rewritten.
  const { filename } = packTarball(repoRoot, packDir);

  writeFileSync(
    join(fixtureDir, "package.json"),
    `${JSON.stringify(
      {
        name: "attest-fixture-consumer",
        version: "0.0.0",
        private: true,
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
  // The tarball alone first, to prove a consumer's install pulls no
  // browser-automation package: the browser runs in the session image.
  execFileSync("npm", ["install", "--prefix", fixtureDir, join(packDir, filename)], {
    cwd: fixtureDir,
    encoding: "utf8",
    // npm resolves the tarball's dependencies from the registry on a cold machine.
    timeout: 300_000,
  });
  installedBrowserAutomation = BROWSER_AUTOMATION_PACKAGES.filter((name) =>
    existsSync(join(fixtureDir, "node_modules", name)),
  );

  // Playwright is the test harness's own dependency: the Chromium gate copied
  // into the fixture below launches the browser through it.
  const playwrightVersion = z
    .object({ version: z.string() })
    .parse(
      JSON.parse(readFileSync(join(repoRoot, "node_modules/playwright/package.json"), "utf8")),
    ).version;
  execFileSync("npm", ["install", "--prefix", fixtureDir, `playwright@${playwrightVersion}`], {
    cwd: fixtureDir,
    encoding: "utf8",
    timeout: 300_000,
  });

  attestBin = join(fixtureDir, "node_modules", ".bin", "attest");
}, 420_000);

afterAll(() => {
  rmSync(packDir, { recursive: true, force: true });
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("fixture E2E: packed tarball installed into a clean consumer", () => {
  it("installsNoBrowserAutomationPackage: the browser lives in the session image, not the consumer's node_modules", () => {
    expect(installedBrowserAutomation).toEqual([]);
  });

  it("executes the live CLI approval fixture from the installed package", (context) => {
    const project = join(fixtureDir, "cli-process-app");
    cpSync(join(repoRoot, "tests/fixtures/cli-process-app"), project, { recursive: true });
    const gate = readFileSync(join(repoRoot, "tests/backends/shuru/chromium-gate.ts"), "utf8");
    writeFileSync(
      join(project, "chromium-gate.js"),
      ts.transpileModule(gate, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText,
    );
    const out = execFileSync("node", [join(project, "probe.mjs")], {
      cwd: project,
      encoding: "utf8",
      timeout: 60_000,
    });
    const schema = z.union([
      z.strictObject({ skipped: z.string() }),
      z.strictObject({
        statuses: z.array(z.enum(["completed", "failed", "timeout"])),
        pendingAtStart: z.boolean(),
        exitCode: z.number(),
        confirmed: z.boolean(),
        diagnostics: z.array(
          z.strictObject({
            severity: z.enum(["info", "warning", "error"]),
            code: z.string(),
            message: z.string(),
            detail: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      }),
    ]);
    const result = schema.parse(JSON.parse(out));
    if ("skipped" in result) {
      console.warn(`SKIP: ${result.skipped}`);
      context.skip();
      return;
    }
    expect(result.statuses).toEqual(["completed", "completed", "completed"]);
    expect(result.pendingAtStart).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.confirmed).toBe(true);
    expect(result.diagnostics).toEqual([]);
    execFileSync(
      "node",
      [
        join(fixtureDir, "node_modules/typescript/bin/tsc"),
        "--noEmit",
        "--skipLibCheck",
        "--module",
        "NodeNext",
        "--target",
        "ES2022",
        join(project, "acceptance/drivers/web/approval.ts"),
      ],
      { cwd: project, encoding: "utf8", timeout: 30_000 },
    );
    execFileSync(attestBin, ["compile"], { cwd: project, encoding: "utf8", timeout: 30_000 });
    // Three sequential child budgets total 120s; allow 30s for setup and assertions.
  }, 150_000);

  it("resolves the exports map via a real import, from the fixture — not the repo", () => {
    const probe = join(fixtureDir, "probe.mjs");
    writeFileSync(
      probe,
      [
        'import { ATTEST_VERSION, createAttestApp } from "@sageox/attest";',
        'if (typeof ATTEST_VERSION !== "string") { throw new Error("ATTEST_VERSION missing"); }',
        'if (typeof createAttestApp !== "function") { throw new Error("createAttestApp missing"); }',
        'const resolved = import.meta.resolve("@sageox/attest");',
        "console.log(JSON.stringify({ version: ATTEST_VERSION, resolved }));",
        "",
      ].join("\n"),
    );

    const out = execFileSync("node", [probe], {
      cwd: fixtureDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    const result = ProbeOutputSchema.parse(JSON.parse(out.trim()));

    expect(result.version).toBe(pkgVersion);
    // realpathSync canonicalizes macOS's /var -> /private/var symlink so the path
    // matches what Node's resolver reports.
    expect(fileURLToPath(result.resolved)).toBe(
      join(realpathSync(fixtureDir), "node_modules", "@sageox", "attest", "dist", "index.js"),
    );
  });

  it("runs the six-stage tracer thread on stock node against the installed package", () => {
    // Disk-driver resolution is deliberately absent: the driver walker matches
    // .ts files only and stock Node cannot import .ts. tests/tracer.test.ts
    // covers that step.
    const probe = join(fixtureDir, "tracer-probe.mjs");
    writeFileSync(
      probe,
      [
        "import {",
        "  SCENARIO_REPORT_VERSION, createAttestApp, defineExecutor, defineSurface,",
        "  parseScenarioReport,",
        '} from "@sageox/attest";',
        // The middle stages are engine internals, reached through the installed
        // dist barrels by relative path because the exports map refuses them as
        // bare subpaths.
        "import {",
        "  RUN_PLAN_VERSION, RUNTIME_ENVELOPE_VERSION, parseRunPlanV1, parseRunSpecV2,",
        "  parseRuntimeEnvelope,",
        '} from "./node_modules/@sageox/attest/dist/contracts/index.js";',
        'import { createVerbContext } from "./node_modules/@sageox/attest/dist/app/index.js";',
        "",
        "const emit = (stage, detail) => console.log(JSON.stringify({ stage, ...detail }));",
        "",
        "// Stage 1 — RunSpec v2 trust-boundary parse of hand-written wire JSON.",
        "const spec = parseRunSpecV2(JSON.parse(JSON.stringify({",
        "  version: 2,",
        '  source: { kind: "action", id: "probe-action" },',
        "  operations: [",
        '    { call: { surface: "probe", module: "steps", verb: "first" }, body: { text: "one" } },',
        '    { call: { surface: "probe", module: "steps", verb: "second" }, body: { text: "two" } },',
        "  ],",
        "})));",
        'emit("run-spec", { version: spec.version, operations: spec.operations.length });',
        "",
        "// Stage 2 — RunPlan v1 DERIVED from the parsed spec (no disk-driver",
        "// resolution in this leg: .ts-only walker + stock Node — see the",
        "// committing test for the full rationale).",
        "const plan = parseRunPlanV1(JSON.parse(JSON.stringify({",
        "  version: RUN_PLAN_VERSION,",
        '  planId: "probe-plan",',
        '  scenario: "tarball tracer scenario",',
        "  spec: { specVersion: spec.version, source: spec.source },",
        "  steps: spec.operations.map((op) => ({ call: op.call, body: op.body })),",
        "})));",
        'emit("run-plan", { version: plan.version, steps: plan.steps.length });',
        "",
        "// Stage 3 — registration + finalize through the installed package.",
        "const probeType = defineExecutor({",
        '  id: "probe",',
        '  defaults: { prefix: "probe:" },',
        '  runtime: { module: "attest-probe:executor", exportName: "createProbeExecutor" },',
        '  actions: { echo: (text) => ({ executor: "probe", kind: "echo", payload: { text } }) },',
        "});",
        "const app = createAttestApp({",
        '  project: { name: "probe", acceptanceRoot: new URL("./acceptance/", import.meta.url),',
        '    features: "features/**/*.feature", businessActions: "business-actions/*.md",',
        '    verifications: "verifications/*.md", compiledRoot: "compiled" },',
        '  compiler: { excludedTags: [], phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },',
        '    ambiguity: "fail", requireFreshBeforeExpand: true, runSpecVersion: 2 },',
        '  personas: "personas.md",',
        '  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },',
        "});",
        'app.registerSurface(defineSurface({ id: "probe", title: "Probe" }));',
        "app.registerExecutor(probeType);",
        "const registry = await app.finalize();",
        'const finalized = registry.executors.find((e) => e.id === "probe");',
        'emit("finalize", { surfaces: [...registry.surfaces.keys()], executors: registry.executors.map((e) => e.id), prefix: finalized.config.prefix });',
        "",
        "// Stage 4 — dispatch each PLAN step through the public VerbContext,",
        "// against an instance configured from the FINALIZED config (stage 3).",
        "const instance = {",
        '  id: "probe",',
        "  async execute(action) {",
        '    return { status: "completed", raw: { echoed: `${finalized.config.prefix}${action.payload.text}` } };',
        "  },",
        "};",
        'const verbCtx = createVerbContext({ executors: new Map([["probe", instance]]), ctx: { signal: new AbortController().signal } });',
        "const outcomes = [];",
        "for (const step of plan.steps) {",
        "  outcomes.push(await verbCtx.dispatch(probeType.actions.echo(String(step.body.text))));",
        "}",
        'emit("dispatch", { statuses: outcomes.map((o) => o.status), echoed: outcomes.map((o) => o.raw.echoed) });',
        "",
        "// Stage 5 — wrap each dispatch outcome in a RuntimeEnvelope (fixed",
        "// instant: deterministic output for the committing test to assert on).",
        'const startedAt = "2026-01-01T00:00:00.000Z";',
        "const envelopes = outcomes.map((o) => parseRuntimeEnvelope({",
        "  version: RUNTIME_ENVELOPE_VERSION, status: o.status, data: o.raw,",
        "  diagnostics: o.diagnostics ?? [], timing: { startedAt, durationMs: 0 },",
        "}));",
        'emit("envelope", { statuses: envelopes.map((e) => e.status) });',
        "",
        "// Stage 6 — assemble the ScenarioReport FROM the envelopes + plan steps",
        "// (v2 grouped shape: operations under one GherkinStep; the",
        "// llm rollup is stated zeros, never absent).",
        "const operations = plan.steps.map((step, i) => ({",
        '  call: step.call, status: envelopes[i].status === "completed" ? "passed" : "failed",',
        "  durationMs: envelopes[i].timing.durationMs, diagnostics: envelopes[i].diagnostics, evidence: [], checks: [],",
        "}));",
        'const allPassed = operations.every((s) => s.status === "passed");',
        "const report = parseScenarioReport({",
        "  version: SCENARIO_REPORT_VERSION, scenario: plan.scenario, rule: null,",
        '  outcome: allPassed ? "passed" : "failed",',
        '  sessionStatus: "completed", startedAt, durationMs: 0,',
        '  sessions: [{ persona: "probe", sessionId: "sid_probe", baseRelease: null }],',
        '  steps: [{ stepText: plan.scenario, phase: "when", persona: "probe",',
        '    source: { l2File: "business-actions/probe-action.md", kind: "action" },',
        '    status: allPassed ? "passed" : "failed", startedAt, durationMs: 0, operations }],',
        "  pulledEvidence: [],",
        "  diagnostics: [],",
        "  llm: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedInputTokens: 0,",
        "    inferenceTimeMs: 0, costUsd: 0, verbCallCount: 0, meteredCallCount: 0, llmCallCount: 0 },",
        "});",
        'emit("report", { outcome: report.outcome, steps: report.steps.flatMap((s) => s.operations.map((o) => o.status)) });',
        "",
      ].join("\n"),
    );

    const out = execFileSync("node", [probe], {
      cwd: fixtureDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    const stages = out
      .trim()
      .split("\n")
      .map((line) => TracerStageSchema.parse(JSON.parse(line)));

    expect(stages).toEqual([
      { stage: "run-spec", version: 2, operations: 2 },
      { stage: "run-plan", version: 1, steps: 2 },
      { stage: "finalize", surfaces: ["probe"], executors: ["probe"], prefix: "probe:" },
      {
        stage: "dispatch",
        statuses: ["completed", "completed"],
        echoed: ["probe:one", "probe:two"],
      },
      { stage: "envelope", statuses: ["completed", "completed"] },
      { stage: "report", outcome: "passed", steps: ["passed", "passed"] },
    ]);
  });

  it("compiles, verifies freshness per class, and expands a corpus through the installed package on stock node", () => {
    const acceptance = join(fixtureDir, "acceptance");
    mkdirSync(join(acceptance, "features"), { recursive: true });
    mkdirSync(join(acceptance, "business-actions"), { recursive: true });
    mkdirSync(join(acceptance, "verifications"), { recursive: true });

    writeFileSync(
      join(acceptance, "features", "greeting.feature"),
      [
        "Feature: Greeting board",
        "",
        "  Scenario: Casey posts a greeting",
        "    When Casey posts a greeting",
        "    Then Casey should see a welcome note",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(acceptance, "business-actions", "post-greeting.md"),
      [
        "---",
        "doc-audience: human",
        "status: validated",
        "aliases:",
        "  primary:",
        '    - "{persona} posts a greeting"',
        "---",
        "",
        "# Business Action: Post Greeting",
        "",
        "```yaml runspec=primary",
        "version: 2",
        "source:",
        "  kind: action",
        "  id: post-greeting",
        "operations:",
        "  - call:",
        "      surface: board",
        "      module: greetings",
        "      verb: post",
        "    body:",
        "      channel: general",
        "    assert:",
        '      - expr: ".data.posted == true"',
        "        check: greeting was posted",
        "```",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(acceptance, "verifications", "welcome-note.md"),
      [
        "---",
        "doc-audience: human",
        "status: validated",
        "aliases:",
        "  verification:",
        '    - "{persona} should see a welcome note"',
        "---",
        "",
        "# Verification: Welcome Note",
        "",
        "```yaml runspec=verification",
        "version: 2",
        "source:",
        "  kind: verification",
        "  id: welcome-note",
        "operations:",
        "  - call:",
        "      surface: board",
        "      module: greetings",
        "      verb: check",
        "    assert:",
        '      - expr: ".data.welcomed == true"',
        "        check: the welcome note is visible",
        "```",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(acceptance, "personas.md"),
      [
        "---",
        "# Synthetic personas only — invented for this out-of-repo fixture.",
        "personas:",
        "  - key: casey",
        "    name: casey",
        "    defaults:",
        "      NAME: Casey Placeholder",
        "      EMAIL: casey@example.com",
        '      PASSWORD: "Test1234!"',
        "  - key: drew",
        "    name: drew",
        "    defaults:",
        "      NAME: Drew Placeholder",
        "      EMAIL: drew@example.com",
        '      PASSWORD: "Test1234!"',
        "---",
        "",
        "# Fixture personas",
        "",
      ].join("\n"),
    );

    const probe = join(fixtureDir, "compiler-probe.mjs");
    writeFileSync(
      probe,
      [
        'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
        'import { fileURLToPath } from "node:url";',
        'import { parseAttestConfig } from "@sageox/attest";',
        'import { emitCorpus, expandCorpus, verifySelection } from "./node_modules/@sageox/attest/dist/compiler/index.js";',
        "",
        "const emit = (stage, detail) => console.log(JSON.stringify({ stage, ...detail }));",
        "",
        "const config = parseAttestConfig({",
        '  project: { name: "fixture-corpus", acceptanceRoot: new URL("./acceptance/", import.meta.url),',
        '    features: "features/**/*.feature", businessActions: "business-actions/**/*.md",',
        '    verifications: "verifications/**/*.md", compiledRoot: "compiled" },',
        '  compiler: { excludedTags: ["@wip"], phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },',
        '    ambiguity: "fail", requireFreshBeforeExpand: true, runSpecVersion: 2 },',
        '  personas: "personas.md",',
        '  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },',
        "});",
        "",
        "// Inline driver registry: the signature source (no .ts driver walk on",
        "// stock node).",
        "const drivers = [{",
        '  surface: "board", moduleId: "greetings", specifier: "greetings.ts",',
        "  verbs: { post: () => ({}), check: () => ({}) },",
        "}];",
        "",
        "// Stage 1 — compile: reviewable artifacts + selectionManifest on disk.",
        "const result = emitCorpus(config, drivers);",
        'emit("compile", { artifacts: result.artifacts.map((a) => a.path), manifestPath: result.manifestPath });',
        "",
        "// Stage 2 — verify: unchanged corpus is fresh.",
        'emit("verify-fresh", { fresh: verifySelection(config, drivers).fresh });',
        "",
        "// Stage 3 — mutate a feature: verify flips stale NAMING the input class.",
        'const featurePath = fileURLToPath(new URL("./acceptance/features/greeting.feature", import.meta.url));',
        'const originalFeature = readFileSync(featurePath, "utf8");',
        'appendFileSync(featurePath, "\\n# drift\\n");',
        "const staleOutcome = verifySelection(config, drivers);",
        'emit("verify-stale", { fresh: staleOutcome.fresh, classes: staleOutcome.fresh ? [] : staleOutcome.stale.map((s) => s.class), details: staleOutcome.fresh ? [] : staleOutcome.stale.map((s) => s.detail) });',
        "",
        "// Stage 4 — restore: fresh again (the gate is reversible, not latched).",
        "writeFileSync(featurePath, originalFeature);",
        'emit("verify-restored", { fresh: verifySelection(config, drivers).fresh });',
        "",
        "// Stage 5 — expand through the requireFreshBeforeExpand gate to ordered",
        "// RunPlan v1 instances.",
        "const plans = expandCorpus(config, drivers);",
        'emit("expand", { plans: plans.length, personas: plans.map((p) => p.persona), planIds: plans.map((p) => p.plan.planId), calls: plans.map((p) => p.plan.steps.map((s) => `${s.call.surface}/${s.call.module}/${s.call.verb}`).join(",")) });',
        "",
      ].join("\n"),
    );

    const out = execFileSync("node", [probe], {
      cwd: fixtureDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    const stages = out
      .trim()
      .split("\n")
      .map((line) => CompilerStageSchema.parse(JSON.parse(line)));

    expect(stages).toEqual([
      {
        stage: "compile",
        artifacts: ["compiled/greeting.plan.json"],
        manifestPath: "compiled/selection.manifest.json",
      },
      { stage: "verify-fresh", fresh: true },
      {
        stage: "verify-stale",
        fresh: false,
        classes: ["feature"],
        details: ["features/greeting.feature changed"],
      },
      { stage: "verify-restored", fresh: true },
      {
        stage: "expand",
        plans: 2,
        personas: ["casey", "casey"],
        planIds: ["casey-posts-a-greeting-i0-s0", "casey-posts-a-greeting-i0-s1"],
        calls: ["board/greetings/post", "board/greetings/check"],
      },
    ]);
  });

  it("runs compile → verify → exec → report through the installed package on stock node (C11)", () => {
    const projectDir = join(fixtureDir, "board-app");
    cpSync(fileURLToPath(new URL("./fixtures/cli-app/", import.meta.url)), projectDir, {
      recursive: true,
    });

    // Fake opaque secret: only env-binding value redaction can mask it in the
    // persisted evidence.
    const SECRET = "FAKE-TARBALL-OPAQUE-SECRET-not-a-real-credential-1122334455";
    const env = { ...process.env, FIXTURE_API_KEY: SECRET };
    const opts = { cwd: projectDir, encoding: "utf8" as const, timeout: 120_000, env };

    execFileSync(attestBin, ["compile"], opts);
    execFileSync(attestBin, ["verify"], opts);
    const stdout = execFileSync(attestBin, ["exec"], opts); // throws unless exit 0

    const match = stdout.match(/^report (.+)$/m);
    expect(match).not.toBeNull();
    const reportPath = (match as RegExpMatchArray)[1];
    expect(existsSync(reportPath)).toBe(true);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios).toHaveLength(1);
    expect(report.scenarios[0].report.steps.map((s) => s.status)).toEqual(["passed", "passed"]);
    // The goldens pin their own version, so this is the one place the real
    // stamped package version is proven.
    expect(report.engine.name).toBe("@sageox/attest");
    expect(report.engine.version).toBe(pkgVersion);
    expect(report.engine.corpusRoot).toBe("acceptance");
    expect(report.engine.corpusHash).toBe(
      sha256ContentHashForFile(
        join(projectDir, "acceptance", "compiled", "selection.manifest.json"),
      ),
    );
    expect(report.scenarios[0].report.steps[0].operations[0]?.envelope?.data).toEqual({
      posted: true,
      echoed: "echo:posted:general",
    });

    // The mask marker in the subprocess log proves the value flowed and was
    // scrubbed.
    const runDir = join(reportPath, "..");
    const files = filesUnder(runDir);
    for (const f of files) expect(readFileSync(f, "utf8")).not.toContain(SECRET);
    const logBytes = files
      .filter((f) => f.endsWith(".log"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    expect(logBytes).toContain("<redacted-secret>");

    const reportOut = execFileSync(attestBin, ["report"], opts);
    expect(reportOut).toContain("scenarios 1/1 passed");

    // The renderer's stylesheet and page chrome reach a consumer only as compiled
    // `dist/dashboard/*`, so a missing dist entry fails only on this path.
    const htmlMatch = reportOut.match(/^html (.+)$/m);
    expect(htmlMatch, `no html line in:\n${reportOut}`).not.toBeNull();
    const htmlPath = (htmlMatch as RegExpMatchArray)[1] as string;
    const page = readFileSync(htmlPath, "utf8");
    expect(page).toContain("<!doctype html>");
    expect(page).toContain(`Attest run ${report.runId}`);
    expect(page).not.toContain("<script");
    expect(page).not.toContain(runDir);
    expect(page).not.toContain(SECRET);

    // A run directory copied out of the project must render from a cwd with no
    // `attest.server.ts` above it: a triage machine has the CI artifact and the
    // installed package, never the project.
    const unpacked = join(fixtureDir, "unpacked-artifact", "run_from_ci");
    cpSync(runDir, unpacked, { recursive: true });
    expect(existsSync(join(fixtureDir, "attest.server.ts"))).toBe(false);
    // esbuild is installed for the Shuru backend's guest bundle. Rendering a
    // report must not need it, so it is moved out of reach for this one.
    const esbuild = join(fixtureDir, "node_modules", "esbuild");
    renameSync(esbuild, `${esbuild}.away`);
    let artifactOut: string;
    try {
      artifactOut = execFileSync(attestBin, ["report", unpacked], { ...opts, cwd: fixtureDir });
    } finally {
      renameSync(`${esbuild}.away`, esbuild);
    }
    expect(artifactOut).toContain("scenarios 1/1 passed");
    const artifactHtml = artifactOut.match(/^html (.+)$/m);
    expect(artifactHtml, `no html line in:\n${artifactOut}`).not.toBeNull();
    const artifactPage = readFileSync((artifactHtml as RegExpMatchArray)[1] as string, "utf8");
    expect(artifactPage).toContain(`Attest run ${report.runId}`);
    expect(artifactPage).not.toContain(SECRET);
    expect(
      existsSync(
        join(
          fixtureDir,
          "node_modules",
          "@sageox",
          "attest",
          "dist",
          "dashboard",
          "spa",
          "bundle.js",
        ),
      ),
    ).toBe(true);
  });

  it("initScaffoldsFromTheInstalledPackage: init → compile, skills at both paths, recipe executable", () => {
    // `skills/attest/` and `scripts/attest-base/` are not code, so they reach a
    // consumer only through package.json `files`. In-repo tests stay green if
    // either entry is dropped, because both trees are on disk there.
    const projectDir = join(fixtureDir, "scaffold");
    mkdirSync(projectDir, { recursive: true });
    const opts = { cwd: projectDir, encoding: "utf8" as const, timeout: 120_000 };

    const initOut = execFileSync(attestBin, ["init"], opts);
    expect(initOut).toContain("created tests/bdd/attest.server.ts");

    // The `--app tests/bdd` form is needed because the app entry nests below the
    // cwd, where upward discovery cannot see it.
    const compileOut = execFileSync(attestBin, ["compile", "--app", "tests/bdd"], opts);
    expect(compileOut).toContain("compiled compiled/session-sanity.plan.json");

    // Compared against the packaged tree, not the repo's copy.
    const installedRoot = join(fixtureDir, "node_modules", "@sageox", "attest");
    const packagedSkills = join(installedRoot, "skills", "attest");
    const skillFiles = filesUnder(packagedSkills).map((abs) => relative(packagedSkills, abs));
    // Pinned exactly, not `length > 0`: a reference file dropped from packaging
    // leaves dangling links that a walk-and-compare would report as a pass.
    expect(skillFiles).toEqual([
      "SKILL.md",
      join("references", "compile.md"),
      join("references", "drivers.md"),
      join("references", "exec.md"),
      join("references", "executors.md"),
      join("references", "onboarding.md"),
      join("references", "review.md"),
      join("references", "scenarios.md"),
    ]);
    for (const dest of [".claude/skills/attest", ".agents/skills/attest"]) {
      for (const rel of skillFiles) {
        const copied = join(projectDir, dest, rel);
        expect(existsSync(copied), `${dest}/${rel} missing from the scaffold`).toBe(true);
        expect(
          readFileSync(copied).equals(readFileSync(join(packagedSkills, rel))),
          `${dest}/${rel} differs from the installed package's copy`,
        ).toBe(true);
      }
    }

    // pack.test.ts pins the mode npm records in the tarball; this pins what
    // survives extraction. Only the owner-execute bit is claimed, since npm
    // normalizes group/other bits.
    const buildScript = join(installedRoot, "scripts", "attest-base", "build.sh");
    expect(statSync(buildScript).mode & 0o100).toBe(0o100);
  });

  it("runs the installed attest bin with exit 0 for --version", () => {
    const out = execFileSync(attestBin, ["--version"], {
      cwd: fixtureDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out.trim()).toBe(pkgVersion);
  });

  it("runs the installed attest bin with exit 0 for --help", () => {
    const out = execFileSync(attestBin, ["--help"], {
      cwd: fixtureDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out).toContain("Usage:");
  });

  it("fails the installed attest bin with exit 1 and a diagnostic for an unknown command", () => {
    let status: number | undefined;
    let stderr = "";
    try {
      execFileSync(attestBin, ["frob"], {
        cwd: fixtureDir,
        encoding: "utf8",
        timeout: 30_000,
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      status = e.status;
      stderr = e.stderr ?? "";
    }
    expect(status).toBe(1);
    expect(stderr).toContain("unknown command 'frob'");
  });
});
