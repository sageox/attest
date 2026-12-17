import { describe, expect, it } from "vitest";
import { parseRunEvent } from "../../src/contracts/events.js";
import type { RunEventBody } from "../../src/contracts/events.js";
import type { ControlInventory } from "../../src/contracts/inventory.js";
import type { Operation } from "../../src/contracts/report.js";
import {
  FoldError,
  RunEventEmitter,
  buildRunReport,
  foldRunEvents,
} from "../../src/events/index.js";

const SID = "features-lists-delete-i0-d-phone";
const INVENTORY: ControlInventory = {
  device: "phone",
  persona: "sam",
  offered: [{ page: "/lists/:id", container: "main", role: "button", name: "Delete" }],
  used: [],
  sent: [],
};
const OPERATION: Operation = {
  call: { surface: "web", module: "lists", verb: "delete" },
  status: "passed",
  durationMs: 1,
  diagnostics: [],
  evidence: [],
  checks: [{ check: "verb completed", expr: null, outcome: "passed", actual: null }],
};

function events(bodies: (RunEventBody | undefined)[]) {
  const emitter = new RunEventEmitter({ clock: { now: () => Date.UTC(2026, 11, 17) } });
  for (const body of bodies) if (body !== undefined) emitter.emit(body);
  return emitter.events;
}

function run(middle: RunEventBody[]): ReturnType<typeof events> {
  return events([
    {
      kind: "run-started",
      runId: "run_inv",
      features: ["features/lists.feature"],
      network: { allowHosts: [], enforced: true, unrestricted: false },
      engine: { name: "@sageox/attest", version: "0.4.0", corpusHash: null, corpusRoot: null },
    },
    {
      kind: "scenario-started",
      scenarioInstanceId: SID,
      feature: "features/lists.feature",
      scenario: "Sam deletes the list",
      rule: null,
      personas: ["sam"],
      device: "phone",
    },
    {
      kind: "step-started",
      scenarioInstanceId: SID,
      stepText: "Sam deletes the list",
      phase: "when",
      persona: "sam",
      source: { l2File: "business-actions/delete.md", kind: "action" },
    },
    { kind: "operation-finished", scenarioInstanceId: SID, operation: OPERATION },
    ...middle,
    { kind: "step-finished", scenarioInstanceId: SID, status: "passed", durationMs: 4 },
    {
      kind: "scenario-finished",
      scenarioInstanceId: SID,
      outcome: "passed",
      sessionStatus: "completed",
      diagnostics: [],
    },
    { kind: "run-finished", finalizeStatus: "passed", durationMs: 9 },
  ]);
}

describe("the step-inventory event", () => {
  it("foldsIntoTheStepsInventoryInTheReport", () => {
    const log = run([{ kind: "step-inventory", scenarioInstanceId: SID, inventory: INVENTORY }]);
    const report = buildRunReport(foldRunEvents(log));
    expect(report.scenarios[0]?.report.steps[0]?.inventory).toEqual(INVENTORY);
  });

  it("leavesAStepWithoutTheEventWithoutTheKey", () => {
    const report = buildRunReport(foldRunEvents(run([])));
    expect("inventory" in (report.scenarios[0]?.report.steps[0] ?? {})).toBe(false);
  });

  it("refusesASecondInventoryForOneStep", () => {
    const body: RunEventBody = {
      kind: "step-inventory",
      scenarioInstanceId: SID,
      inventory: INVENTORY,
    };
    expect(() => foldRunEvents(run([body, body]))).toThrow(FoldError);
  });

  it("refusesAnInventoryWithNoOpenStep", () => {
    expect(() =>
      foldRunEvents(
        events([
          {
            kind: "run-started",
            runId: "run_inv",
            features: [],
            network: { allowHosts: [], enforced: true, unrestricted: false },
          },
          {
            kind: "scenario-started",
            scenarioInstanceId: SID,
            feature: "f.feature",
            scenario: "s",
            rule: null,
            personas: ["sam"],
          },
          { kind: "step-inventory", scenarioInstanceId: SID, inventory: INVENTORY },
        ]),
      ),
    ).toThrow(/no open step/);
  });

  it("parsesStrictlyAndRejectsAFieldValue", () => {
    const [event] = run([
      { kind: "step-inventory", scenarioInstanceId: SID, inventory: INVENTORY },
    ]).filter((e) => e.kind === "step-inventory");
    expect(parseRunEvent(event)).toEqual(event);
    const bad = {
      ...event,
      inventory: {
        ...INVENTORY,
        offered: [{ ...INVENTORY.offered[0], field: { type: "text", required: true, value: "x" } }],
      },
    };
    expect(() => parseRunEvent(bad)).toThrow();
  });

  it("carriesSeatDevicesAndRunDevicesThroughTheFold", () => {
    const log = events([
      {
        kind: "run-started",
        runId: "run_inv",
        features: [],
        network: { allowHosts: [], enforced: true, unrestricted: false },
        engine: { name: "@sageox/attest", version: "0.4.0", corpusHash: null, corpusRoot: null },
      },
      {
        kind: "scenario-started",
        scenarioInstanceId: "s-i0",
        feature: "f.feature",
        scenario: "s",
        rule: null,
        personas: ["sam"],
      },
      {
        kind: "session-ready",
        scenarioInstanceId: "s-i0",
        persona: "sam",
        sessionId: "sid",
        baseRelease: null,
        device: "phone",
        seat: "sam@phone",
      },
      {
        kind: "step-started",
        scenarioInstanceId: "s-i0",
        stepText: "Sam opens it on Sam's phone",
        phase: "when",
        persona: "sam",
        source: { l2File: "a.md", kind: "action" },
        device: "phone",
        seat: "sam@phone",
      },
      { kind: "operation-finished", scenarioInstanceId: "s-i0", operation: OPERATION },
      { kind: "step-finished", scenarioInstanceId: "s-i0", status: "passed", durationMs: 1 },
      {
        kind: "evidence-pulled",
        scenarioInstanceId: "s-i0",
        refs: [{ persona: "sam", seat: "sam@phone", device: "phone", path: "web/1.png" }],
      },
      {
        kind: "scenario-finished",
        scenarioInstanceId: "s-i0",
        outcome: "passed",
        sessionStatus: "completed",
        diagnostics: [],
      },
      {
        kind: "run-finished",
        finalizeStatus: "passed",
        durationMs: 1,
        devices: { comparisons: [] },
      },
    ]);
    const report = buildRunReport(foldRunEvents(log));
    const scenario = report.scenarios[0]?.report;
    expect(scenario?.sessions[0]).toMatchObject({ device: "phone", seat: "sam@phone" });
    expect(scenario?.steps[0]).toMatchObject({ device: "phone", seat: "sam@phone" });
    expect(scenario?.pulledEvidence[0]).toMatchObject({ seat: "sam@phone", device: "phone" });
    expect(report.devices).toEqual({ comparisons: [] });
  });
});
