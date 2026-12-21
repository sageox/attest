import { describe, expect, it } from "vitest";
import type { DeviceProfileName } from "../../src/contracts/device-profile.js";
import { deviceComparisonSchema } from "../../src/contracts/inventory.js";
import { compareDevices } from "../../src/devices/compare.js";
import { findUncovered } from "../../src/devices/uncovered.js";
import { type StepSpec, click, instance } from "./judge-fixtures.js";

// Each device instance seeds its own namespace, as a suite that isolates its
// scenario instances does. The suffixes are random hex, so capture's id-like
// templating keeps them: only the other instances prove they are ids.
const workflows = (ns: string) => `/namespaces/${ns}/workflows`;
const failed = (ns: string) => ({
  page: workflows(ns),
  container: "main",
  role: "button" as const,
  name: "1 Failed",
});
const filter = (ns: string) => ({
  page: workflows(ns),
  container: "main",
  role: "button" as const,
  name: "Filter",
});
const listRequest = (ns: string) => ({
  kind: "request" as const,
  method: "GET",
  path: `/api/v1/namespaces/${ns}/workflows`,
  keys: [],
});

function scenario(steps: Partial<Record<DeviceProfileName, StepSpec[]>>, id = "temporal--glance") {
  return Object.entries(steps).map(([device, specs]) =>
    instance({ id, device: device as DeviceProfileName, steps: specs }),
  );
}

function only(scenarios: ReturnType<typeof scenario>) {
  const found = compareDevices(scenarios);
  expect(found).toHaveLength(1);
  return deviceComparisonSchema.parse(found[0]);
}

describe("per-instance ids", () => {
  it("comparesPagesAndRequestsThatDifferOnlyByEachInstancesOwnIdAsTheSame", () => {
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-6d6700")], sent: [listRequest("store-6d6700")] }],
        laptop: [{ offered: [failed("store-713a5e")], sent: [listRequest("store-713a5e")] }],
        "desktop-large": [
          { offered: [failed("store-7f7858")], sent: [listRequest("store-7f7858")] },
        ],
      }),
    );
    expect(comparison.verdict).toBe("uniform");
    expect(comparison.steps).toEqual([]);
  });

  // One random hex suffix in a few hundred has no digit; the shared stem still marks it as the same id.
  it("foldsASeededSuffixThatHappensToHaveNoDigit", () => {
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-abcdef")] }],
        laptop: [{ offered: [failed("store-713a5e")] }],
      }),
    );
    expect(comparison.verdict).toBe("uniform");
  });

  it("stillReportsARealDifferenceOnTheFoldedPage", () => {
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-6d6700"), filter("store-6d6700")] }],
        laptop: [{ offered: [failed("store-713a5e")] }],
      }),
    );
    expect(comparison.verdict).toBe("splits");
    expect(comparison.steps).toEqual([
      {
        stepOrdinal: 0,
        stepText: "step 1",
        controls: [{ control: filter(":id"), on: ["desktop"], lacking: ["laptop"] }],
        sent: [],
      },
    ]);
  });

  it("foldsTheIdInAFormContainerToo", () => {
    const reason = (ns: string) => ({
      page: workflows(ns),
      container: `form /namespaces/${ns}/workflows/cancel`,
      role: "textbox" as const,
      name: "Reason",
    });
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-6d6700"), reason("store-6d6700")] }],
        laptop: [{ offered: [failed("store-713a5e"), reason("store-713a5e")] }],
      }),
    );
    expect(comparison.verdict).toBe("uniform");
  });

  // A device-only route is a real split, not an id: nothing on the other device lines up with it.
  it("neverFoldsASegmentWithNoCounterpartOnTheOtherDevice", () => {
    const advanced = {
      page: "/settings/advanced",
      container: "main",
      role: "button" as const,
      name: "Save",
    };
    const plain = { ...advanced, page: "/settings" };
    const comparison = only(
      scenario({ desktop: [{ offered: [advanced] }], laptop: [{ offered: [plain] }] }),
    );
    expect(comparison.steps[0]?.controls).toEqual([
      { control: plain, on: ["laptop"], lacking: ["desktop"] },
      { control: advanced, on: ["desktop"], lacking: ["laptop"] },
    ]);
  });

  // Two records on one page: no single placeholder can stand for both, so both stay as they are.
  it("neverFoldsASegmentThatLinesUpWithTwoCounterparts", () => {
    const order = (id: string) => ({
      page: `/orders/${id}`,
      container: "main",
      role: "link" as const,
      name: "Open",
    });
    const comparison = only(
      scenario({
        desktop: [{ offered: [order("ord-a1"), order("ord-b2")] }],
        laptop: [{ offered: [order("ord-c3"), order("ord-d4")] }],
      }),
    );
    expect(comparison.steps[0]?.controls.map((c) => c.control.page)).toEqual([
      "/orders/ord-a1",
      "/orders/ord-b2",
      "/orders/ord-c3",
      "/orders/ord-d4",
    ]);
    // One side's segment matches one counterpart, the other side's matches two: still no fold.
    const uneven = only(
      scenario({
        desktop: [{ offered: [order("ord-a1")] }],
        laptop: [{ offered: [order("ord-c3"), order("ord-d4")] }],
      }),
    );
    expect(uneven.steps[0]?.controls.map((c) => c.control.page)).toEqual([
      "/orders/ord-a1",
      "/orders/ord-c3",
      "/orders/ord-d4",
    ]);
  });

  it("aUseOnTheInstancesOwnPageCoversTheFoldedGap", () => {
    const found = findUncovered(
      scenario({
        desktop: [
          {
            offered: [failed("store-6d6700"), filter("store-6d6700")],
            used: [click(filter("store-6d6700"))],
          },
        ],
        laptop: [{ offered: [failed("store-713a5e")] }],
      }),
    );
    expect(found).toEqual([]);
  });

  // A baseline entry must name the same gap in every run, whatever each run's seeds were.
  it("namesAnUncoveredGapByTheFoldedPageSoABaselineMatchesEveryRun", () => {
    const gapIn = (desktopNs: string, laptopNs: string) =>
      findUncovered(
        scenario({
          desktop: [{ offered: [failed(desktopNs), filter(desktopNs)] }],
          laptop: [{ offered: [failed(laptopNs)] }],
        }),
      ).map(({ device, page, container, role, name, lackingOn }) => ({
        device,
        page,
        container,
        role,
        name,
        lackingOn,
      }));
    const first = gapIn("store-6d6700", "store-713a5e");
    expect(first).toEqual([{ device: "desktop", ...filter(":id"), lackingOn: ["laptop"] }]);
    expect(gapIn("store-ee3ddd", "store-438909")).toEqual(first);
  });

  it("comparesRowsLinkedByEachInstancesOwnRunIdsAsTheSameRows", () => {
    const run = (name: string) => ({
      page: workflows("store-6d6700"),
      container: "main",
      role: "link" as const,
      name,
    });
    const onLaptop = (control: ReturnType<typeof run>) => ({
      ...control,
      page: workflows("store-713a5e"),
    });
    const desktopRuns = [
      run("01a295bd-3ae3-750e-8b26-319ef9c42b39"),
      run("01a295bd-3af7-7afb-b9c6-b5343e3000e5"),
    ];
    const laptopRuns = [
      onLaptop(run("01a295bd-03e5-7f04-b2ca-8f2e88f68804")),
      onLaptop(run("01a295bd-0403-7ab1-8418-3abfda35d6db")),
    ];
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-6d6700"), ...desktopRuns] }],
        laptop: [{ offered: [failed("store-713a5e"), ...laptopRuns] }],
      }),
    );
    expect(comparison.verdict).toBe("uniform");
  });

  it("foldsANameThatIsTheInstancesOwnIdButKeepsWordsThatDiffer", () => {
    const switcher = (name: string, ns: string) => ({
      page: workflows(ns),
      container: "banner",
      role: "button" as const,
      name,
    });
    const tab = (name: string, ns: string) => ({
      page: workflows(ns),
      container: "main",
      role: "tab" as const,
      name,
    });
    const comparison = only(
      scenario({
        desktop: [
          {
            offered: [switcher("store-6d6700", "store-6d6700"), tab("Workers", "store-6d6700")],
          },
        ],
        laptop: [
          {
            offered: [switcher("store-713a5e", "store-713a5e"), tab("Workers 1", "store-713a5e")],
          },
        ],
      }),
    );
    expect(comparison.steps[0]?.controls).toEqual([
      { control: tab("Workers", ":id"), on: ["desktop"], lacking: ["laptop"] },
      { control: tab("Workers 1", ":id"), on: ["laptop"], lacking: ["desktop"] },
    ]);
  });

  // Several rows folded into one identity: a use of one cannot vouch for the others (D7).
  it("reportsRowsOnlyOneDeviceShowsAsAmbiguousOnceFolded", () => {
    const row = (name: string) => ({
      page: workflows("store-6d6700"),
      container: "main",
      role: "link" as const,
      name,
    });
    const first = row("01a295bd-3ae3-750e-8b26-319ef9c42b39");
    const found = findUncovered(
      scenario({
        desktop: [
          {
            offered: [failed("store-6d6700"), first, row("01a295bd-3af7-7afb-b9c6-b5343e3000e5")],
            used: [click(first)],
          },
        ],
        laptop: [{ offered: [failed("store-713a5e")] }],
      }),
    );
    expect(
      found.map(({ device, name, page, ambiguous }) => ({ device, name, page, ambiguous })),
    ).toEqual([{ device: "desktop", name: ":id", page: workflows(":id"), ambiguous: true }]);
  });

  // A device that routes somewhere else is a real split, even when both pages are its own.
  it("neverFoldsTwoScreenNamesIntoOnePage", () => {
    const save = (page: string) => ({
      page,
      container: "main",
      role: "button" as const,
      name: "Save",
    });
    const comparison = only(
      scenario({
        desktop: [{ offered: [save("/settings")] }],
        phone: [{ offered: [save("/profile")] }],
      }),
    );
    expect(comparison.verdict).toBe("splits");
    expect(comparison.steps[0]?.controls).toEqual([
      { control: save("/profile"), on: ["phone"], lacking: ["desktop"] },
      { control: save("/settings"), on: ["desktop"], lacking: ["phone"] },
    ]);
  });

  // A page link only one device shows is a missing page, not a record id.
  it("keepsNumberedControlsLiteral", () => {
    const pageLink = (name: string) => ({
      page: "/search",
      container: "navigation",
      role: "link" as const,
      name,
    });
    const comparison = only(
      scenario({
        desktop: [{ offered: [pageLink("1"), pageLink("2"), pageLink("3")] }],
        phone: [{ offered: [pageLink("1"), pageLink("2"), pageLink("4")] }],
      }),
    );
    expect(comparison.steps[0]?.controls).toEqual([
      { control: pageLink("3"), on: ["desktop"], lacking: ["phone"] },
      { control: pageLink("4"), on: ["phone"], lacking: ["desktop"] },
    ]);
  });

  it("aUseInAScenarioOutsideTheGroupStillCoversTheSameControl", () => {
    const found = findUncovered([
      ...scenario({
        desktop: [{ offered: [failed("store-6d6700"), filter("store-6d6700")] }],
        laptop: [{ offered: [failed("store-713a5e")] }],
      }),
      instance({
        id: "temporal--filter",
        device: "desktop",
        steps: [{ offered: [filter("store-6d6700")], used: [click(filter("store-6d6700"))] }],
      }),
    ]);
    expect(found).toEqual([]);
  });

  // Coverage is a property of the run, never of the order its scenarios ran in.
  it("coversAFoldedGapWithAUseFromAnotherGroupInEitherOrder", () => {
    const usedEverywhere = scenario(
      {
        desktop: [{ offered: [filter("store-1a2b3c")], used: [click(filter("store-1a2b3c"))] }],
        laptop: [{ offered: [filter("store-4d5e6f")], used: [click(filter("store-4d5e6f"))] }],
      },
      "temporal--filter",
    );
    const desktopOnly = scenario(
      {
        desktop: [{ offered: [failed("store-7a8b9c"), filter("store-7a8b9c")] }],
        laptop: [{ offered: [failed("store-0d1e2f")] }],
      },
      "temporal--glance",
    );
    expect(findUncovered([...usedEverywhere, ...desktopOnly])).toEqual([]);
    expect(findUncovered([...desktopOnly, ...usedEverywhere])).toEqual([]);
  });

  it("leavesInstancesThatShareTheirDataExactlyAsCaptured", () => {
    const comparison = only(
      scenario({
        desktop: [{ offered: [failed("store-shared"), filter("store-shared")] }],
        laptop: [{ offered: [failed("store-shared")] }],
      }),
    );
    expect(comparison.steps[0]?.controls).toEqual([
      { control: filter("store-shared"), on: ["desktop"], lacking: ["laptop"] },
    ]);
  });
});
