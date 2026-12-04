import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RunEvent } from "../../src/contracts/events.js";
import { parseRunPlanV1 } from "../../src/contracts/index.js";
import type { RunPlanStep } from "../../src/contracts/index.js";
import {
  type DashboardServer,
  createRunEventChannel,
  startDashboardServer,
} from "../../src/dashboard/index.js";
import type { ExpandedRunPlan } from "../../src/index.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import type { OrchestratorSnapshot } from "../../src/runtime/index.js";
import { importSpecifiers } from "../helpers/source-scan.js";
import { manualScheduler } from "../runtime/harness.js";
import { FakeProvider, completedEnvelope } from "../runtime/orchestrator/fake-provider.js";
import { openSse } from "./sse-client.js";

// A run behaves identically whether or not anyone is serving it, watching it,
// or tearing the server down underneath it.

const FEATURE = "features/checkout/cart.feature";
const SCENARIO = "Guest keeps a cart across steps";
const INSTANCE = "features-checkout-cart-guest-keeps-a-cart-i0";
const FIXED_NOW_MS = Date.UTC(2026, 0, 1);
const BASE_URL = "https://sut.example";

let runsRootBase: string;

beforeEach(() => {
  runsRootBase = mkdtempSync(join(tmpdir(), "attest-dash-"));
});

afterEach(() => {
  rmSync(runsRootBase, { recursive: true, force: true });
});

function xplan(planId: string, steps: RunPlanStep[]): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId,
    scenario: SCENARIO,
    spec: { specVersion: 2, source: { kind: "action", id: "src" } },
    steps,
  });
  return {
    persona: "guest",
    feature: FEATURE,
    phase: "when",
    rule: null,
    l2File: "business-actions/src.md",
    scenarioInstanceId: INSTANCE,
    stepText: SCENARIO,
    plan,
  };
}

// An export flowing into a later step's body plus an assertion, so the compared
// evidence covers envelopes and verdicts rather than an empty report skeleton.
function plans(): ExpandedRunPlan[] {
  return [
    xplan(`${INSTANCE}-s0`, [
      {
        call: { surface: "web", module: "cart", verb: "add" },
        body: { sku: "sku-1" },
        exports: { CART_COUNT: ".data.itemCount" },
      },
    ]),
    xplan(`${INSTANCE}-s1`, [
      {
        call: { surface: "web", module: "cart", verb: "view" },
        body: { expectCount: "$CART_COUNT" },
        assert: [{ expr: '.data.observedCount == "1"', check: "cart still holds the added item" }],
      },
    ]),
  ];
}

interface RunEvidence {
  report: string;
  journal: string;
  exitCode: number;
}

async function runOnce(label: string, onEvent?: (event: RunEvent) => void): Promise<RunEvidence> {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  provider.onProvision = (client) => {
    client.invokeImpl = async (address, body) => {
      if (address.verb === "add") return completedEnvelope({ ok: true, itemCount: 1 });
      if (address.verb === "view") {
        return completedEnvelope({ ok: true, observedCount: body?.expectCount ?? null });
      }
      return completedEnvelope({});
    };
  };
  const orch = new Orchestrator({ provider, pool });
  const runsRoot = join(runsRootBase, label);
  try {
    const { report, exitCode } = await runPlans(plans(), {
      orchestrator: orch,
      baseUrl: BASE_URL,
      runsRoot,
      clock: { now: () => FIXED_NOW_MS },
      ...(onEvent !== undefined ? { onEvent } : {}),
    });
    const runId = report.runId;
    // The orchestrator mints run and session ids with fresh entropy. Everything
    // else is pinned by the fixed clock and the fake provider's fixed timing.
    const pin = (text: string): string =>
      text
        .split(runId)
        .join("<runId>")
        .replace(/sid_[0-9a-z]+-[0-9a-f]+/g, "<sessionId>");
    return {
      report: pin(JSON.stringify(report)),
      journal: pin(readFileSync(join(runsRoot, runId, "events.jsonl"), "utf8")),
      exitCode,
    };
  } finally {
    orch.dispose();
  }
}

function snapshot(): OrchestratorSnapshot {
  return {
    pool: {
      cap: 8,
      active: 0,
      queued: 0,
      queuedSlots: 0,
      gangsQueued: 0,
      oldestWaitMs: 0,
      queueWaitWarnMs: 600_000,
      queueWaitExceeded: false,
      longestHeldMs: 0,
      longestHeldSessionId: null,
      slotHeldWarnMs: 1_200_000,
      slotHeldExceeded: false,
    },
    runs: [],
    sessions: [],
  };
}

describe("a served run is indistinguishable from an unserved one", () => {
  it("killingTheServerMidRunLeavesTheRunAndItsReportIdentical", async () => {
    const control = await runOnce("control");

    const { channel, publish } = createRunEventChannel();
    const server: DashboardServer = await startDashboardServer({ channel, snapshot });
    // A real attached client, so the kill happens with a live SSE stream open:
    // a write into a destroyed socket is the shape that breaks.
    const stream = await openSse(`${server.url}/v1/events?since=0`);
    await stream.waitForFrames(0);

    // Teardown of both handles is unconditional: an assertion that throws before
    // the observer closes the server would leave it listening, and Vitest would
    // hang on the open handle instead of reporting the failure.
    try {
      let killed: Promise<void> | undefined;
      const observed = await runOnce("observed", (event) => {
        publish(event);
        if (event.kind === "step-started" && killed === undefined) killed = server.close();
      });
      expect(killed, "the run never reached a step, so nothing was killed").toBeDefined();
      await killed;
      // The client was live and receiving this run's events before the kill;
      // otherwise this proves only that an idle server is harmless.
      expect(stream.frames.length).toBeGreaterThan(0);
      expect(stream.frames[0]?.data.kind).toBe("run-started");
      expect(stream.frames.map((f) => f.id)).toEqual(
        stream.frames.map((_, index) => String(index + 1)),
      );
      await stream.ended;

      expect(observed.report).toEqual(control.report);
      expect(observed.journal).toEqual(control.journal);
      expect(observed.exitCode).toBe(control.exitCode);
      expect(observed.exitCode).toBe(0);
      expect(observed.journal).toContain("run-finished");
    } finally {
      stream.abort();
      // The observer already closed it on the happy path; a second close must not
      // mask the real failure.
      await server.close().catch(() => {});
    }
  });

  it("anObserverThatThrowsOnEveryEventCostsTheRunNothing", async () => {
    const control = await runOnce("control-2");
    let seen = 0;
    const observed = await runOnce("thrown", () => {
      seen += 1;
      throw new Error("the dashboard exploded");
    });
    expect(seen).toBeGreaterThan(4);
    expect(observed.report).toEqual(control.report);
    expect(observed.journal).toEqual(control.journal);
    expect(observed.exitCode).toBe(control.exitCode);
  });
});

describe("the runner's import graph cannot reach the dashboard", () => {
  const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));

  // Type-only imports count. Unreadable files are reported, not skipped: a
  // specifier the walker cannot resolve prunes that file's whole subtree, and the
  // exclusion below would pass over modules it never visited.
  function collectGraph(entryAbs: string): { seen: Set<string>; unresolved: string[] } {
    const seen = new Set<string>();
    const unresolved: string[] = [];
    const stack = [entryAbs];
    while (stack.length > 0) {
      const file = stack.pop();
      if (file === undefined || seen.has(file)) continue;
      seen.add(file);
      let source: string;
      try {
        source = readFileSync(file, "utf8");
      } catch {
        unresolved.push(file);
        continue;
      }
      for (const spec of importSpecifiers(source, { includeTypeOnly: true })) {
        if (!spec.startsWith(".")) continue;
        stack.push(resolve(dirname(file), spec).replace(/\.js$/, ".ts"));
      }
    }
    return { seen, unresolved };
  }

  it("runnerGraphNeverReachesSrcDashboard", () => {
    const { seen: graph, unresolved } = collectGraph(resolve(srcDir, "runtime/runner/runner.ts"));
    expect(unresolved, "the walker could not read these modules").toEqual([]);
    expect(graph.size).toBeGreaterThan(0); // walker sanity
    for (const file of graph) {
      expect(file, "the run must not import the view it is watched through").not.toMatch(
        /\/dashboard\//,
      );
    }
    expect([...graph].some((f) => f.endsWith("events/emitter.ts"))).toBe(true);
  });
});
