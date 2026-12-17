import { describe, expect, it } from "vitest";
import { foldRerunDeviceTargets } from "../../src/cli/commands.js";
import { type RerunTarget, checkRerunTargets } from "../../src/cli/rerun.js";
import { scenarioInstances } from "../../src/cli/selection.js";
import type { DevicePlan } from "../../src/compiler/devices.js";
import { type CorpusArtifact, expandArtifact } from "../../src/compiler/index.js";
import type { PlanArtifact } from "../../src/compiler/schema.js";

const NAME = "Delete the list";

const webStep = {
  phase: "when" as const,
  stepText: "Casey deletes the list",
  persona: "casey",
  source: {
    l2File: "business-actions/act.md",
    variant: "primary",
    alias: "Casey deletes the list",
  },
  spec: {
    version: 2 as const,
    source: { kind: "action" as const, id: "act" },
    operations: [{ call: { surface: "web", module: "list", verb: "open" } }],
  },
};

const artifact: PlanArtifact = {
  schemaVersion: 1,
  planContract: "x",
  compilerVersion: 1,
  feature: "features/lists.feature",
  featureName: "Lists",
  fingerprint: { inputs: [{ path: "features/lists.feature", oid: "a".repeat(40) }] },
  excluded: [],
  scenarios: [
    { name: NAME, index: 0, rule: null, tags: [], inputs: [], rows: null, steps: [webStep] },
  ],
};
const corpus: CorpusArtifact[] = [{ path: "features/lists.plan.json", artifact }];
const devices: DevicePlan = { runOn: ["desktop", "phone"], limits: new Map(), pinned: {} };

// What a `browser.runOn` run writes to its report: one device-suffixed id per device.
const ran = expandArtifact(artifact, { devices });
const asRecorded = (device: string, outcome: "failed" | "passed" = "failed"): RerunTarget => {
  const plan = ran.find((p) => p.device === device);
  if (plan === undefined) throw new Error(`no ${device} plan`);
  return {
    scenarioInstanceId: plan.scenarioInstanceId,
    feature: artifact.feature,
    name: NAME,
    outcome: outcome as RerunTarget["outcome"],
    steps: [webStep.stepText],
  };
};

describe("rerun after a browser.runOn run", () => {
  it("theRecordedIdsCarryADeviceSuffixTheCorpusDoesNot", () => {
    const [instance] = scenarioInstances(corpus);
    expect(ran).toHaveLength(2);
    expect(asRecorded("phone").scenarioInstanceId).toBe(`${instance?.scenarioInstanceId}-d-phone`);
  });

  it("aPhoneOnlyFailureIsFoundInTheCorpusNotReportedGone", () => {
    const targets = foldRerunDeviceTargets(corpus, [asRecorded("phone")]);
    const { gone, changed } = checkRerunTargets(corpus, targets);
    expect(gone).toEqual([]);
    expect(changed).toEqual([]);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.scenarioInstanceId).toBe(scenarioInstances(corpus)[0]?.scenarioInstanceId);
  });

  it("aScenarioThatFailedOnBothDevicesIsOneTarget", () => {
    const targets = foldRerunDeviceTargets(corpus, [asRecorded("desktop"), asRecorded("phone")]);
    expect(targets).toHaveLength(1);
  });

  it("anIdTheCorpusHoldsAsRecordedIsNeverRewritten", () => {
    const [instance] = scenarioInstances(corpus);
    const plain: RerunTarget = {
      ...asRecorded("phone"),
      scenarioInstanceId: instance?.scenarioInstanceId ?? "",
    };
    expect(foldRerunDeviceTargets(corpus, [plain])).toEqual([plain]);
  });

  it("aTargetWithNoCorpusInstanceStaysGone", () => {
    const stale = { ...asRecorded("phone"), scenarioInstanceId: "sc-deleted-d-phone" };
    const targets = foldRerunDeviceTargets(corpus, [stale]);
    expect(checkRerunTargets(corpus, targets).gone).toHaveLength(1);
  });
});
