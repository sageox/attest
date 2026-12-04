import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { skipWhenHostLostTheNetwork, useTier1Substrate } from "./tier1.js";

// One session, so every observation comes from the same VM. Needs the public
// echo service and skips when the network, not the code, is what failed. Also
// skips without shuru, attest-base or dist/.

const VM_CASE_TIMEOUT_MS = 480_000;
const MODEL = "anthropic/claude-sonnet-5";
const FAKE_KEY_ENV = "ATTEST_TIER1_FAKE_LLM_KEY";

const BOUND_HOST = "httpbin.org";
const BOUND_URL = "https://httpbin.org/headers";
const BOUND_SECRET_ENV = "ATTEST_TIER1_BOUND_HOST_SECRET";
// Synthetic, never a credential.
const BOUND_SECRET_VALUE = "synthetic-bound-host-credential-5f3a90c1";
const UNBOUND_URL = "https://example.com/";

const substrate = useTier1Substrate("browser-bound-hosts.tier1", { dist: true });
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

// A model is configured but never called: every web step is a pure navigation.
function bundleFiles(): SessionFile[] {
  const bundleDir = freshDir("shuru-bound-hosts-bundle-");
  const siteFixture = new URL("fixtures/browser-death/", import.meta.url);
  const netFixture = new URL("fixtures/net-probe/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    allowAllHosts: true,
    drivers: [
      { surface: "web", module: "site", sourceUrl: new URL("drivers/web/site.ts", siteFixture) },
      { surface: "web", module: "net", sourceUrl: new URL("drivers/web/net.ts", netFixture) },
      {
        surface: "web",
        module: "interstitial",
        sourceUrl: new URL("fixtures/bound-hosts/drivers/web/interstitial.ts", import.meta.url),
      },
    ],
    executors: [
      {
        id: "web",
        exportName: "createWebExecutor",
        runtimeModule: "@sageox/attest",
        config: { model: MODEL, timeoutMs: 30_000 },
        evidence: {},
      },
      {
        id: "cli",
        exportName: "createCliExecutor",
        runtimeModule: "@sageox/attest",
        config: {},
        evidence: {},
      },
      {
        id: "net",
        exportName: "createNetProbeExecutor",
        config: { timeoutMs: 20_000 },
        evidence: {},
        sourceUrl: new URL("executors/net.ts", netFixture),
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

const OPEN = { surface: "web", module: "site", verb: "open" } as const;
const FETCH = { surface: "web", module: "net", verb: "fetchUrl" } as const;
const WARNING = { surface: "web", module: "interstitial", verb: "certificateWarning" } as const;

// The Node-side step asserts only that an answer of either kind came back, so
// the test can tell an unreachable echo service from a wrong answer. The
// bound-host navigation is last because a failed step ends the scenario.
function plans(): ExpandedRunPlan[] {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "bound-hosts-i0-s0",
    scenario: "a page cannot reach a secret-bound host that Node-side code can",
    spec: { specVersion: 2, source: { kind: "action", id: "bound-hosts" } },
    steps: [
      {
        call: { ...OPEN },
        body: { url: UNBOUND_URL },
        assert: [{ expr: ".data.settled == true", check: "the unbound page loaded" }],
      },
      {
        call: { ...FETCH },
        body: { url: BOUND_URL, headerName: "Authorization", headerFromEnv: "ECHO_TOKEN" },
        assert: [{ expr: ".data.reached != null", check: "the Node-side request reported" }],
      },
      {
        call: { ...WARNING },
        body: { url: BOUND_URL },
        assert: [{ expr: ".data.proceedLink != null", check: "the warning was read" }],
      },
      {
        call: { ...OPEN },
        body: { url: BOUND_URL },
        assert: [{ expr: ".data.settled == true", check: "the bound-host page loaded" }],
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/security/bound-hosts.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/bound-hosts.md",
      scenarioInstanceId: "bound-hosts-i0",
      stepText: "the page and Node-side code each request a secret-bound host",
      plan,
    },
  ];
}

const gotoSchema = z.object({ url: z.string(), settled: z.boolean() }).strict();
const warningSchema = z
  .object({
    overridable: z.boolean().nullable(),
    code: z.string().nullable(),
    proceedLink: z.boolean(),
  })
  .strict();
const fetchSchema = z
  .object({
    reached: z.boolean(),
    status: z.number().nullable(),
    error: z.string().nullable(),
    body: z.string().nullable(),
    echoedHeaderSha256: z.string().nullable(),
  })
  .strict();

describe.runIf(reason !== null)(
  "browser bound-host isolation (tier 1) is not runnable here",
  () => {
    it(`skipped: ${reason}`, () => {
      expect(reason).toBeTruthy();
    });
  },
);

describe.skipIf(reason !== null)("pages cannot reach secret-bound hosts (tier 1)", () => {
  it(
    "aPageFailsOnABoundHostWhileAnUnboundHostLoadsAndNodeStillGetsTheSubstitutedValue",
    async (ctx) => {
      process.env[FAKE_KEY_ENV] = "synthetic-tier1-fake-model-key-0000";
      process.env[BOUND_SECRET_ENV] = BOUND_SECRET_VALUE;
      const orchestrator = new Orchestrator({
        provider: shuruProvider({
          secrets: {
            ANTHROPIC_API_KEY: { env: FAKE_KEY_ENV, hosts: ["api.anthropic.com"] },
            ECHO_TOKEN: { env: BOUND_SECRET_ENV, hosts: [BOUND_HOST] },
          },
        }),
      });
      try {
        const result = await runPlans(plans(), {
          orchestrator,
          // Never contacted: every navigation carries its own absolute URL.
          baseUrl: "http://synthetic-sut.invalid/",
          allowAllHosts: true,
          secretNames: ["ANTHROPIC_API_KEY", "ECHO_TOKEN"],
          browser: { mode: "real" },
          files: bundleFiles(),
          runsRoot: freshDir("shuru-bound-hosts-runs-"),
        });
        expect(result.report.browser).toEqual({ mode: "real" });
        const scenario = result.report.scenarios.find(
          (s) => s.scenarioInstanceId === "bound-hosts-i0",
        );
        const ops = scenario ? flattenScenarioOperations(scenario.report) : [];
        const [unbound, nodeSide, warning, boundPage] = ops;

        if (unbound?.status !== "passed") {
          skipWhenHostLostTheNetwork(ctx, UNBOUND_URL, "the unbound page load");
        }
        expect(unbound?.status).toBe("passed");
        expect(gotoSchema.parse(unbound?.envelope?.data).settled).toBe(true);
        expect(ops).toHaveLength(4);

        // Read from the guest's own digest of the echoed header: the host masks the
        // value out of the body.
        const fetched = fetchSchema.parse(nodeSide?.envelope?.data);
        if (!fetched.reached) {
          skipWhenHostLostTheNetwork(ctx, BOUND_URL, "the Node-side request's unreached echo");
        }
        expect(fetched.reached).toBe(true);
        // A 5xx is the shared echo service degrading, not a defect here.
        if (fetched.status !== null && fetched.status >= 500) {
          console.warn(`the echo service answered ${fetched.status}: shared infra degraded`);
          ctx.skip();
        }
        expect(fetched.status).toBe(200);
        expect(fetched.echoedHeaderSha256).toBe(
          createHash("sha256").update(BOUND_SECRET_VALUE).digest("hex"),
        );

        const shown = warningSchema.parse(warning?.envelope?.data);
        expect(shown.code).toBe("ERR_CERT_AUTHORITY_INVALID");
        expect(shown.overridable).toBe(false);
        expect(shown.proceedLink).toBe(false);

        expect(boundPage?.status).toBe("failed");
        const messages = [
          ...(boundPage?.envelope?.diagnostics ?? []),
          ...(boundPage?.diagnostics ?? []),
        ].map((d) => d.message);
        expect(messages.join("\n")).toMatch(/ERR_CERT_AUTHORITY_INVALID/);
      } finally {
        delete process.env[FAKE_KEY_ENV];
        delete process.env[BOUND_SECRET_ENV];
        orchestrator.dispose();
      }
    },
    VM_CASE_TIMEOUT_MS,
  );
});
