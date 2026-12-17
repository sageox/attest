// The runner's phase-1 device seams (ADR-009 D5-D7): the step-inventory event
// and the judgeDevices hook, over the real runner and a fake daemon.

import { describe, expect, it } from "vitest";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { RunEvent } from "../../../src/contracts/index.js";
import type { ControlCapture } from "../../../src/contracts/inventory.js";
import { parseRuntimeEnvelope } from "../../../src/contracts/runtime-envelope.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import { Orchestrator, SessionPool, runPlans } from "../../../src/runtime/index.js";
import { manualScheduler } from "../harness.js";
import { FakeProvider } from "../orchestrator/fake-provider.js";

const INSTANCE = "features-lists-delete-i0";
const SAVE = { page: "/lists/:id", container: "main", role: "button", name: "Delete" } as const;

function plan(verb: string): ExpandedRunPlan {
  return {
    persona: "sam",
    feature: "features/lists.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/delete.md",
    scenarioInstanceId: INSTANCE,
    stepText: `Sam does ${verb}`,
    plan: parseRunPlanV1({
      version: 1,
      planId: `${verb}-i0-s0`,
      scenario: "Sam deletes the list",
      spec: { specVersion: 2, source: { kind: "action", id: verb } },
      steps: [{ call: { surface: "web", module: "lists", verb } }],
    }),
  };
}

function envelopeWith(controls: ControlCapture[]) {
  return parseRuntimeEnvelope({
    version: 1,
    status: "completed",
    data: { ok: true },
    diagnostics: [],
    subActions: controls.map((c, i) => ({
      seq: i + 1,
      executor: "web",
      kind: "act",
      label: "x",
      status: "completed",
      durationMs: 1,
      failureMessage: null,
      cacheStatus: null,
      llm: null,
      evidence: [],
      controls: c,
    })),
    timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
  });
}

async function runWith(withControls: boolean, extra: Partial<Parameters<typeof runPlans>[1]> = {}) {
  const provider = new FakeProvider();
  provider.onProvision = (client) => {
    client.invokeImpl = async () =>
      envelopeWith(
        withControls
          ? [
              { device: "phone", offered: [SAVE], used: [], sent: [] },
              { device: "phone", used: [{ ...SAVE, via: "click" }], sent: [] },
            ]
          : [],
      );
  };
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const orch = new Orchestrator({ provider, pool });
  const seen: RunEvent[] = [];
  try {
    const result = await runPlans([plan("delete")], {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      onEvent: (event) => void seen.push(event),
      ...extra,
    });
    return { ...result, seen };
  } finally {
    await orch.dispose();
  }
}

describe("step-inventory emission", () => {
  it("emitsOneMergedEventBetweenTheLastOperationAndStepFinished", async () => {
    const { seen, report } = await runWith(true);
    const kinds = seen.map((e) => e.kind);
    const at = kinds.indexOf("step-inventory");
    expect(kinds.filter((k) => k === "step-inventory")).toHaveLength(1);
    expect(kinds[at - 1]).toBe("operation-finished");
    expect(kinds[at + 1]).toBe("step-finished");
    const inventory = report.scenarios[0]?.report.steps[0]?.inventory;
    expect(inventory).toMatchObject({ device: "phone", persona: "sam" });
    expect(inventory?.offered).toEqual([SAVE]);
    expect(inventory?.used).toEqual([{ ...SAVE, via: "click" }]);
  });

  it("emitsNoEventWhenNoActionCarriedControls", async () => {
    const { seen, report } = await runWith(false);
    expect(seen.some((e) => e.kind === "step-inventory")).toBe(false);
    expect("inventory" in (report.scenarios[0]?.report.steps[0] ?? {})).toBe(false);
  });
});

describe("judgeDevices hook", () => {
  it("receivesFinishedScenariosAndItsDevicesRideTheTerminalEventAndReport", async () => {
    let received = 0;
    const { seen, report } = await runWith(true, {
      judgeDevices: (scenarios) => {
        received = scenarios.length;
        expect(scenarios[0]?.report.outcome).toBe("passed");
        return { devices: { comparisons: [] }, diagnostics: [], fail: false };
      },
    });
    expect(received).toBe(1);
    expect(report.devices).toEqual({ comparisons: [] });
    expect(report.finalizeStatus).toBe("passed");
    const finished = seen.at(-1);
    expect(finished?.kind === "run-finished" && finished.devices).toEqual({ comparisons: [] });
  });

  it("aFailedGateTurnsAPassedRunIntoFailedWithItsDiagnostic", async () => {
    const { report, exitCode } = await runWith(true, {
      judgeDevices: () => ({
        devices: { comparisons: [] },
        diagnostics: [
          { severity: "error", code: "attest.device.uncovered-control", message: "gap" },
        ],
        fail: true,
      }),
    });
    expect(report.finalizeStatus).toBe("failed");
    expect(exitCode).toBe(1);
    expect(report.diagnostics.map((d) => d.code)).toEqual(["attest.device.uncovered-control"]);
  });

  it("leavesTheReportUntouchedWithoutTheHook", async () => {
    const { report } = await runWith(true);
    expect("devices" in report).toBe(false);
    expect(report.diagnostics).toEqual([]);
  });
});
