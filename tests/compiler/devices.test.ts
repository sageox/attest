import { describe, expect, it } from "vitest";

import {
  type DevicePlan,
  corpusInstanceId,
  devicePlanFromWebConfig,
  devicePlanProblems,
  devicesForScenario,
} from "../../src/compiler/devices.js";
import { ExpandError, expandArtifact } from "../../src/compiler/expand.js";
import type { PlanArtifact, PlanArtifactScenario } from "../../src/compiler/schema.js";

const step = (persona: string, surface: string, text = `${persona} acts`) => ({
  phase: "when" as const,
  stepText: text,
  persona,
  source: { l2File: "business-actions/act.md", variant: "primary", alias: text },
  spec: {
    version: 2 as const,
    source: { kind: "action" as const, id: "act" },
    operations: [{ call: { surface, module: "list", verb: "open" } }],
  },
});

function scenario(
  name: string,
  steps: ReturnType<typeof step>[],
  tags: string[] = [],
  index = 0,
): PlanArtifactScenario {
  return { name, index, rule: null, tags, inputs: [], rows: null, steps };
}

function artifact(...scenarios: PlanArtifactScenario[]): PlanArtifact {
  return {
    schemaVersion: 1,
    planContract: "x",
    compilerVersion: 1,
    feature: "features/lists.feature",
    featureName: "Lists",
    fingerprint: { inputs: [{ path: "features/lists.feature", oid: "a".repeat(40) }] },
    excluded: [],
    scenarios,
  };
}

const plan = (over: Partial<DevicePlan> = {}): DevicePlan => ({
  runOn: ["desktop", "phone"],
  limits: new Map(),
  pinned: {},
  ...over,
});

const desktopOnly: DevicePlan["limits"] = new Map([
  ["@desktop-only", { runOn: ["desktop"], reason: "Operators work at a desk" }],
]);

describe("devicePlanFromWebConfig", () => {
  it("readsRunOnLimitsAndPinsFromTheManifestConfigAndNormalizesTagNames", () => {
    const read = devicePlanFromWebConfig({
      browser: {
        runOn: ["desktop", "phone"],
        devices: { riley: "phone" },
        limits: { "desktop-only": { runOn: ["desktop"], reason: "Desk work" } },
      },
    });
    expect(read?.runOn).toEqual(["desktop", "phone"]);
    expect(read?.pinned).toEqual({ riley: "phone" });
    expect([...(read?.limits.keys() ?? [])]).toEqual(["@desktop-only"]);
  });

  it("yieldsNoPlanWithoutRunOnOrLimitsSoNothingExpands", () => {
    expect(devicePlanFromWebConfig(undefined)).toBeUndefined();
    expect(devicePlanFromWebConfig({ browser: { device: "phone" } })).toBeUndefined();
    expect(devicePlanFromWebConfig({ browser: { devices: { sam: "phone" } } })).toBeUndefined();
  });
});

describe("devicesForScenario", () => {
  it("runsAWebScenarioOnEveryDeviceInRunOnOrder", () => {
    expect(devicesForScenario(plan(), scenario("a", [step("sam", "web")]))).toEqual([
      "desktop",
      "phone",
    ]);
  });

  it("doesNotExpandAScenarioThatNeverTouchesTheWebExecutor", () => {
    expect(devicesForScenario(plan(), scenario("a", [step("sam", "cli")]))).toBeUndefined();
  });

  it("doesNotExpandWhenEveryWebPersonaIsPinnedButExpandsWhenAnUnpinnedOneDrivesWeb", () => {
    const pinned = plan({ pinned: { riley: "phone" } });
    expect(devicesForScenario(pinned, scenario("a", [step("riley", "web")]))).toBeUndefined();
    expect(
      devicesForScenario(pinned, scenario("a", [step("riley", "web"), step("sam", "web")])),
    ).toEqual(["desktop", "phone"]);
    // an unpinned persona that only runs cli steps does not make it a web instance
    expect(
      devicesForScenario(pinned, scenario("a", [step("riley", "web"), step("sam", "cli")])),
    ).toBeUndefined();
  });

  it("intersectsEveryLimitTheScenarioCarries", () => {
    const limited = plan({
      limits: new Map([
        ...desktopOnly,
        ["@no-desktop", { runOn: ["phone"], reason: "Phone flow" }],
      ]),
    });
    const web = [step("sam", "web")];
    expect(devicesForScenario(limited, scenario("a", web, ["@desktop-only"]))).toEqual(["desktop"]);
    expect(
      devicesForScenario(limited, scenario("a", web, ["@desktop-only", "@no-desktop"])),
    ).toEqual([]);
    expect(devicesForScenario(limited, scenario("a", web, ["@other"]))).toEqual([
      "desktop",
      "phone",
    ]);
  });
});

describe("devicePlanProblems (attest compile --strict)", () => {
  const web = [step("sam", "web")];
  const carrying = (...tags: string[]) => ({
    ...scenario("a", web, tags),
    feature: "features/lists.feature",
  });

  it("acceptsALimitThatSomeScenarioCarriesInsideRunOn", () => {
    expect(devicePlanProblems(plan({ limits: desktopOnly }), [carrying("@desktop-only")])).toEqual(
      [],
    );
  });

  it("failsALimitTagNoScenarioUses", () => {
    const problems = devicePlanProblems(plan({ limits: desktopOnly }), [carrying("@other")]);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toMatch(/@desktop-only matches no scenario/);
  });

  it("failsALimitOutsideTheExecutorsRunOn", () => {
    const problems = devicePlanProblems(plan({ runOn: ["phone"], limits: desktopOnly }), [
      carrying("@desktop-only"),
    ]);
    expect(problems.map((p) => p.message).join("\n")).toMatch(
      /@desktop-only names desktop, outside browser\.runOn \[phone\]/,
    );
  });

  it("failsAnEmptyReasonEvenIfARawManifestSlippedItThrough", () => {
    const blank: DevicePlan["limits"] = new Map([
      ["@desktop-only", { runOn: ["desktop"], reason: " " }],
    ]);
    const problems = devicePlanProblems(plan({ limits: blank }), [carrying("@desktop-only")]);
    expect(problems.map((p) => p.message).join("\n")).toMatch(/empty reason/);
  });

  it("failsAScenarioWhoseLimitsLeaveItNoDevice", () => {
    const both = plan({
      limits: new Map([
        ...desktopOnly,
        ["@phone-only", { runOn: ["phone"], reason: "Phone flow" }],
      ]),
    });
    const problems = devicePlanProblems(both, [carrying("@desktop-only", "@phone-only")]);
    expect(problems.map((p) => p.message).join("\n")).toMatch(/runs on no device/);
  });
});

describe("expansion into one instance per device", () => {
  const web = [step("sam", "web")];

  it("projectsEachDeviceAsItsOwnInstanceWithAStableSuffixedId", () => {
    const plans = expandArtifact(artifact(scenario("Delete the list", web)), {
      devices: plan(),
    });
    expect(plans.map((p) => p.device)).toEqual(["desktop", "phone"]);
    const ids = plans.map((p) => p.scenarioInstanceId);
    expect(ids[0]).toMatch(/-i0-[0-9a-f]{8}-d-desktop$/);
    expect(ids[1]).toMatch(/-i0-[0-9a-f]{8}-d-phone$/);
    // planIds differ too, so nothing keyed on them can merge two devices
    expect(new Set(plans.map((p) => p.plan.planId)).size).toBe(2);
    // deterministic: a second expansion mints the same ids
    expect(
      expandArtifact(artifact(scenario("Delete the list", web)), { devices: plan() }).map(
        (p) => p.scenarioInstanceId,
      ),
    ).toEqual(ids);
  });

  it("leavesIdsAndDeviceUntouchedWithoutADevicePlan", () => {
    const plans = expandArtifact(artifact(scenario("Delete the list", web)));
    expect(plans).toHaveLength(1);
    expect(plans[0]?.device).toBeUndefined();
    expect(plans[0]?.scenarioInstanceId).not.toMatch(/-d-/);
  });

  it("recoversTheCorpusInstanceIdFromTheSuffixedOne", () => {
    const [desktop] = expandArtifact(artifact(scenario("Delete the list", web)), {
      devices: plan(),
    });
    const [bare] = expandArtifact(artifact(scenario("Delete the list", web)));
    expect(corpusInstanceId(desktop?.scenarioInstanceId ?? "", "desktop")).toBe(
      bare?.scenarioInstanceId,
    );
    expect(corpusInstanceId(bare?.scenarioInstanceId ?? "", undefined)).toBe(
      bare?.scenarioInstanceId,
    );
  });

  it("expandsEveryRowOfAnOutlineOnEveryDevice", () => {
    const outline = { ...scenario("Rows", web), rows: [{ n: "1" }, { n: "2" }] };
    const plans = expandArtifact(artifact(outline), { devices: plan() });
    expect(plans.map((p) => p.scenarioInstanceId)).toHaveLength(4);
    expect(new Set(plans.map((p) => p.scenarioInstanceId)).size).toBe(4);
  });

  it("appliesLimitsAndSkipsNonWebAndPinnedScenarios", () => {
    const limited = plan({ limits: desktopOnly, pinned: { riley: "phone" } });
    const plans = expandArtifact(
      artifact(
        scenario("Limited", web, ["@desktop-only"], 0),
        scenario("Plain cli", [step("sam", "cli")], [], 1),
        scenario("Pinned", [step("riley", "web")], [], 2),
      ),
      { devices: limited },
    );
    expect(plans.map((p) => [p.plan.scenario, p.device])).toEqual([
      ["Limited", "desktop"],
      ["Plain cli", undefined],
      ["Pinned", undefined],
    ]);
  });

  it("failsLoudlyWhenLimitsLeaveAScenarioNoDevice", () => {
    const both = plan({
      limits: new Map([
        ...desktopOnly,
        ["@phone-only", { runOn: ["phone"], reason: "Phone flow" }],
      ]),
    });
    expect(() =>
      expandArtifact(artifact(scenario("Nowhere", web, ["@desktop-only", "@phone-only"])), {
        devices: both,
      }),
    ).toThrow(ExpandError);
  });
});
