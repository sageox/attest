// D9: one persona on two devices runs as two sessions (seats). Only the
// substrate is faked; the plan walk, the orchestrator and the evidence pull are real.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { RunEvent } from "../../../src/contracts/index.js";
import { parseRunReport } from "../../../src/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import type { DaemonArtifact } from "../../../src/runtime/daemon.js";
import { Orchestrator, SessionPool, runPlans } from "../../../src/runtime/index.js";
import { manualScheduler } from "../harness.js";
import { FakeProvider, completedEnvelope } from "../orchestrator/fake-provider.js";

const INSTANCE = "features-lists-share-the-list-i0-1a2b3c4d";
const SCREENSHOT: DaemonArtifact = {
  id: "web/001-goto.png",
  name: "001-goto.png",
  kind: "web-screenshot",
  bytes: 0,
};

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeOrch(): { orch: Orchestrator; provider: FakeProvider } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  return { orch: new Orchestrator({ provider, pool }), provider };
}

// Each step asserts the device its session reports, so a step routed to the
// wrong seat fails the scenario instead of passing quietly.
function step(
  persona: string,
  index: number,
  expectDevice: string | undefined,
  seatDevice: "desktop" | "phone" | undefined,
): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId: `share-the-list-i0-s${index}`,
    scenario: "Share the list",
    spec: { specVersion: 2, source: { kind: "action", id: "src" } },
    steps: [
      {
        call: { surface: "web", module: "list", verb: "whereAmI" },
        assert: [
          { expr: `.data.device == ${JSON.stringify(expectDevice ?? "none")}`, check: "device" },
        ],
      },
    ],
  });
  return {
    persona,
    feature: "features/lists.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/src.md",
    scenarioInstanceId: INSTANCE,
    ...(seatDevice !== undefined ? { seatDevice } : {}),
    stepText: `${persona} step ${index}`,
    plan,
  };
}

function journeyPlans(): ExpandedRunPlan[] {
  return [
    step("sam", 0, "desktop", "desktop"),
    step("sam", 1, "phone", "phone"),
    step("riley", 2, undefined, undefined),
    step("sam", 3, "desktop", "desktop"),
  ];
}

function provision(provider: FakeProvider): void {
  provider.onProvision = (client, spec) => {
    client.setArtifacts([SCREENSHOT]);
    client.setArtifactContent(SCREENSHOT.id, `png-${spec.persona}-${spec.device ?? "none"}`);
    client.invokeImpl = async () =>
      completedEnvelope({ device: spec.device ?? "none" }, [
        { kind: "screenshot", path: SCREENSHOT.id, label: "goto" },
      ]);
  };
}

describe("a persona on two devices runs as two seats", () => {
  it("opensOneSessionPerSeatAndRoutesEveryStepToItsOwnDevice", async () => {
    const { orch, provider } = makeOrch();
    provision(provider);
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-seats-"));
    tmpDirs.push(runsRoot);
    const events: RunEvent[] = [];
    const { report, exitCode } = await runPlans(journeyPlans(), {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      runsRoot,
      onEvent: (event) => events.push(event),
    });

    // Every step's assertion compared ctx.device with the plan's device.
    expect(exitCode).toBe(0);
    const scenario = report.scenarios[0]?.report;
    expect(scenario?.outcome).toBe("passed");
    // two sessions for sam, one for riley, none merged across devices
    expect(
      provider.provisionedSpecs.map((spec) => [spec.persona, spec.device ?? null]).sort(),
    ).toEqual([
      ["riley", null],
      ["sam", "desktop"],
      ["sam", "phone"],
    ]);
    expect(scenario?.sessions.map((s) => [s.persona, s.seat ?? null, s.device ?? null])).toEqual([
      ["sam", "sam@desktop", "desktop"],
      ["sam", "sam@phone", "phone"],
      ["riley", null, null],
    ]);
    expect(scenario?.steps.map((s) => [s.persona, s.seat ?? null, s.device ?? null])).toEqual([
      ["sam", "sam@desktop", "desktop"],
      ["sam", "sam@phone", "phone"],
      ["riley", null, null],
      ["sam", "sam@desktop", "desktop"],
    ]);
    // the report round-trips its own strict schema
    expect(parseRunReport(JSON.parse(JSON.stringify(report))).scenarios).toHaveLength(1);

    const ready = events.flatMap((e) => (e.kind === "session-ready" ? [e] : []));
    expect(ready.map((e) => [e.persona, e.seat ?? null, e.device ?? null])).toEqual([
      ["sam", "sam@desktop", "desktop"],
      ["sam", "sam@phone", "phone"],
      ["riley", null, null],
    ]);
  });

  it("landsEvidenceUnderTheSeatFolderAndNamesTheSeatOnEachPulledRef", async () => {
    const { orch, provider } = makeOrch();
    provision(provider);
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-seats-"));
    tmpDirs.push(runsRoot);
    const { report } = await runPlans(journeyPlans(), {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      runsRoot,
    });

    const dir = join(runsRoot, report.runId, "scenarios", INSTANCE);
    expect(readFileSync(join(dir, "sam@desktop", "web/001-goto.png"), "utf8")).toBe(
      "png-sam-desktop",
    );
    expect(readFileSync(join(dir, "sam@phone", "web/001-goto.png"), "utf8")).toBe("png-sam-phone");
    expect(readFileSync(join(dir, "riley", "web/001-goto.png"), "utf8")).toBe("png-riley-none");
    // no bare persona folder: sam's evidence is only under its seats
    expect(existsSync(join(dir, "sam"))).toBe(false);

    const pulled = report.scenarios[0]?.report.pulledEvidence ?? [];
    expect(pulled.map((r) => [r.persona, r.seat ?? null, r.device ?? null, r.path]).sort()).toEqual(
      [
        ["riley", null, null, "web/001-goto.png"],
        ["sam", "sam@desktop", "desktop", "web/001-goto.png"],
        ["sam", "sam@phone", "phone", "web/001-goto.png"],
      ],
    );
  });

  it("aPersonaOnOneDeviceKeepsItsOwnNameAsSeatAndFolder", async () => {
    const { orch, provider } = makeOrch();
    provision(provider);
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-seats-"));
    tmpDirs.push(runsRoot);
    const events: RunEvent[] = [];
    const { report } = await runPlans([step("sam", 0, "phone", "phone")], {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      runsRoot,
      onEvent: (event) => events.push(event),
    });

    expect(report.scenarios[0]?.report.outcome).toBe("passed");
    expect(events.some((e) => "seat" in e)).toBe(false);
    expect(existsSync(join(runsRoot, report.runId, "scenarios", INSTANCE, "sam"))).toBe(true);
  });

  it("aPlanWithoutDevicesWritesNoDeviceOrSeatAnywhere", async () => {
    const { orch, provider } = makeOrch();
    provision(provider);
    const events: RunEvent[] = [];
    const bare = step("sam", 0, "none", undefined);
    await runPlans([bare], {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      onEvent: (event) => events.push(event),
    });
    expect(provider.provisionedSpecs.every((spec) => !("device" in spec))).toBe(true);
    expect(events.every((e) => !("device" in e) && !("seat" in e))).toBe(true);
  });
});
