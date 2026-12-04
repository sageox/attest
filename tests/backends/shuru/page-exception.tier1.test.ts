import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

/**
 * `page.on("console")` drops uncaught exceptions on real Chromium; they reach
 * the console evidence through a raw `Runtime.exceptionThrown` subscription.
 * Only a real browser can show that subscription still attaches and fires
 * after a Stagehand bump. No model is called, so this runs without the env
 * gate. The page is a `data:` URL: it makes no network request.
 *
 * Skips, never fails, when shuru, attest-base or dist/ is absent.
 */

const VM_CASE_TIMEOUT_MS = 480_000;
const MODEL = "anthropic/claude-sonnet-5";
const FAKE_KEY_ENV = "ATTEST_TIER1_FAKE_LLM_KEY";

const CRASH_MESSAGE = "AttestFixtureCrash: the cart total is not a number";
const SYNTHETIC_QUERY_VALUE = "synthetic-cart-token-value";
const CRASH_PAGE_URL = `data:text/html,<title>Crash Demo</title><p id=cart-total>NaN</p><script>addEventListener('load',function(){throw new Error('${CRASH_MESSAGE}; see https://cart.example/checkout?cartToken=${SYNTHETIC_QUERY_VALUE}');});</script>`;

const substrate = useTier1Substrate("page-exception.tier1", { dist: true });
const reason = substrate.staticReason;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A model is configured because Stagehand's construction wants one; it is never called. */
function bundleFiles(): SessionFile[] {
  const bundleDir = freshDir("shuru-page-exception-bundle-");
  const fixture = new URL("fixtures/browser-death/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    allowAllHosts: true,
    drivers: [
      { surface: "web", module: "site", sourceUrl: new URL("drivers/web/site.ts", fixture) },
    ],
    executors: [
      {
        id: "web",
        exportName: "createWebExecutor",
        runtimeModule: "@sageox/attest",
        config: { model: MODEL, timeoutMs: 20_000 },
        evidence: {},
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

const OPEN = { surface: "web", module: "site", verb: "open" } as const;

/** The second navigation is timing insurance: the exception arrives on the CDP
 *  session asynchronously and the console ring holds it, so the second step's
 *  evidence pass finds it even if the first raced the event. */
function plans(): ExpandedRunPlan[] {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "page-exception-i0-s0",
    scenario: "an uncaught page exception under green steps reaches pulled console evidence",
    spec: { specVersion: 2, source: { kind: "action", id: "page-exception" } },
    steps: [
      {
        call: { ...OPEN },
        body: { url: CRASH_PAGE_URL },
        assert: [{ expr: ".data.settled == true", check: "the crash page navigated and settled" }],
      },
      {
        call: { ...OPEN },
        body: { url: "about:blank" },
        assert: [{ expr: ".data.settled == true", check: "the follow-up navigation settled" }],
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/diagnostics/page-exception.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/page-exception.md",
      scenarioInstanceId: "page-exception-i0",
      stepText: "the page throws after load while every step passes",
      plan,
    },
  ];
}

describe.runIf(reason !== null)("page exception capture (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "a real uncaught page exception under green steps (tier 1)",
  () => {
    it(
      "greenStepsStillPullConsoleEvidenceHoldingTheRealExceptionRedacted",
      async () => {
        const runsRoot = freshDir("shuru-page-exception-runs-");

        // Synthetic placeholder, never a credential.
        process.env[FAKE_KEY_ENV] = "synthetic-tier1-fake-model-key-0000";
        const orchestrator = new Orchestrator({
          provider: shuruProvider({
            secrets: { ANTHROPIC_API_KEY: { env: FAKE_KEY_ENV, hosts: ["api.anthropic.com"] } },
          }),
        });
        try {
          const result = await runPlans(plans(), {
            orchestrator,
            baseUrl: "http://synthetic-sut.invalid/",
            allowAllHosts: true,
            secretNames: ["ANTHROPIC_API_KEY"],
            browser: { mode: "real" },
            files: bundleFiles(),
            runsRoot,
          });

          // An uncaught page exception fails no verb, so the run stays green.
          expect(result.report.finalizeStatus).toBe("passed");
          expect(result.report.browser).toEqual({ mode: "real" });
          const scenario = result.report.scenarios.find(
            (s) => s.scenarioInstanceId === "page-exception-i0",
          );
          const steps = scenario ? flattenScenarioOperations(scenario.report) : [];
          expect(steps.map((s) => s.status)).toEqual(["passed", "passed"]);

          const consoleRefs = steps.flatMap((s) => s.evidence.filter((e) => e.kind === "console"));
          expect(consoleRefs.length).toBeGreaterThan(0);
          for (const ref of consoleRefs) expect(ref.label).toMatch(/^exception console: \S/);

          const lastRef = consoleRefs[consoleRefs.length - 1];
          const consoleText = readFileSync(
            join(
              runsRoot,
              result.report.runId,
              "scenarios",
              "page-exception-i0",
              "solo",
              lastRef?.path ?? "",
            ),
            "utf8",
          );
          expect(consoleText).toContain(CRASH_MESSAGE);
          // A stack frame shows the line came through the CDP exception payload, not a
          // console.error.
          expect(consoleText).toMatch(/\n\s+at /);
          expect(consoleText).toContain("?<redacted>");
          expect(consoleText).not.toContain(SYNTHETIC_QUERY_VALUE);
        } finally {
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
