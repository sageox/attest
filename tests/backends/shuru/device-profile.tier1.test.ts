import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { JsonObject } from "../../../src/contracts/json.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

/**
 * Device profiles, from inside a real guest: two personas in one scenario, the
 * web executor config naming `desktop` as the default and `phone` for one of
 * them. Each persona's page reads its own media features, user agent and
 * viewport. The guest's headless Chromium has no input device, so a profile
 * that never reached the launch would fail the same plan. The control case
 * pins nobody: both present as the default `desktop`, so the desktop persona
 * passes and the phone assertions fail, proving they bite. No model is called.
 *
 * Skips, never fails, when shuru, attest-base or dist/ is absent.
 */

const VM_CASE_TIMEOUT_MS = 600_000;
const MODEL = "anthropic/claude-sonnet-5";
const FAKE_KEY_ENV = "ATTEST_TIER1_FAKE_LLM_KEY";

// A meta viewport so the width the page sees is the profile's, not mobile's 980.
const PAGE_URL =
  'data:text/html,<meta name="viewport" content="width=device-width, initial-scale=1"><title>device</title><body><p>hello</p></body>';

const substrate = useTier1Substrate("device-profile.tier1", { dist: true });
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

function bundleFiles(browser: JsonObject): SessionFile[] {
  const bundleDir = freshDir("shuru-device-profile-bundle-");
  const fixture = new URL("fixtures/device-profile/", import.meta.url);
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
        config: { model: MODEL, timeoutMs: 20_000, browser },
        evidence: {},
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

const call = (verb: string) => ({ surface: "web", module: "site", verb }) as const;

function planFor(persona: string, expectations: { expr: string; check: string }[]) {
  const plan = parseRunPlanV1({
    version: 1,
    planId: `device-profile-${persona}`,
    scenario: "each persona's browser presents as its configured device",
    spec: { specVersion: 2, source: { kind: "action", id: `device-profile-${persona}` } },
    steps: [
      {
        call: call("open"),
        body: { url: PAGE_URL },
        assert: [{ expr: ".data.settled == true", check: "the page navigated and settled" }],
      },
      { call: call("deviceFacts"), assert: expectations },
    ],
  });
  const expanded: ExpandedRunPlan = {
    persona,
    feature: "features/devices/device-profile.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/device-profile.md",
    scenarioInstanceId: "device-profile-i0",
    stepText: `${persona} reads the device the page sees`,
    plan,
  };
  return expanded;
}

const DESKTOP_EXPECTATIONS = [
  { expr: ".data.data.fineHover == true", check: "desktop has a fine pointer with hover" },
  { expr: ".data.data.coarse == false", check: "desktop is not a coarse pointer" },
  { expr: ".data.data.windowsChrome == true", check: "desktop presents a Windows Chrome agent" },
  { expr: ".data.data.width == 1920", check: "desktop is 1920 wide" },
  { expr: ".data.data.height == 960", check: "desktop is 960 tall" },
  { expr: ".data.data.touch == false", check: "desktop has no touch points" },
];

const PHONE_EXPECTATIONS = [
  { expr: ".data.data.fineHover == false", check: "phone has no fine pointer with hover" },
  { expr: ".data.data.coarse == true", check: "phone has a coarse pointer" },
  { expr: ".data.data.iphoneSafari == true", check: "phone presents an iPhone Safari agent" },
  { expr: ".data.data.width == 390", check: "phone is 390 wide" },
  { expr: ".data.data.height == 844", check: "phone is 844 tall" },
  { expr: ".data.data.touch == true", check: "phone has touch points" },
];

async function runGang(browser: JsonObject) {
  // Synthetic placeholder, never a credential.
  process.env[FAKE_KEY_ENV] = "synthetic-tier1-fake-model-key-0000";
  const orchestrator = new Orchestrator({
    provider: shuruProvider({
      secrets: { ANTHROPIC_API_KEY: { env: FAKE_KEY_ENV, hosts: ["api.anthropic.com"] } },
    }),
  });
  try {
    const result = await runPlans(
      [planFor("sam", DESKTOP_EXPECTATIONS), planFor("riley", PHONE_EXPECTATIONS)],
      {
        orchestrator,
        baseUrl: "http://synthetic-sut.invalid/",
        allowAllHosts: true,
        secretNames: ["ANTHROPIC_API_KEY"],
        browser: { mode: "real" },
        files: bundleFiles(browser),
        runsRoot: freshDir("shuru-device-profile-runs-"),
      },
    );
    const scenario = result.report.scenarios.find(
      (s) => s.scenarioInstanceId === "device-profile-i0",
    );
    const steps = scenario ? flattenScenarioOperations(scenario.report) : [];
    const errors = (scenario?.report.diagnostics ?? [])
      .filter((d) => d.severity === "error")
      .map((d) => `${d.code}: ${d.message}`);
    return { result, steps, errors };
  } finally {
    orchestrator.dispose();
  }
}

describe.runIf(reason !== null)("device profiles (tier 1) are not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("device profiles inside a real guest (tier 1)", () => {
  it(
    "desktopAndPhonePersonasEachSeeTheirOwnMediaFeaturesUserAgentAndViewport",
    async () => {
      const { result, steps, errors } = await runGang({
        device: "desktop",
        devices: { riley: "phone" },
      });
      // A refused or crashed session also skips every step; name it first.
      expect(errors).toEqual([]);
      expect(result.report.browser).toEqual({ mode: "real" });
      expect(steps.map((s) => s.status)).toEqual(["passed", "passed", "passed", "passed"]);
      expect(result.report.finalizeStatus).toBe("passed");
    },
    VM_CASE_TIMEOUT_MS,
  );

  it(
    "withNoProfileEveryPersonaPresentsAsDesktopSoOnlyThePhoneAssertionsFail",
    async () => {
      const { result, steps } = await runGang({});
      expect(result.report.finalizeStatus).toBe("failed");
      // Both pages open; sam's desktop read passes and riley's phone read fails.
      expect(steps.filter((s) => s.status === "passed")).toHaveLength(3);
      expect(steps.filter((s) => s.status === "failed")).toHaveLength(1);
    },
    VM_CASE_TIMEOUT_MS,
  );
});
