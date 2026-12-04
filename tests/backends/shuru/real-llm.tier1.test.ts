import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

/**
 * Env-gated on ATTEST_REAL_LLM_SMOKE=1, on top of the tier-1 substrate gate:
 * it spends a microVM boot, a Chromium launch and real provider tokens on the
 * runner's own ANTHROPIC_API_KEY. This file only checks that variable's
 * presence; the value is never read into an assertion, a log or an error.
 */

const VM_CASE_TIMEOUT_MS = 600_000;
const MODEL = "anthropic/claude-sonnet-5";
const PROVIDER_HOST = "api.anthropic.com";
const PAGE_URL = "https://example.com/";
const EXTRACT_QUERY = "the page's main heading text";
const ACT_INSTRUCTION = "click the 'More information...' link";
// Where that link goes; allowlisted so the click's navigation isn't strangled
// by the armed allowlist mid-act.
const ACT_TARGET_HOSTS = ["www.iana.org", "iana.org"];

const OPTED_IN = process.env.ATTEST_REAL_LLM_SMOKE === "1";
// Conditional hook registration on purpose: a run that has not opted in must
// not queue on the shared substrate lock for a suite that skips every test.
const substrate = OPTED_IN ? useTier1Substrate("real-llm.tier1", { dist: true }) : undefined;
const reason = !OPTED_IN
  ? "env-gated: set ATTEST_REAL_LLM_SMOKE=1 to run the real-LLM smoke (spends a microVM boot, a Chromium launch, and real Anthropic tokens)"
  : (substrate?.staticReason ?? null);

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function smokeBundleFiles(): SessionFile[] {
  const bundleDir = mkdtempSync(join(tmpdir(), "shuru-real-llm-bundle-"));
  tempDirs.push(bundleDir);
  const fixture = new URL("fixtures/real-llm/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [PROVIDER_HOST, "example.com", ...ACT_TARGET_HOSTS],
    drivers: [
      { surface: "web", module: "site", sourceUrl: new URL("drivers/web/site.ts", fixture) },
    ],
    executors: [
      {
        id: "web",
        exportName: "createWebExecutor",
        runtimeModule: "@sageox/attest",
        // 60s per Stagehand call: a real extract pays page-text extraction plus a
        // provider round trip.
        config: { model: MODEL, timeoutMs: 60_000 },
        evidence: {},
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

/** Extract runs before act on purpose: the act's click navigates away from
 *  example.com, and the extract asserts on the original page. */
function smokePlans(): ExpandedRunPlan[] {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "real-llm-smoke-i0-s0",
    scenario: "a real model drives extract and act against a real page",
    spec: { specVersion: 2, source: { kind: "action", id: "real-llm-smoke" } },
    steps: [
      {
        call: { surface: "web", module: "site", verb: "open" },
        body: { url: PAGE_URL },
        assert: [{ expr: ".data.settled == true", check: "the browser navigated and settled" }],
      },
      {
        call: { surface: "web", module: "site", verb: "extract" },
        body: { query: EXTRACT_QUERY },
        assert: [{ expr: `.data.query == "${EXTRACT_QUERY}"`, check: "the extract query ran" }],
      },
      {
        call: { surface: "web", module: "site", verb: "act" },
        body: { instruction: ACT_INSTRUCTION },
        assert: [{ expr: ".data.success == true", check: "the model performed the click" }],
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/web/real-llm-smoke.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/real-llm-smoke.md",
      scenarioInstanceId: "real-llm-smoke-i0",
      stepText: "a real model extracts the page's heading",
      plan,
    },
  ];
}

const gotoRawSchema = z.object({ url: z.string(), settled: z.boolean() }).strict();
// Parsed loosely on purpose: the claim is what the data must not be (the
// dry-run sentinel).
const extractRawSchema = z.object({ query: z.string(), data: z.unknown() }).strict();
// Strict, so the dry-run sentinel `{stub: true, instruction}` cannot satisfy it.
const actRawSchema = z
  .object({
    success: z.boolean(),
    action: z.string(),
    cacheStatus: z.enum(["hit", "miss", "bypass"]),
    message: z.string(),
  })
  .strict();

describe.runIf(reason !== null)("the real-LLM smoke is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("real LLM access from the guest (tier 1)", () => {
  it(
    "completesARealExtractThroughThePlaceholderSubstitutedKey",
    async () => {
      // Presence check only. Opting in without the key is a broken setup, so it
      // throws instead of skipping silently.
      if ((process.env.ANTHROPIC_API_KEY ?? "") === "") {
        throw new Error(
          "ATTEST_REAL_LLM_SMOKE=1 is set but ANTHROPIC_API_KEY is not in this shell's environment; source it host-side first (never echo it), e.g. eval the sops export line from your accounts file, then re-run",
        );
      }

      const orchestrator = new Orchestrator({
        provider: shuruProvider({
          secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: [PROVIDER_HOST] } },
        }),
      });
      const startedAtMs = Date.now();
      // Without a runsRoot the runner skips the evidence pull entirely.
      const runsRoot = mkdtempSync(join(tmpdir(), "shuru-real-llm-runs-"));
      tempDirs.push(runsRoot);
      try {
        const result = await runPlans(smokePlans(), {
          orchestrator,
          baseUrl: PAGE_URL,
          allowHosts: [PROVIDER_HOST, "example.com", ...ACT_TARGET_HOSTS],
          secretNames: ["ANTHROPIC_API_KEY"],
          browser: { mode: "real" },
          files: smokeBundleFiles(),
          runsRoot,
        });
        const wallMs = Date.now() - startedAtMs;
        console.log(`real-LLM smoke wall time: ${(wallMs / 1000).toFixed(1)}s`);

        const scenario0 = result.report.scenarios[0];
        const steps = scenario0 ? flattenScenarioOperations(scenario0.report) : [];

        const nav = gotoRawSchema.parse(steps[0]?.envelope?.data);
        expect(nav.settled).toBe(true);
        expect(nav.url).toMatch(/^https:\/\/example\.com\//);

        const extracted = extractRawSchema.parse(steps[1]?.envelope?.data);
        expect(extracted.query).toBe(EXTRACT_QUERY);
        const data = extracted.data as Record<string, unknown> | null;
        expect(data).not.toBeNull();
        expect(data?.stub).toBeUndefined();
        expect(JSON.stringify(extracted.data)).toMatch(/example domain/i);

        // The stub's message is the fixed string "acted".
        const acted = actRawSchema.parse(steps[2]?.envelope?.data);
        expect(acted.success).toBe(true);
        expect(acted.action).toBe(ACT_INSTRUCTION);
        expect(acted.message).not.toBe("acted");

        expect(result.report.finalizeStatus).toBe("passed");

        // Only this run measures a real model: every host-side test measures a
        // driver double, so a seam that reported zeros would pass them all.
        const totals = result.report.llmTotals;
        // The goto is navigation and is not counted.
        expect(totals.verbCallCount).toBe(2);
        expect(totals.meteredCallCount).toBe(2);
        // Both reached the model: this smoke runs against a cold guest cache.
        expect(totals.llmCallCount).toBe(2);
        expect(totals.promptTokens).toBeGreaterThan(0);
        expect(totals.completionTokens).toBeGreaterThan(0);
        expect(totals.inferenceTimeMs).toBeGreaterThan(0);
        // Unpriced, not free: Attest ships no rate table.
        expect(totals.costUsd).toBe(0);
        expect(scenario0?.report.llm).toEqual(totals);
        const perCall = steps.flatMap((step) => step.envelope?.llm ?? []);
        expect(perCall).toHaveLength(2);
        for (const record of perCall) expect(record.model).toBe(MODEL);

        expect(result.report.browser).toEqual({ mode: "real" });
        expect(result.report.network).toEqual({
          allowHosts: [PROVIDER_HOST, "example.com", ...ACT_TARGET_HOSTS],
          enforced: true,
          unrestricted: false,
        });

        const scenario = result.report.scenarios[0];
        const stepEvidence = steps[0]?.evidence ?? [];
        const screenshotRef = stepEvidence.find((e) => e.kind === "screenshot");
        expect(screenshotRef).toBeDefined();
        const persona = smokePlans()[0]?.persona ?? "solo";
        const pulledPath = join(
          runsRoot,
          result.report.runId,
          "scenarios",
          scenario?.scenarioInstanceId ?? "",
          persona,
          screenshotRef?.path ?? "",
        );
        const pulled = readFileSync(pulledPath);
        expect(pulled.byteLength).toBeGreaterThan(1000);
        // PNG magic.
        expect(pulled.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      } finally {
        orchestrator.dispose();
      }
    },
    VM_CASE_TIMEOUT_MS,
  );
});
