import { mkdtempSync, rmSync, statSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { ROUTE, SESSION_TOKEN_HEADER } from "../../../src/backends/shuru/protocol.js";
import { DaemonTransport } from "../../../src/backends/shuru/transport.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import { EVIDENCE_PULL_FAILED_CODE, Orchestrator, runPlans } from "../../../src/runtime/index.js";
import { probeBundleFiles, useTier1Substrate } from "./tier1.js";

// A real local HTTP proxy answers the first `GET /artifact` with a 503 and
// forwards the rest to the guest daemon, so the provider's own status mapping
// classifies the fault. `DaemonTransport.prototype.request` is wrapped only to
// send artifact reads through the proxy: `startSession` derives the base URL and
// the forwarded port from one reserved number, so there is no other seam.
// Skips when shuru, attest-base or dist/ is absent.

const VM_CASE_TIMEOUT_MS = 300_000;

const substrate = useTier1Substrate("artifact-pull-fault.tier1", { dist: true });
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

const INSTANCE = "faultpull-solo-i0";
const PERSONA = "sam";

interface FaultProxy {
  port: number;
  upstream: string | undefined;
  readonly requested: string[];
  readonly faults: number;
  readonly faultedId: string | undefined;
  close(): Promise<void>;
}

// 503, not 404: the provider treats 404 as terminal and every other status as retryable.
async function startFaultProxy(): Promise<FaultProxy> {
  const requested: string[] = [];
  let faults = 0;
  let faultedId: string | undefined;

  const server: Server = createServer((req, res) => {
    const origin = proxy.upstream;
    const path = req.url ?? "";
    const id = new URL(path, "http://proxy.invalid").searchParams.get("id") ?? "";
    requested.push(id);

    if (faults === 0) {
      faults += 1;
      faultedId = id;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the artifact store is busy; try again" }));
      return;
    }

    if (typeof origin !== "string") {
      // Not reached through the wrapper; a 502 beats a silent hang if anything else finds this port.
      res.writeHead(502).end();
      return;
    }
    const token = req.headers[SESSION_TOKEN_HEADER];
    fetch(`${origin}${path}`, {
      headers: typeof token === "string" ? { [SESSION_TOKEN_HEADER]: token } : {},
    })
      .then(async (upstream) => {
        const body = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        });
        res.end(body);
      })
      .catch(() => {
        res.writeHead(502).end();
      });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxy: FaultProxy = {
    port: (server.address() as AddressInfo).port,
    upstream: undefined,
    requested,
    get faults() {
      return faults;
    },
    get faultedId() {
      return faultedId;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  return proxy;
}

function markPlan(planId: string, feature: string): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId,
    scenario: "the pull survives a transient fault on the artifact route",
    spec: { specVersion: 2, source: { kind: "action", id: "faultpull" } },
    steps: [1, 2, 3].map(() => ({
      call: { surface: "web", module: "probe", verb: "echoMark" },
      body: { scenario: "$SCENARIO_ID", persona: "$PERSONA" },
      assert: [{ expr: ".data.exitCode == 0", check: "the marker was emitted in-session" }],
    })),
  });
  return {
    persona: PERSONA,
    feature,
    phase: "when",
    rule: null,
    l2File: "business-actions/marker.md",
    scenarioInstanceId: INSTANCE,
    stepText: "emit the markers",
    plan,
  };
}

describe.runIf(reason !== null)(
  "artifact-pull fault injection (tier 1) is not runnable here",
  () => {
    it(`skipped: ${reason}`, () => {
      expect(reason).toBeTruthy();
    });
  },
);

describe.skipIf(reason !== null)(
  "a transient fault on a real microVM's artifact route is retried and the bytes still land (tier 1)",
  () => {
    it(
      "aTransient503OnTheFirstArtifactReadIsRetriedAndEveryRefLandsWithNoPullGapDiagnostic",
      async () => {
        const runsRoot = freshDir("shuru-faultpull-runs-");
        const bundleDir = freshDir("shuru-faultpull-bundle-");
        const files = probeBundleFiles(bundleDir);
        const orchestrator = new Orchestrator({ provider: shuruProvider({}) });
        const proxy = await startFaultProxy();

        const realRequest = DaemonTransport.prototype.request;
        // Built per read: the session token only exists once the session is provisioned.
        const viaProxy = new WeakSet<DaemonTransport>();
        DaemonTransport.prototype.request = function (
          this: DaemonTransport,
          path: string,
          options?: Parameters<DaemonTransport["request"]>[1],
        ) {
          if (!viaProxy.has(this) && path.startsWith(`${ROUTE.artifact}?`)) {
            proxy.upstream = String(Reflect.get(this, "baseUrl"));
            const proxied = new DaemonTransport(
              `http://127.0.0.1:${proxy.port}`,
              String(Reflect.get(this, "requestToken")),
            );
            viaProxy.add(proxied);
            return realRequest.call(proxied, path, options);
          }
          return realRequest.call(this, path, options);
        };

        try {
          const { report } = await runPlans(
            [markPlan("faultpull-solo-i0-s0", "features/faultpull/transient.feature")],
            {
              orchestrator,
              baseUrl: "http://sut.invalid:3000",
              files,
              runsRoot,
            },
          );

          expect(proxy.faults).toBe(1);
          const faultedId = proxy.faultedId;
          expect(faultedId).toBeDefined();
          // The same id asked for twice is the retry.
          expect(proxy.requested.filter((id) => id === faultedId)).toHaveLength(2);
          // One extra attempt in total: every other artifact was read exactly once.
          expect(proxy.requested).toHaveLength(new Set(proxy.requested).size + 1);

          expect(report.finalizeStatus).toBe("passed");
          const scenario = report.scenarios[0];
          expect(scenario).toBeDefined();
          expect(
            scenario?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE),
          ).toEqual([]);
          expect(report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE)).toEqual(
            [],
          );

          const pulled = scenario?.report.pulledEvidence ?? [];
          expect(pulled.length).toBeGreaterThan(0);
          for (const ref of pulled) {
            const path = join(
              runsRoot,
              report.runId,
              "scenarios",
              scenario?.scenarioInstanceId ?? "",
              ref.persona,
              ref.path,
            );
            expect(statSync(path).size).toBeGreaterThan(0);
          }
          // The artifact id is the ref's relative path.
          expect(pulled.map((ref) => ref.path)).toContain(faultedId);
        } finally {
          DaemonTransport.prototype.request = realRequest;
          await proxy.close();
          orchestrator.dispose();
        }
      },
      VM_CASE_TIMEOUT_MS,
    );
  },
);
