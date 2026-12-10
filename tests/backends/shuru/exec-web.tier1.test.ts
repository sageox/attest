import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { flattenScenarioOperations } from "../../../src/contracts/index.js";
import { parseRunReport } from "../../../src/index.js";
import { repoRoot, stderrBesidesProgress, useTier1Substrate } from "./tier1.js";

// The real run is gated on ATTEST_REAL_LLM_SMOKE=1 and a host-side
// ANTHROPIC_API_KEY: it spends VM boots, a Chromium launch and provider tokens.
// The --dry-run cell runs unconditionally on the tier-1 substrate. Both skip
// when shuru, attest-base or dist/ is absent.

const VM_CASE_TIMEOUT_MS = 600_000;
const cliEntry = join(repoRoot, "dist", "cli.js");
const fixtureDir = join(repoRoot, "tests", "fixtures", "shuru-web-app");

const substrate = useTier1Substrate("exec-web.tier1", { dist: true });
const reason =
  substrate.staticReason ?? (existsSync(cliEntry) ? null : "dist/ is not built (run `pnpm build`)");

const REAL_OPTED_IN =
  process.env.ATTEST_REAL_LLM_SMOKE === "1" && (process.env.ANTHROPIC_API_KEY ?? "") !== "";

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, args: string[], env: Record<string, string> = {}): CliResult {
  const result = spawnSync("node", [cliEntry, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 540_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runCliOk(cwd: string, args: string[], env: Record<string, string> = {}): CliResult {
  const result = runCli(cwd, args, env);
  if (result.status !== 0) {
    throw new Error(
      `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    );
  }
  return result;
}

function reportOf(result: CliResult) {
  const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
  expect(reportPath).toBeTruthy();
  return {
    reportPath: reportPath as string,
    report: parseRunReport(JSON.parse(readFileSync(reportPath as string, "utf8"))),
  };
}

const gotoRawSchema = z.object({ url: z.string(), settled: z.boolean() }).strict();
const extractRawSchema = z.object({ query: z.string(), data: z.unknown() }).strict();
const actRawSchema = z
  .object({
    success: z.boolean(),
    action: z.string(),
    cacheStatus: z.enum(["hit", "miss", "bypass"]),
    message: z.string(),
  })
  .strict();

describe.runIf(reason !== null)("attest exec web (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("attest exec on a Shuru web project (tier 1)", () => {
  let stageRoot: string;
  let project: string;

  beforeAll(() => {
    if (reason !== null) return;
    stageRoot = mkdtempSync(join(tmpdir(), "attest-shuru-exec-web-"));
    project = join(stageRoot, "proj");
    cpSync(fixtureDir, project, { recursive: true });
    mkdirSync(join(project, "node_modules", "@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(project, "node_modules", "@sageox", "attest"), "dir");
  });

  afterAll(() => {
    if (stageRoot !== undefined) rmSync(stageRoot, { recursive: true, force: true });
  });

  it(
    "dryRunOptOutRunsTheSameProjectThroughTheStubInsideRealVmsAndReportsSimulated",
    () => {
      runCliOk(project, ["compile"]);
      // The dummy key exists only so `shuru --secret` has an env var to bind;
      // --dry-run never calls a model. Synthetic, never a credential.
      const env: Record<string, string> =
        (process.env.ANTHROPIC_API_KEY ?? "") === ""
          ? { ANTHROPIC_API_KEY: "synthetic-dry-run-placeholder-value" }
          : {};

      const result = runCli(project, ["exec", "--dry-run"], env);
      expect(stderrBesidesProgress(result.stderr)).toEqual([]);
      expect(result.status).toBe(0);

      const { report } = reportOf(result);
      expect(report.finalizeStatus).toBe("passed");
      expect(report.browser).toEqual({ mode: "simulated" });
      const scenario0 = report.scenarios[0];
      const steps = scenario0 ? flattenScenarioOperations(scenario0.report) : [];
      expect(steps.map((s) => s.status)).toEqual(["passed", "passed", "passed"]);
      // The stub sentinel is the extract data; the real cell below asserts the opposite.
      const extracted = extractRawSchema.parse(steps[1]?.envelope?.data);
      expect((extracted.data as Record<string, unknown>).stub).toBe(true);

      const crash = report.scenarios.find(
        (s) => s.report.scenario === "Casey visits the crashing demo page",
      );
      expect(crash).toBeDefined();
      const crashSteps = crash ? flattenScenarioOperations(crash.report) : [];
      expect(crashSteps.map((s) => s.status)).toEqual(["passed", "passed"]);
    },
    VM_CASE_TIMEOUT_MS,
  );

  it(
    "defaultExecRunsARealBrowserWithARealModelAndLandsEvidenceBytes",
    (ctx) => {
      if (!REAL_OPTED_IN) {
        console.warn(
          "SKIP (exec-web.tier1): set ATTEST_REAL_LLM_SMOKE=1 with a host-side ANTHROPIC_API_KEY to run the CLI real smoke (spends a microVM boot, a Chromium launch, and real Anthropic tokens)",
        );
        ctx.skip();
        return;
      }
      runCliOk(project, ["compile"]);

      // No flags: real is the default for a web project.
      const result = runCli(project, ["exec"]);
      expect(stderrBesidesProgress(result.stderr)).toEqual([]);
      expect(result.status).toBe(0);

      const { report } = reportOf(result);
      expect(report.finalizeStatus).toBe("passed");
      expect(report.browser).toEqual({ mode: "real" });
      expect(report.network).toEqual({
        allowHosts: ["api.anthropic.com", "example.com", "www.iana.org", "iana.org"],
        enforced: true,
        unrestricted: false,
      });

      const scenario = report.scenarios[0];
      const steps = scenario ? flattenScenarioOperations(scenario.report) : [];
      expect(steps.map((s) => s.status)).toEqual(["passed", "passed", "passed"]);

      // The stub echoes the path without ever settling a URL.
      const nav = gotoRawSchema.parse(steps[0]?.envelope?.data);
      expect(nav.settled).toBe(true);
      expect(nav.url).toMatch(/^https:\/\/example\.com\//);

      const extracted = extractRawSchema.parse(steps[1]?.envelope?.data);
      const data = extracted.data as Record<string, unknown> | null;
      expect(data).not.toBeNull();
      expect(data?.stub).toBeUndefined();
      expect(JSON.stringify(extracted.data)).toMatch(/example domain/i);

      // The stub's fixed message is "acted"; a real ActResult carries Stagehand's
      // own description.
      const acted = actRawSchema.parse(steps[2]?.envelope?.data);
      expect(acted.success).toBe(true);
      expect(acted.message).not.toBe("acted");

      // Only a real model produces nonzero totals: every host-side test measures a
      // driver double.
      const totals = report.llmTotals;
      // The extract and the act are the LLM-capable calls; the goto is not counted.
      expect(totals.verbCallCount).toBe(2);
      expect(totals.meteredCallCount).toBe(2);
      expect(totals.llmCallCount).toBe(2);
      expect(totals.promptTokens).toBeGreaterThan(0);
      expect(totals.completionTokens).toBeGreaterThan(0);
      expect(totals.inferenceTimeMs).toBeGreaterThan(0);
      // Unpriced, not free: Attest ships no rate table for a user-supplied model.
      expect(totals.costUsd).toBe(0);
      expect(scenario?.report.llm).toEqual(totals);

      const screenshotRef = steps[0]?.evidence.find((e) => e.kind === "screenshot");
      expect(screenshotRef).toBeDefined();
      const runsRoot = join(project, ".attest", "runs");
      const pulled = readFileSync(
        join(
          runsRoot,
          report.runId,
          "scenarios",
          scenario?.scenarioInstanceId ?? "",
          "casey",
          screenshotRef?.path ?? "",
        ),
      );
      expect(pulled.byteLength).toBeGreaterThan(1000);
      expect(pulled.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Named by no EvidenceRef, so read at its well-known session path.
      // browser-death.tier1.test.ts carries the unconditional version of these
      // assertions; this cell adds a redirect-capable target.
      const sessionRoot = join(
        runsRoot,
        report.runId,
        "scenarios",
        scenario?.scenarioInstanceId ?? "",
        "casey",
      );
      const networkLines = readFileSync(join(sessionRoot, "web", "network.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(networkLines.some((r) => r.kind === "unavailable")).toBe(false);
      const requests = networkLines.filter((r) => typeof r.url === "string" && r.url !== "");
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.some((r) => String(r.url).includes("example.com"))).toBe(true);
      for (const r of requests) {
        expect(["pending", "complete", "failed"]).toContain(r.outcome);
      }
      let redactedSeen = 0;
      const assertRedacted = (value: unknown): void => {
        if (typeof value !== "string") return;
        const q = value.indexOf("?");
        if (q === -1) return;
        expect(value.slice(q)).toMatch(/^\?<redacted>(#<redacted>)?$/);
        redactedSeen += 1;
      };
      for (const r of networkLines) {
        for (const field of ["url", "redirectLocation"] as const) assertRedacted(r[field]);
        for (const hop of Array.isArray(r.redirects) ? r.redirects : []) {
          const h = hop as Record<string, unknown>;
          assertRedacted(h.url);
          assertRedacted(h.location);
        }
      }
      // Without this the loop is vacuous: `assertRedacted` asserts nothing for a
      // query-less value. The fixture's open-example action navigates to a synthetic
      // `?attestFixtureRef=…`, so the document span must show up redacted.
      expect(
        redactedSeen,
        "no captured URL or redirect leg carried a query — the redaction check ran against nothing",
      ).toBeGreaterThan(0);

      // Every step passes: an uncaught page exception does not fail a verb. The
      // exception is delivered asynchronously and the ring holds it until eviction,
      // so the ref may land on either goto; the second is the deterministic backstop.
      const crash = report.scenarios.find(
        (s) => s.report.scenario === "Casey visits the crashing demo page",
      );
      expect(crash).toBeDefined();
      const crashSteps = crash ? flattenScenarioOperations(crash.report) : [];
      expect(crashSteps.map((s) => s.status)).toEqual(["passed", "passed"]);

      const consoleRefs = crashSteps.flatMap((s) => s.evidence.filter((e) => e.kind === "console"));
      expect(consoleRefs.length).toBeGreaterThan(0);
      for (const ref of consoleRefs) expect(ref.label).toMatch(/^exception console: \S/);

      // The last console ref is the backstop step's write, so it must contain the
      // throw whichever goto saw it first.
      const lastConsoleRef = consoleRefs[consoleRefs.length - 1];
      const consoleText = readFileSync(
        join(
          runsRoot,
          report.runId,
          "scenarios",
          crash?.scenarioInstanceId ?? "",
          "casey",
          lastConsoleRef?.path ?? "",
        ),
        "utf8",
      );
      expect(consoleText).toContain("AttestFixtureCrash: the cart total is not a number");
      // A stack frame shows the line came through the CDP exception payload, not a
      // console.error lookalike.
      expect(consoleText).toMatch(/\n\s+at /);
      expect(consoleText).toContain("?<redacted>");
      expect(consoleText).not.toContain("synthetic-cart-token-value");
    },
    VM_CASE_TIMEOUT_MS,
  );
});

const approvalSkipReason =
  reason ?? (REAL_OPTED_IN ? null : "ATTEST_REAL_LLM_SMOKE=1 and ANTHROPIC_API_KEY are required");
if (approvalSkipReason) console.warn(`SKIP (live CLI approval): ${approvalSkipReason}`);
describe.skipIf(approvalSkipReason !== null)(
  "live CLI approval via Shuru and the built-in web executor",
  () => {
    it(
      "opens the CLI URL, approves in the real browser, and observes the original process exit",
      () => {
        const stage = mkdtempSync(join(tmpdir(), "attest-shuru-cli-process-"));
        const project = join(stage, "project");
        try {
          cpSync(join(repoRoot, "tests/fixtures/cli-process-app"), project, { recursive: true });
          mkdirSync(join(project, "node_modules/@sageox"), { recursive: true });
          symlinkSync(repoRoot, join(project, "node_modules/@sageox/attest"), "dir");
          runCliOk(project, ["compile"]);
          const result = runCliOk(project, ["exec"]);
          const { report } = reportOf(result);
          expect(report.finalizeStatus).toBe("passed");
          expect(report.browser).toEqual({ mode: "real" });
          const operations = report.scenarios.flatMap((s) => flattenScenarioOperations(s.report));
          const finish = operations.find((op) => op.call.verb === "finish");
          expect(
            z
              .strictObject({ exitCode: z.literal(0), confirmed: z.literal(true) })
              .parse(finish?.envelope?.data),
          ).toEqual({ exitCode: 0, confirmed: true });
        } finally {
          rmSync(stage, { recursive: true, force: true });
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
