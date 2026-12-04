// Drives one fixed dry-run through whatever `runPlans` is on the current source
// tree. It also runs at the last commit whose RunReport is v1 to produce
// `tests/fixtures/run-report-v1-golden.json`, so it must stay importable there
// and handles the report as plain JSON.

import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { RunPlanStep } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import { Orchestrator, SessionPool, runPlans } from "../../../src/runtime/index.js";
import { manualScheduler } from "../harness.js";
import { FakeProvider, completedEnvelope } from "../orchestrator/fake-provider.js";

/** The orchestrator mints run ids at random; normalizeCapturedReport pins the field to this. */
export const GOLDEN_RUN_ID = "run_dry-run-golden";

export const GOLDEN_NOW_MS = Date.UTC(2026, 0, 1);

export const GOLDEN_BASE_URL = "https://sut.example";

const FEATURE = "features/checkout/cart.feature";
const SCENARIO = "Guest keeps a cart across steps";
const INSTANCE = "features-checkout-cart-guest-keeps-a-cart-i0";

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

// Exercises an export flowing into a later step's body and an assertion, so the
// golden covers envelopes, exports and assertion verdicts.
function goldenPlans(): ExpandedRunPlan[] {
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

export interface GoldenCapture {
  report: unknown;
  touched: string[];
  provider: FakeProvider;
}

export async function captureGoldenDryRunReport(): Promise<GoldenCapture> {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool });
  // Constructing an Orchestrator starts a recurring watchdog timer that
  // manualScheduler does not control; dispose() cancels it so it does not keep
  // rescheduling in the Vitest worker.
  try {
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body) => {
        // `view` echoes the body's substituted export back, so the assertion
        // passes only when the export crossed steps.
        if (address.verb === "add") return completedEnvelope({ ok: true, itemCount: 1 });
        if (address.verb === "view") {
          return completedEnvelope({ ok: true, observedCount: body?.expectCount ?? null });
        }
        return completedEnvelope({});
      };
    };

    const { report } = await runPlans(goldenPlans(), {
      orchestrator: orch,
      baseUrl: GOLDEN_BASE_URL,
      clock: { now: () => GOLDEN_NOW_MS },
    });

    const raw = JSON.parse(JSON.stringify(report)) as unknown;
    const { normalized, touched } = normalizeCapturedReport(raw);
    return { report: normalized, touched, provider };
  } finally {
    orch.dispose();
  }
}

// `touched` is computed by structural diff, so a normalizer that touches more
// than `runId` is visible to its callers.
export function normalizeCapturedReport(raw: unknown): { normalized: unknown; touched: string[] } {
  const clone = structuredClone(raw) as Record<string, unknown>;
  if (typeof clone.runId === "string") clone.runId = GOLDEN_RUN_ID;
  return { normalized: clone, touched: changedPaths(raw, clone) };
}

// Every `$.dot.path` at which `a` and `b` differ, reported at the highest
// differing path. Array indexes appear as `.0`, `.1`.
export function changedPaths(a: unknown, b: unknown, prefix = "$"): string[] {
  if (Object.is(a, b)) return [];
  const aIsObject = typeof a === "object" && a !== null;
  const bIsObject = typeof b === "object" && b !== null;
  if (!aIsObject || !bIsObject || Array.isArray(a) !== Array.isArray(b)) return [prefix];
  const out: string[] = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const path = `${prefix}.${key}`;
    if (!(key in a) || !(key in b)) {
      out.push(path);
      continue;
    }
    out.push(
      ...changedPaths(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        path,
      ),
    );
  }
  return out.sort();
}
