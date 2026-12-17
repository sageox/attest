import { describe, expect, it } from "vitest";
import { deviceComparisonSchema } from "../../src/contracts/inventory.js";
import { compareDevices } from "../../src/devices/compare.js";
import { DELETE, MENU, REASON, SAVE, instance, pair } from "./judge-fixtures.js";

function only(scenarios: ReturnType<typeof pair>) {
  const found = compareDevices(scenarios);
  expect(found).toHaveLength(1);
  // The report carries this shape, so every case parses it strictly.
  return deviceComparisonSchema.parse(found[0]);
}

describe("compareDevices", () => {
  it("reportsAControlOneDeviceLacksAndWhereTheScenarioFirstSplits", () => {
    const comparison = only(
      pair(
        [
          { text: "Sam opens the list", offered: [SAVE] },
          { text: "Sam deletes the list", offered: [SAVE, DELETE] },
        ],
        [
          { text: "Sam opens the list", offered: [SAVE] },
          { text: "Sam deletes the list", offered: [SAVE, REASON] },
        ],
      ),
    );
    expect(comparison.verdict).toBe("splits");
    expect(comparison.splitAt).toBe(1);
    expect(comparison.devices).toEqual(["desktop", "phone"]);
    expect(comparison.steps).toEqual([
      {
        stepOrdinal: 1,
        stepText: "Sam deletes the list",
        controls: [
          { control: REASON, on: ["phone"], lacking: ["desktop"] },
          { control: DELETE, on: ["desktop"], lacking: ["phone"] },
        ],
        sent: [],
      },
    ]);
  });

  it("isUniformWhenBothDevicesOfferTheSameControls", () => {
    const comparison = only(pair([{ offered: [SAVE] }], [{ offered: [SAVE] }]));
    expect(comparison.verdict).toBe("uniform");
    expect(comparison.splitAt).toBeUndefined();
    expect(comparison.steps).toEqual([]);
  });

  it("isIncomparableWhenNoStepHasAReadingOnBothDevices", () => {
    const comparison = only(pair([{}], [{}]));
    expect(comparison.verdict).toBe("incomparable");
  });

  it("ignoresWhatTheDriverDidBecausePerDeviceVerbsDifferOnPurpose", () => {
    const comparison = only(
      pair(
        [{ offered: [SAVE], used: [{ ...SAVE, via: "click" }] }],
        [{ offered: [SAVE], used: [{ ...SAVE, via: "key" }] }],
      ),
    );
    expect(comparison.verdict).toBe("uniform");
  });

  // Red-first risk 5: without the chrome policy a phone's hamburger makes every
  // scenario split at its first step.
  it("reportsResponsiveChromeButNeverSplitsOnIt", () => {
    const comparison = only(
      pair(
        [{ offered: [SAVE] }, { offered: [SAVE] }],
        [{ offered: [SAVE, MENU] }, { offered: [SAVE] }],
      ),
    );
    expect(comparison.verdict).toBe("uniform");
    expect(comparison.splitAt).toBeUndefined();
    expect(comparison.steps).toEqual([
      {
        stepOrdinal: 0,
        stepText: "step 1",
        controls: [],
        chrome: [{ control: MENU, on: ["phone"], lacking: ["desktop"] }],
        sent: [],
      },
    ]);
  });

  it("splitsAtTheFirstNonChromeDifferenceNotAtEarlierChromeOne", () => {
    const comparison = only(
      pair(
        [{ offered: [SAVE] }, { offered: [SAVE, DELETE] }],
        [{ offered: [SAVE, MENU] }, { offered: [SAVE, MENU] }],
      ),
    );
    expect(comparison.verdict).toBe("splits");
    expect(comparison.splitAt).toBe(1);
    expect(comparison.steps.map((s) => s.stepOrdinal)).toEqual([0, 1]);
  });

  // Red-first risk 6: comparing a failed step's empty reading would call every
  // control "lacking" and line later steps up against the wrong ones.
  it("comparesOnlyStepsEveryInstancePassedAndMarksTheRestPartial", () => {
    const comparison = only(
      pair(
        [{ offered: [SAVE] }, { status: "failed", offered: [] }, { status: "skipped" }],
        [{ offered: [SAVE] }, { offered: [SAVE, REASON] }, { offered: [SAVE, REASON] }],
      ),
    );
    expect(comparison.partial).toBe(true);
    expect(comparison.verdict).toBe("uniform");
    expect(comparison.splitAt).toBeUndefined();
    expect(comparison.steps).toEqual([]);
  });

  it("aFailureBeforeAnyComparableStepIsIncomparableAndPartial", () => {
    const comparison = only(pair([{ status: "failed", offered: [] }], [{ offered: [SAVE] }]));
    expect(comparison.verdict).toBe("incomparable");
    expect(comparison.partial).toBe(true);
  });

  // A step with no `offered` reading (only waitForURL) or a truncated one is
  // incomplete, not empty: it must never decide a gap.
  it("anIncompleteReadingIsNotComparableAndNeverMakesFalseGaps", () => {
    for (const unread of [
      { offered: [], truncated: ["offered"] as const },
      { offered: [SAVE], truncated: ["offered"] as const },
    ]) {
      const comparison = only(
        pair([{ ...unread, truncated: [...unread.truncated] }], [{ offered: [SAVE, REASON] }]),
      );
      expect(comparison.verdict).toBe("incomparable");
      expect(comparison.partial).toBe(true);
      expect(comparison.steps).toEqual([]);
    }
  });

  it("keepsTheFirstSplitStepEvenWhenEarlierChromeStepsFillTheCap", () => {
    const chromeSteps = Array.from({ length: 20 }, () => ({ offered: [SAVE] }));
    const phoneChrome = Array.from({ length: 20 }, () => ({ offered: [SAVE, MENU] }));
    const comparison = only(
      pair([...chromeSteps, { offered: [SAVE, DELETE] }], [...phoneChrome, { offered: [SAVE] }]),
    );
    expect(comparison.splitAt).toBe(20);
    expect(comparison.steps).toHaveLength(20);
    const last = comparison.steps[comparison.steps.length - 1];
    expect(last?.stepOrdinal).toBe(20);
    expect(last?.controls.map((c) => c.control.name)).toEqual(["Delete"]);
    expect(comparison.steps.map((s) => s.stepOrdinal)).toEqual(
      [...comparison.steps.map((s) => s.stepOrdinal)].sort((a, b) => a - b),
    );
  });

  it("comparesFieldFactsOfTheSameControl", () => {
    const comparison = only(
      pair(
        [{ offered: [{ ...REASON, field: { type: "text", required: true, key: "reason" } }] }],
        [{ offered: [{ ...REASON, field: { type: "text", required: false, key: "reason" } }] }],
      ),
    );
    expect(comparison.verdict).toBe("splits");
    expect(comparison.steps[0]?.fields).toEqual([
      {
        control: REASON,
        byDevice: {
          desktop: { type: "text", required: true, key: "reason" },
          phone: { type: "text", required: false, key: "reason" },
        },
      },
    ]);
  });

  it("comparesWhatEachDeviceSentIncludingTheKeyNames", () => {
    const comparison = only(
      pair(
        [
          {
            offered: [SAVE],
            sent: [
              { kind: "form", method: "POST", path: "/lists/:id/delete", keys: ["reason"] },
              { kind: "request", method: "GET", path: "/api/lists", keys: [] },
            ],
          },
        ],
        [
          {
            offered: [SAVE],
            sent: [{ kind: "form", method: "POST", path: "/lists/:id/delete", keys: ["note"] }],
          },
        ],
      ),
    );
    expect(comparison.steps[0]?.sent).toEqual([
      {
        sent: { kind: "form", method: "POST", path: "/lists/:id/delete" },
        on: ["desktop", "phone"],
        lacking: [],
        keysByDevice: { desktop: ["reason"], phone: ["note"] },
      },
      {
        sent: { kind: "request", method: "GET", path: "/api/lists" },
        on: ["desktop"],
        lacking: ["phone"],
      },
    ]);
  });

  it("aPinnedPersonaComparesAsTheDeviceItRanOnNotTheInstanceDevice", () => {
    // Both instances ran their step on the desktop: there is nothing to compare.
    const scenarios = [
      instance({ id: "x", device: "desktop", steps: [{ offered: [SAVE] }] }),
      instance({
        id: "x",
        device: "phone",
        steps: [{ offered: [SAVE, DELETE], ranOn: "desktop" }],
      }),
    ];
    expect(only(scenarios).verdict).toBe("incomparable");
  });

  it("skipsScenariosThatRanOnOneDeviceOrNone", () => {
    expect(
      compareDevices([
        instance({ id: "a", device: undefined, steps: [{ offered: [SAVE] }] }),
        instance({ id: "b", device: "phone", steps: [{ offered: [SAVE] }] }),
      ]),
    ).toEqual([]);
  });

  it("groupsEachScenarioInstanceSeparately", () => {
    const found = compareDevices([
      ...pair([{ offered: [SAVE] }], [{ offered: [SAVE] }], "a"),
      ...pair([{ offered: [SAVE] }], [{ offered: [SAVE, DELETE] }], "b"),
    ]);
    expect(found.map((c) => [c.group, c.verdict])).toEqual([
      ["a", "uniform"],
      ["b", "splits"],
    ]);
  });
});
