import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

// A read-only mount shadows `/usr/lib/chromium`, so the `/usr/bin/chromium`
// wrapper that chrome-launcher spawns cannot exec the browser. If the image's
// Chromium layout moves off that path the run passes and this test fails, which
// is the signal to update it. Skips when shuru, attest-base or dist/ is absent.

const VM_CASE_TIMEOUT_MS = 300_000;
const MODEL = "anthropic/claude-sonnet-5";
const FAKE_KEY_ENV = "ATTEST_TIER1_FAKE_LLM_KEY";

const substrate = useTier1Substrate("browser-launch-failure.tier1", { dist: true });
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

function bundleFiles(): SessionFile[] {
  const bundleDir = freshDir("shuru-launchfail-bundle-");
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
        // Bounds one web-executor invocation, so a launch that unexpectedly succeeds
        // still fails fast.
        config: { model: MODEL, timeoutMs: 20_000 },
        evidence: {},
      },
      {
        id: "cli",
        exportName: "createCliExecutor",
        runtimeModule: "@sageox/attest",
        config: {},
        evidence: {},
      },
    ],
  });
  const files = resolveBundleSessionFiles(bundleDir);
  const broken: SessionFile = {
    location: "/usr/lib/chromium/chromium",
    content: { kind: "text", text: "not a browser\n" },
  };
  return [...files, broken];
}

function plans(): ExpandedRunPlan[] {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "launchfail-i0-s0",
    scenario: "a web scenario against a browserless image",
    spec: { specVersion: 2, source: { kind: "action", id: "launchfail" } },
    steps: [
      {
        call: { surface: "web", module: "site", verb: "open" },
        body: { url: "http://sut.invalid:3000/" },
      },
      {
        call: { surface: "web", module: "site", verb: "open" },
        body: { url: "http://sut.invalid:3000/2" },
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/launchfail/web.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/launchfail.md",
      scenarioInstanceId: "launchfail-i0",
      stepText: "the browser opens the page",
      plan,
    },
  ];
}

describe.runIf(reason !== null)("browser launch failure (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "an image whose Chromium cannot start fails provisioning, charging no scenario (tier 1)",
  () => {
    it(
      "realModeAgainstABrokenChromiumIsAProvisioningFailureWithEveryStepSkipped",
      async () => {
        process.env[FAKE_KEY_ENV] = "synthetic-tier1-fake-model-key-0000";
        const orchestrator = new Orchestrator({
          provider: shuruProvider({
            secrets: { ANTHROPIC_API_KEY: { env: FAKE_KEY_ENV, hosts: ["api.anthropic.com"] } },
            // A broken launch dies in seconds; the ceiling only bounds a wedge.
            bootTimeoutMs: 90_000,
          }),
        });
        try {
          const result = await runPlans(plans(), {
            orchestrator,
            baseUrl: "http://sut.invalid:3000/",
            allowAllHosts: true,
            secretNames: ["ANTHROPIC_API_KEY"],
            browser: { mode: "real" },
            files: bundleFiles(),
          });

          expect(result.exitCode).toBe(1);
          expect(result.report.finalizeStatus).not.toBe("passed");

          // ADR-002 amendment: a browser launch failure is a session provisioning
          // failure, never a failed scenario.
          const scenario = result.report.scenarios[0]?.report;
          expect(scenario?.outcome).toBe("unknown");
          expect(scenario?.steps).toHaveLength(1);
          expect(scenario?.steps.every((s) => s.status === "skipped")).toBe(true);
          expect(scenario?.steps.flatMap((s) => s.operations).map((o) => o.status)).toEqual([
            "skipped",
            "skipped",
          ]);
          expect(scenario?.sessionStatus).toBe("failed");

          const bootstrap = scenario?.diagnostics.find(
            (d) => d.code === "attest.runner.gang-bootstrap-failed",
          );
          expect(bootstrap).toBeDefined();
          expect(bootstrap?.message).toContain("before its daemon answered");
          expect(bootstrap?.message).toContain("attest session daemon failed to start");

          // The browser stamp falls back to the requested mode on a failed run.
          expect(result.report.browser).toEqual({ mode: "real" });
        } finally {
          delete process.env[FAKE_KEY_ENV];
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
