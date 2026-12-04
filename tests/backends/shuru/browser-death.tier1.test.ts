import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

// No LLM verb runs: `open` is pure navigation, and the ANTHROPIC_API_KEY binding
// carries a synthetic value. The SUT is a throwaway host app at the host's LAN
// IP under `allowAllHosts`. Skips when shuru, attest-base, dist/ or a LAN IP is
// absent.

const VM_CASE_TIMEOUT_MS = 480_000;
const MODEL = "anthropic/claude-sonnet-5";
const FAKE_KEY_ENV = "ATTEST_TIER1_FAKE_LLM_KEY";
const SYNTHETIC_PAGE = "<html><body><h1>attest-browser-death-sut</h1></body></html>";

function hostLanIp(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

const substrate = useTier1Substrate("browser-death.tier1", { dist: true });
const lanIp = hostLanIp();
const reason =
  substrate.staticReason ??
  (lanIp === undefined
    ? "this machine has no non-loopback IPv4 interface, so there is no LAN address a guest could reach the host at"
    : null);

const tempDirs: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function throwawayHostApp(): Promise<number> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(SYNTHETIC_PAGE);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  return (server.address() as AddressInfo).port;
}

function deathBundleFiles(): SessionFile[] {
  const bundleDir = freshDir("shuru-death-bundle-");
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
      {
        id: "cli",
        exportName: "createCliExecutor",
        runtimeModule: "@sageox/attest",
        config: {},
        evidence: {},
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

const OPEN = { surface: "web", module: "site", verb: "open" } as const;

function plans(url: string): ExpandedRunPlan[] {
  const first = parseRunPlanV1({
    version: 1,
    planId: "death-first-i0-s0",
    scenario: "the first scenario completes and its evidence is pulled",
    spec: { specVersion: 2, source: { kind: "action", id: "death-first" } },
    steps: [
      {
        call: { ...OPEN },
        body: { url },
        assert: [{ expr: ".data.settled == true", check: "the browser navigated" }],
      },
    ],
  });
  const dies = parseRunPlanV1({
    version: 1,
    planId: "death-dies-i0-s0",
    scenario: "the browser dies during the third web verb",
    spec: { specVersion: 2, source: { kind: "action", id: "death-dies" } },
    steps: [
      {
        call: { ...OPEN },
        body: { url },
        assert: [{ expr: ".data.settled == true", check: "first verb navigated" }],
      },
      {
        call: { ...OPEN },
        body: { url },
        assert: [{ expr: ".data.settled == true", check: "second verb navigated" }],
      },
      {
        call: { surface: "web", module: "site", verb: "killBrowser" },
        // The assertion grammar has no `>=`; the host-side zod parse below asserts
        // killed >= 1, so a kill of nothing cannot pass.
        assert: [{ expr: ".data.exitCode == 0", check: "the in-guest kill ran" }],
      },
      {
        call: { ...OPEN },
        body: { url },
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/death/first.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/death-first.md",
      scenarioInstanceId: "death-first-i0",
      stepText: "the first scenario completes",
      plan: first,
    },
    {
      persona: "solo",
      feature: "features/death/dies.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/death-dies.md",
      scenarioInstanceId: "death-dies-i0",
      stepText: "the browser dies mid-scenario",
      plan: dies,
    },
  ];
}

const killedSchema = z.object({ exitCode: z.number(), killed: z.number() }).strict();

// Mirrors the `NetworkRecord` union in src/backends/shuru/guest/network-capture.ts.
// Strict, because the dashboard's Network panel machine-reads this file.
const redirectHopSchema = z
  .object({
    method: z.string().optional(),
    postDataLength: z.number().optional(),
    url: z.string(),
    status: z.number().optional(),
    statusText: z.string().optional(),
    location: z.string().optional(),
  })
  .strict();
const networkSpanSchema = z
  .object({
    ts: z.string(),
    requestId: z.string(),
    target: z.string().optional(),
    method: z.string().optional(),
    url: z.string(),
    resourceType: z.string().optional(),
    postDataLength: z.number().optional(),
    status: z.number().optional(),
    statusText: z.string().optional(),
    fromCache: z.boolean().optional(),
    durationMs: z.number().optional(),
    redirectLocation: z.string().optional(),
    redirects: z.array(redirectHopSchema).optional(),
    failed: z.boolean().optional(),
    errorText: z.string().optional(),
    outcome: z.enum(["pending", "complete", "failed"]),
  })
  .strict();
const networkTruncationSchema = z
  .object({
    kind: z.literal("truncated"),
    dropped: z.number(),
    cap: z.number(),
    note: z.string(),
  })
  .strict();
const networkUnavailableSchema = z
  .object({ kind: z.literal("unavailable"), note: z.string() })
  .strict();
const networkCoverageSchema = z
  .object({
    kind: z.literal("coverage"),
    mainEnable: z.enum(["confirmed", "refused", "unknown"]),
    mainSpansPresent: z.boolean(),
    childTargetsSeen: z.number(),
    childTargetsSubscribed: z.number(),
    childTargetsWithSpans: z.number(),
    note: z.string(),
  })
  .strict();
const networkRecordSchema = z.union([
  networkTruncationSchema,
  networkUnavailableSchema,
  networkCoverageSchema,
  networkSpanSchema,
]);
type NetworkSpanLine = z.infer<typeof networkSpanSchema>;
type NetworkCoverageLine = z.infer<typeof networkCoverageSchema>;
type NetworkLine = z.infer<typeof networkRecordSchema>;
const isSpanLine = (r: NetworkLine): r is NetworkSpanLine => !("kind" in r);
const isCoverageLine = (r: NetworkLine): r is NetworkCoverageLine =>
  "kind" in r && r.kind === "coverage";

describe.runIf(reason !== null)("browser death (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("a real Chromium killed mid-scenario (tier 1)", () => {
  it(
    "thirdVerbDiesWithADiagnosticWhileThePriorScenariosPulledEvidenceSurvives",
    async () => {
      const port = await throwawayHostApp();
      const url = `http://${lanIp as string}:${port}/`;
      const runsRoot = freshDir("shuru-death-runs-");

      process.env[FAKE_KEY_ENV] = "synthetic-tier1-fake-model-key-0000";
      const orchestrator = new Orchestrator({
        provider: shuruProvider({
          secrets: { ANTHROPIC_API_KEY: { env: FAKE_KEY_ENV, hosts: ["api.anthropic.com"] } },
          // The dying goto hangs on the dead CDP connection until the daemon's
          // invocation timeout reaps it; Stagehand's own per-call timeout cannot fire.
          // 30s instead of the 120s default keeps the test short.
          perInvocationTimeoutMs: 30_000,
        }),
      });
      try {
        const result = await runPlans(plans(url), {
          orchestrator,
          baseUrl: url,
          allowAllHosts: true,
          secretNames: ["ANTHROPIC_API_KEY"],
          browser: { mode: "real" },
          files: deathBundleFiles(),
          runsRoot,
        });

        const first = result.report.scenarios.find(
          (s) => s.scenarioInstanceId === "death-first-i0",
        );
        expect(first?.report.outcome).toBe("passed");
        const firstOps = first ? flattenScenarioOperations(first.report) : [];
        const screenshotRef = firstOps[0]?.evidence.find((e) => e.kind === "screenshot");
        expect(screenshotRef).toBeDefined();
        const pulledPath = join(
          runsRoot,
          result.report.runId,
          "scenarios",
          "death-first-i0",
          "solo",
          screenshotRef?.path ?? "",
        );
        const readPulledPng = (): Buffer => readFileSync(pulledPath);
        expect(readPulledPng().subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        // The only check that `mainFrameSessionOf` hands back a live CDP session that
        // delivers `Network.*`: every unit cell defines those surfaces itself. A break
        // shows only as the in-band `unavailable` marker.
        const sessionRoot = join(
          runsRoot,
          result.report.runId,
          "scenarios",
          "death-first-i0",
          "solo",
        );
        const networkLogPath = join(sessionRoot, "web", "network.jsonl");
        expect(existsSync(networkLogPath)).toBe(true);
        const networkRecords = readFileSync(networkLogPath, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => networkRecordSchema.parse(JSON.parse(l)));
        expect(networkRecords.some((r) => "kind" in r && r.kind === "unavailable")).toBe(false);
        // Child counts are invariants, not fixed numbers: how many targets a real page
        // attaches is the page's business. The marker is selected by `kind`, not
        // position: marker order in network.jsonl is not contractual.
        const coverage = networkRecords.find(isCoverageLine);
        expect(coverage, "no `coverage` marker in network.jsonl").toBeDefined();
        expect(coverage?.mainEnable).toBe("confirmed");
        expect(coverage?.mainSpansPresent).toBe(true);
        expect(coverage?.childTargetsSubscribed ?? -1).toBeLessThanOrEqual(
          coverage?.childTargetsSeen ?? Number.NEGATIVE_INFINITY,
        );
        expect(coverage?.childTargetsWithSpans ?? -1).toBeLessThanOrEqual(
          coverage?.childTargetsSeen ?? Number.NEGATIVE_INFINITY,
        );
        const spans = networkRecords.filter(isSpanLine);
        expect(spans.length).toBeGreaterThan(0);
        expect(spans.every((s) => s.url !== "")).toBe(true);
        const untagged = spans.filter((r) => r.target === undefined);
        expect(untagged.length > 0).toBe(coverage?.mainSpansPresent);
        const taggedTargets = new Set(
          spans.map((r) => r.target).filter((t): t is string => typeof t === "string"),
        );
        expect(taggedTargets.size).toBeLessThanOrEqual(coverage?.childTargetsWithSpans ?? -1);
        expect(spans.some((r) => r.url.startsWith(url))).toBe(true);

        const dies = result.report.scenarios.find((s) => s.scenarioInstanceId === "death-dies-i0");
        const diesOps = dies ? flattenScenarioOperations(dies.report) : [];
        expect(diesOps.map((s) => s.status)).toEqual(["passed", "passed", "passed", "failed"]);
        const killed = killedSchema.parse(diesOps[2]?.envelope?.data);
        expect(killed.killed).toBeGreaterThanOrEqual(1);
        const dying = diesOps[3];
        expect(dying?.diagnostics.some((d) => d.code === "attest.runner.step-failed")).toBe(true);
        // A goto over the dead CDP connection either fails or times out inside the web
        // executor (attest.web.*) or hangs until the daemon's invocation timeout
        // (attest.runtime.invocation-timeout).
        const dyingCodes = [
          ...(dying?.envelope?.diagnostics ?? []).map((d) => d.code),
          ...(dying?.diagnostics ?? []).map((d) => d.code),
        ];
        expect(
          dyingCodes.some(
            (c) =>
              c === "attest.web.action-failed" ||
              c === "attest.web.timeout" ||
              c === "attest.runtime.invocation-timeout",
          ),
        ).toBe(true);
        // A mid-scenario death is charged to the scenario, unlike a launch failure.
        // The verb drains when the invocation timeout fires, so teardown completes.
        expect(dies?.report.outcome).toBe("failed");
        expect(dies?.report.sessionStatus).toBe("completed");

        expect(result.exitCode).toBe(1);
        expect(result.report.finalizeStatus).toBe("failed");
        expect(readPulledPng().subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        expect(readPulledPng().byteLength).toBeGreaterThan(1000);
        expect(result.report.browser).toEqual({ mode: "real" });
        expect(result.report.network).toEqual({
          allowHosts: [],
          enforced: true,
          unrestricted: true,
        });
      } finally {
        delete process.env[FAKE_KEY_ENV];
        orchestrator.dispose();
      }
    },
    VM_CASE_TIMEOUT_MS,
  );
});
