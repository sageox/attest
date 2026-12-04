import { mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import { type ExpandedRunPlan, type SessionFile, generateBundle } from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles, runPlans } from "../../../src/runtime/index.js";
import { useTier1Substrate } from "./tier1.js";

// Browserless by design: the fetch is Node-level through the daemon's dispatch
// path, so a networking regression fails here as a networking failure. Skips
// when shuru, attest-base or dist/ is absent, or when the host has no
// non-loopback IPv4.

// undefined when none exists (airplane mode, a CI sandbox with only `lo`).
function hostLanIp(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

const VM_CASE_TIMEOUT_MS = 240_000;
const SYNTHETIC_PAGE = "<html><body>attest-t6-synthetic-host-app</body></html>";

const substrate = useTier1Substrate("host-app.tier1", { dist: true });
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

function netProbeFiles(): SessionFile[] {
  const bundleDir = mkdtempSync(join(tmpdir(), "shuru-hostapp-bundle-"));
  tempDirs.push(bundleDir);
  const fixture = new URL("fixtures/net-probe/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    allowAllHosts: true,
    drivers: [{ surface: "web", module: "net", sourceUrl: new URL("drivers/web/net.ts", fixture) }],
    executors: [
      {
        id: "net",
        exportName: "createNetProbeExecutor",
        config: { timeoutMs: 15_000 },
        evidence: {},
        sourceUrl: new URL("executors/net.ts", fixture),
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

// Listens on 0.0.0.0 so the guest's hairpin route can reach it.
async function throwawayHostApp(): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(SYNTHETIC_PAGE);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  return { port: (server.address() as AddressInfo).port, hits: () => hits };
}

function fetchPlans(url: string): ExpandedRunPlan[] {
  const plan = parseRunPlanV1({
    version: 1,
    planId: "host-app-fetch-i0-s0",
    scenario: "the guest reaches the host-served app at its LAN address",
    spec: { specVersion: 2, source: { kind: "action", id: "host-app-fetch" } },
    steps: [
      {
        call: { surface: "web", module: "net", verb: "fetchUrl" },
        body: { url },
        assert: [
          { expr: ".data.reached == true", check: "the guest reached the host app" },
          { expr: ".data.status == 200", check: "the host app answered 200" },
        ],
      },
    ],
  });
  return [
    {
      persona: "solo",
      feature: "features/networking/host-app.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/host-app.md",
      scenarioInstanceId: "host-app-fetch-i0",
      stepText: "the guest fetches the host-served page",
      plan,
    },
  ];
}

describe.runIf(reason !== null)(
  "guest-to-host-app networking (tier 1) is not runnable here",
  () => {
    it(`skipped: ${reason}`, () => {
      expect(reason).toBeTruthy();
    });
  },
);

describe.skipIf(reason !== null)(
  "guest-to-host-app networking under allowAllHosts (tier 1)",
  () => {
    it(
      "reachesTheHostServedAppAtItsLanIpAndTheReportReadsTheHonestyTriple",
      async () => {
        const app = await throwawayHostApp();
        const ip = lanIp as string;
        const url = `http://${ip}:${app.port}/`;

        const orchestrator = new Orchestrator({ provider: shuruProvider({}) });
        try {
          const result = await runPlans(fetchPlans(url), {
            orchestrator,
            // The host's LAN IP, never localhost.
            baseUrl: url,
            allowAllHosts: true,
            files: netProbeFiles(),
          });

          // Re-asserted on the envelope so a failure names the guest-side outcome.
          const step = result.report.scenarios[0]?.report.steps[0]?.operations[0];
          expect(step?.envelope?.data).toMatchObject({ reached: true, status: 200 });
          expect(result.report.finalizeStatus).toBe("passed");

          // The 200 came from this server, not something else answering on the port.
          expect(app.hits()).toBeGreaterThan(0);

          // `unrestricted` is what tells allow-all from deny-all's identical [].
          expect(result.report.network).toEqual({
            allowHosts: [],
            enforced: true,
            unrestricted: true,
          });

          expect(result.report.browser).toEqual({ mode: "simulated" });

          const diagnostics = result.report.scenarios[0]?.report.diagnostics ?? [];
          const substrateVersion = diagnostics.find(
            (d) => d.code === "attest.backend.shuru.substrate-version",
          );
          expect(substrateVersion?.severity).toBe("info");
          expect(substrateVersion?.message).toMatch(/^session substrate: /);
          expect(substrateVersion?.message).not.toContain("unavailable");
        } finally {
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
