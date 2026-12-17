import { describe, expect, it } from "vitest";
import type { Operation } from "../../src/contracts/index.js";
import type { RunDevices } from "../../src/contracts/inventory.js";
import { renderRunPageHtml } from "../../src/dashboard/run-page.js";
import type { RunPageModel, RunPageScenario } from "../../src/dashboard/run-page.js";
import type { ScenarioViewModel } from "../../src/dashboard/scenario-view.js";
import {
  attachDeviceDifferences,
  deviceChipOf,
  scenarioDeviceView,
  scenarioViewModelFromFold,
} from "../../src/dashboard/view-model.js";
import { judgeDevices } from "../../src/devices/uncovered.js";
import { RunEventEmitter, foldRunEvents } from "../../src/events/index.js";
import { REASON, SAVE, pair } from "../devices/judge-fixtures.js";
import { must } from "../helpers/must.js";

const STEP = "Sam deletes";

function judged(): { devices: RunDevices; ids: string[] } {
  const scenarios = pair(
    [{ text: STEP, offered: [SAVE] }],
    [{ text: STEP, offered: [SAVE, REASON] }],
  );
  const result = judgeDevices({
    scenarios,
    baseline: undefined,
    baselinePath: null,
    notJudged: undefined,
  });
  return {
    devices: must(result.devices, "devices"),
    ids: scenarios.map((s) => s.scenarioInstanceId),
  };
}

function viewModel(stepText: string): ScenarioViewModel {
  return {
    header: {
      sessionId: "sid",
      scenarioName: "The owner deletes the list",
      status: "ended",
      outcome: "passed",
      createdAt: "2026-12-17T10:00:00.000Z",
      durationMs: 1,
      llmTotals: { costUsd: 0, verbCallCount: 0, llmCallCount: 0 },
    },
    gherkinSteps: [
      {
        stepText,
        phase: "when",
        status: "pass",
        verbCalls: [],
        bundles: [],
        persona: "Sam",
        source: { l2File: "x.l2.md", variant: "alias" },
      },
    ],
    orphanVerbCalls: [],
    orphanBundles: [],
    hasGherkin: true,
    allVerbCalls: [],
  };
}

function runModel(devices: RunDevices | undefined, ids: string[]): RunPageModel {
  const scenarios: RunPageScenario[] = ids.map((id, i) => {
    const device = i === 0 ? "desktop" : "phone";
    const slot: RunPageScenario = {
      scenarioInstanceId: id,
      feature: "features/lists.feature",
      rule: null,
      model: viewModel(STEP),
      diagnostics: [],
      pageHref: `scenarios/${id}.html`,
    };
    // a run with no device expansion gives its instances no device at all
    const view =
      devices === undefined
        ? undefined
        : scenarioDeviceView(devices, { scenarioInstanceId: id, device });
    if (view !== undefined) slot.devices = view;
    return slot;
  });
  return {
    runId: "run_devices",
    createdAt: "2026-12-17T10:00:00.000Z",
    features: [],
    diagnostics: [],
    llmTotals: {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      inferenceTimeMs: 0,
      costUsd: 0,
      verbCallCount: 0,
      meteredCallCount: 0,
      llmCallCount: 0,
    },
    scenarios,
    version: "0.0.0-test",
    ...(devices !== undefined ? { devices } : {}),
  };
}

describe("deviceChipOf", () => {
  it("showsASplitAsAmberAtItsOneBasedStepNeverRed", () => {
    const { devices, ids } = judged();
    const view = must(
      scenarioDeviceView(devices, { scenarioInstanceId: ids[1] ?? "", device: "phone" }),
      "view",
    );
    expect(deviceChipOf(view)).toEqual({
      text: "phone · splits at step 1",
      kind: "warn",
      stepNumber: 1,
    });
  });

  it("hasNoViewForAnInstanceWithoutADevice", () => {
    const { devices, ids } = judged();
    expect(scenarioDeviceView(devices, { scenarioInstanceId: ids[0] ?? "" })).toBeUndefined();
  });
});

describe("attachDeviceDifferences", () => {
  it("hangsTheDifferencesOnTheMatchingStepRow", () => {
    const { devices, ids } = judged();
    const view = must(
      scenarioDeviceView(devices, { scenarioInstanceId: ids[1] ?? "", device: "phone" }),
      "view",
    );
    const vm = viewModel(STEP);
    attachDeviceDifferences(vm, view);
    expect(vm.gherkinSteps[0]?.deviceDifferences?.controls[0]?.control.name).toBe("Reason");
  });

  it("leavesARowAloneWhenItsTextDoesNotMatchTheReportsStep", () => {
    const { devices, ids } = judged();
    const view = must(
      scenarioDeviceView(devices, { scenarioInstanceId: ids[1] ?? "", device: "phone" }),
      "view",
    );
    const vm = viewModel("Another step");
    attachDeviceDifferences(vm, view);
    expect(vm.gherkinSteps[0]?.deviceDifferences).toBeUndefined();
  });
});

describe("renderRunPageHtml devices", () => {
  it("drawsTheCardWithTheSplitLinkedToItsStepAndTheGateGap", () => {
    const { devices, ids } = judged();
    const html = renderRunPageHtml(runModel(devices, ids));
    expect(html).toContain('<section class="devices-card">');
    expect(html).toContain(`href="scenarios/${ids[0]}.html#step-1"`);
    expect(html).toContain("GATE FAILED");
    expect(html).toContain("phone · splits at step 1");
  });

  it("rendersARunWithoutDevicesWithNoDeviceMarkup", () => {
    const { ids } = judged();
    const html = renderRunPageHtml(runModel(undefined, ids));
    expect(html).not.toContain('<section class="devices-card">');
    expect(html).not.toContain("incomparable");
    expect(html).not.toContain("GATE");
  });
});

describe("evidence of a journey seat", () => {
  it("resolvesEvidenceUnderTheSeatFolderNotThePersonaFolder", () => {
    const id = "features-lists--journey";
    const emitter = new RunEventEmitter({ clock: { now: () => Date.UTC(2026, 11, 17) } });
    const op: Operation = {
      call: { surface: "web", module: "web", verb: "click" },
      status: "passed",
      durationMs: 1,
      diagnostics: [],
      evidence: [{ kind: "screenshot", path: "web/001-click.png" }],
      checks: [],
    };
    emitter.emit({
      kind: "run-started",
      runId: "run-journey",
      features: ["features/lists.feature"],
      network: { allowHosts: [], enforced: true, unrestricted: false },
      engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
    });
    emitter.emit({
      kind: "scenario-started",
      scenarioInstanceId: id,
      feature: "features/lists.feature",
      scenario: "Sam on two devices",
      rule: null,
      personas: ["sam"],
    });
    emitter.emit({
      kind: "session-ready",
      scenarioInstanceId: id,
      persona: "sam",
      sessionId: "sid_1",
      baseRelease: null,
      device: "phone",
      seat: "sam@phone",
    });
    emitter.emit({
      kind: "step-started",
      scenarioInstanceId: id,
      stepText: "When Sam opens the link",
      phase: "when",
      persona: "sam",
      source: { l2File: "a.l2.md", kind: "action" },
      device: "phone",
      seat: "sam@phone",
    });
    emitter.emit({ kind: "operation-finished", scenarioInstanceId: id, operation: op });
    emitter.emit({
      kind: "step-finished",
      scenarioInstanceId: id,
      status: "passed",
      durationMs: 1,
    });
    emitter.emit({
      kind: "evidence-pulled",
      scenarioInstanceId: id,
      refs: [{ persona: "sam", seat: "sam@phone", device: "phone", path: "web/001-click.png" }],
    });
    const fold = foldRunEvents([...emitter.events]);
    const asked: string[] = [];
    scenarioViewModelFromFold(fold, id, {
      evidence: (folder) => {
        asked.push(folder);
        return undefined;
      },
    });
    expect(asked).toEqual(["sam@phone"]);
  });
});
