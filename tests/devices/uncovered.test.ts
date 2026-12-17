import { describe, expect, it } from "vitest";
import { diagnosticSchema } from "../../src/contracts/diagnostic.js";
import {
  type BaselineFile,
  DEVICE_BASELINE_STALE_CODE,
  DEVICE_UNCOVERED_CONTROL_CODE,
  runDevicesSchema,
} from "../../src/contracts/inventory.js";
import { findUncovered, judgeDevices, notJudgedReason } from "../../src/devices/uncovered.js";
import { MENU, REASON, SAVE, click, instance, pair } from "./judge-fixtures.js";

const PROFILE_SAVE = { ...SAVE, page: "/profile" };

describe("findUncovered", () => {
  it("reportsAControlOnlyOneDeviceShowsWhenNoStepOnThatDeviceUsesIt", () => {
    const found = findUncovered(
      pair(
        [{ text: "Sam deletes", offered: [SAVE] }],
        [{ text: "Sam deletes", offered: [SAVE, REASON] }],
      ),
    );
    expect(found).toEqual([
      {
        device: "phone",
        ...REASON,
        lackingOn: ["desktop"],
        baselined: false,
        firstShown: {
          scenarioInstanceId: "features-lists--delete-d-phone",
          feature: "features/lists.feature",
          scenario: "The owner deletes the list",
          stepOrdinal: 0,
          stepText: "Sam deletes",
        },
      },
    ]);
  });

  it("neverReportsGapsFromAnIncompleteReading", () => {
    const found = findUncovered(
      pair([{ offered: [], truncated: ["offered"] }], [{ offered: [SAVE, REASON] }]),
    );
    expect(found).toEqual([]);
  });

  it("isCoveredWhenTheDeviceThatShowsItUsesItAnywhereInTheRun", () => {
    const scenarios = [
      ...pair([{ offered: [SAVE] }], [{ offered: [SAVE, REASON] }]),
      // another scenario, another step: the use still counts for that device
      instance({
        id: "other",
        device: "phone",
        steps: [{ offered: [REASON], used: [click(REASON)] }],
      }),
    ];
    expect(findUncovered(scenarios)).toEqual([]);
  });

  it("aUseByTheOtherDeviceDoesNotCover", () => {
    const found = findUncovered(
      pair([{ offered: [SAVE, REASON], used: [click(REASON)] }], [{ offered: [SAVE, REASON] }]),
    );
    expect(found).toEqual([]);
    const phoneOnly = findUncovered(
      pair([{ offered: [SAVE], used: [click(REASON)] }], [{ offered: [SAVE, REASON] }]),
    );
    expect(phoneOnly.map((f) => f.device)).toEqual(["phone"]);
  });

  // Red-first risk 7: the identity includes the page, so Save used on
  // /settings must not stand in for a phone-only Save on /profile.
  it("aUseOnAnotherPageDoesNotCoverTheSameNamedControl", () => {
    const found = findUncovered(
      pair([{ offered: [SAVE] }], [{ offered: [SAVE, PROFILE_SAVE], used: [click(SAVE)] }]),
    );
    expect(found.map((f) => [f.device, f.page, f.name])).toEqual([["phone", "/profile", "Save"]]);
  });

  it("aUseInAnotherContainerOrWithAnotherCaseDoesNotCover", () => {
    const found = findUncovered(
      pair(
        [{ offered: [SAVE] }],
        [
          {
            offered: [SAVE, REASON],
            used: [click({ ...REASON, container: "main" }), click({ ...REASON, name: "reason" })],
          },
        ],
      ),
    );
    expect(found).toHaveLength(1);
  });

  it("anAmbiguousUseNeverCovers", () => {
    const found = findUncovered(
      pair(
        [{ offered: [SAVE] }],
        [{ offered: [SAVE, REASON], used: [{ ...click(REASON), ambiguous: true }] }],
      ),
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.ambiguous).toBeUndefined();
  });

  it("aDifferingControlWithSeveralOnThePageIsAlwaysUncovered", () => {
    const found = findUncovered(
      pair(
        [{ offered: [SAVE] }],
        [{ offered: [SAVE, { ...REASON, count: 2 }], used: [click(REASON)] }],
      ),
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.ambiguous).toBe(true);
  });

  it("countsAUseInAFailedStepAsCoverage", () => {
    const found = findUncovered([
      ...pair([{ offered: [SAVE] }], [{ offered: [SAVE, REASON] }]),
      instance({
        id: "failing",
        device: "phone",
        outcome: "failed",
        steps: [{ status: "failed", offered: [], used: [click(REASON)] }],
      }),
    ]);
    expect(found).toEqual([]);
  });

  it("gatesChromeToo", () => {
    const found = findUncovered(pair([{ offered: [SAVE] }], [{ offered: [SAVE, MENU] }]));
    expect(found.map((f) => [f.device, f.page, f.name])).toEqual([["phone", "*", "Menu"]]);
  });

  it("ignoresControlsBothDevicesOffer", () => {
    expect(findUncovered(pair([{ offered: [SAVE] }], [{ offered: [SAVE] }]))).toEqual([]);
  });

  it("listsInDeviceThenIdentityOrder", () => {
    const found = findUncovered(
      pair(
        [
          {
            offered: [
              { ...SAVE, name: "B" },
              { ...SAVE, name: "A" },
            ],
          },
        ],
        [
          {
            offered: [
              { ...SAVE, name: "Z" },
              { ...SAVE, name: "C" },
            ],
          },
        ],
      ),
    );
    expect(found.map((f) => `${f.device}:${f.name}`)).toEqual([
      "desktop:A",
      "desktop:B",
      "phone:C",
      "phone:Z",
    ]);
  });
});

describe("notJudgedReason", () => {
  const passed = pair([{ offered: [SAVE] }], [{ offered: [SAVE] }]);
  const base = { filtered: false, dryRun: false, browserReal: true, scenarios: passed };

  it("judgesAFullRealRunWhoseScenariosAllPassed", () => {
    expect(notJudgedReason(base)).toBeUndefined();
  });

  it("namesTheFirstReasonARunSpeaksForPartOfTheSuite", () => {
    expect(notJudgedReason({ ...base, filtered: true, dryRun: true })).toBe("filtered");
    expect(notJudgedReason({ ...base, dryRun: true, browserReal: false })).toBe("dry-run");
    expect(notJudgedReason({ ...base, browserReal: false })).toBe("simulated");
    expect(
      notJudgedReason({
        ...base,
        scenarios: [instance({ id: "x", device: "phone", outcome: "failed", steps: [] })],
      }),
    ).toBe("scenarios-not-passed");
  });
});

describe("judgeDevices", () => {
  const gap = pair([{ offered: [SAVE] }], [{ offered: [SAVE, REASON] }]);
  const entry = { device: "phone", ...REASON } as const;
  const baselineWith = (...uncovered: BaselineFile["uncovered"]): BaselineFile => ({
    version: 1,
    uncovered,
  });

  it("failsAJudgedRunOnAGapWithAnErrorNamingTheControlAndWhereItFirstShowed", () => {
    const result = judgeDevices({
      scenarios: gap,
      baseline: undefined,
      baselinePath: null,
      notJudged: undefined,
    });
    expect(result.fail).toBe(true);
    expect(runDevicesSchema.parse(result.devices).gate).toMatchObject({
      status: "failed",
      uncovered: [{ device: "phone", name: "Reason", baselined: false }],
      stale: [],
      baseline: null,
    });
    expect(result.diagnostics.map((d) => diagnosticSchema.parse(d))).toEqual([
      {
        severity: "error",
        code: DEVICE_UNCOVERED_CONTROL_CODE,
        message:
          'phone shows textbox "Reason" (form /lists/:id/delete on /lists/:id) that desktop lacks; no phone step uses it. First shown at step 1 of "The owner deletes the list".',
      },
    ]);
  });

  it("passesWhenEveryGapIsBaselined", () => {
    const result = judgeDevices({
      scenarios: gap,
      baseline: baselineWith(entry),
      baselinePath: "acceptance/uncovered-controls.baseline.json",
      notJudged: undefined,
    });
    expect(result.fail).toBe(false);
    expect(result.diagnostics).toEqual([]);
    expect(result.devices.gate).toMatchObject({
      status: "passed",
      uncovered: [{ name: "Reason", baselined: true }],
      baseline: "acceptance/uncovered-controls.baseline.json",
    });
  });

  it("failsAJudgedRunOnAStaleEntryAFixedGapMustLeaveTheFile", () => {
    const result = judgeDevices({
      scenarios: pair([{ offered: [SAVE] }], [{ offered: [SAVE] }]),
      baseline: baselineWith(entry),
      baselinePath: "b.json",
      notJudged: undefined,
    });
    expect(result.fail).toBe(true);
    expect(result.devices.gate).toMatchObject({ status: "failed", stale: [entry] });
    expect(result.diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["error", DEVICE_BASELINE_STALE_CODE],
    ]);
  });

  it("onlyWarnsWhenTheRunIsNotJudgedAndNeverFlagsStale", () => {
    const result = judgeDevices({
      scenarios: gap,
      baseline: baselineWith({ ...entry, name: "Gone" }),
      baselinePath: "b.json",
      notJudged: "filtered",
    });
    expect(result.fail).toBe(false);
    expect(result.devices.gate).toMatchObject({
      status: "not-judged",
      reason: "filtered",
      stale: [],
    });
    expect(result.diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["warning", DEVICE_UNCOVERED_CONTROL_CODE],
    ]);
  });

  it("capsDiagnosticsAtFiftyAndCountsTheRest", () => {
    const many = Array.from({ length: 53 }, (_, i) => ({
      ...REASON,
      name: `Field ${String(i).padStart(2, "0")}`,
    }));
    const result = judgeDevices({
      scenarios: pair([{ offered: [SAVE] }], [{ offered: [SAVE, ...many] }]),
      baseline: undefined,
      baselinePath: null,
      notJudged: undefined,
    });
    expect(result.diagnostics).toHaveLength(51);
    expect(result.diagnostics.at(-1)?.message).toBe(
      "and 3 more uncovered controls; the report lists them all",
    );
    expect(runDevicesSchema.parse(result.devices).gate?.uncovered).toHaveLength(53);
  });

  it("reportsTheComparisonsBesideTheGate", () => {
    const result = judgeDevices({
      scenarios: gap,
      baseline: undefined,
      baselinePath: null,
      notJudged: undefined,
    });
    expect(result.devices.comparisons.map((c) => c.verdict)).toEqual(["splits"]);
  });
});
