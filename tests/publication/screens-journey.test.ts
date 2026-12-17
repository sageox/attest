import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildScreensDocument } from "../../src/publication/screens/screens-file.js";
import { grayPng } from "./png-encode.js";

const KEY = "a".repeat(64);
const INSTANCE = "features-journey-i0";

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function step(opts: { device: "desktop" | "phone"; seat: string; path: string; views?: boolean }) {
  const evidence = [
    { kind: "screenshot", path: opts.path, label: "after" },
    ...(opts.views === true
      ? [
          {
            kind: "view-screenshot",
            path: opts.path.replace(".png", ".dark.png"),
            label: "dark: after",
            view: "dark",
          },
        ]
      : []),
  ];
  return {
    persona: "sam",
    seat: opts.seat,
    device: opts.device,
    stepText: `Sam looks on the ${opts.device}`,
    phase: "when",
    status: "passed",
    source: { kind: "action" },
    operations: [
      {
        call: { surface: "web" },
        envelope: {
          subActions: [
            {
              label: "goto",
              status: "completed",
              evidence,
              page: {
                route: "/home",
                title: "Home",
                viewport: { width: 90, height: 80 },
                alert: false,
                structHash: "1111111111111111",
                host: "app.example",
              },
            },
          ],
        },
      },
    ],
  };
}

describe("a journey instance across two devices", () => {
  it("attributesEachScreenToItsStepsDeviceAndSeatFolder", async () => {
    const exportDir = mkdtempSync(join(tmpdir(), "attest-screens-journey-"));
    temporary.push(exportDir);
    const png = grayPng(90, 80, (x) => x * 2);
    const files = [
      "scenarios/features-journey-i0/sam@desktop/web/001-goto.png",
      "scenarios/features-journey-i0/sam@desktop/web/001-goto.dark.png",
      "scenarios/features-journey-i0/sam@phone/web/001-goto.png",
    ];
    for (const file of files) {
      mkdirSync(dirname(join(exportDir, file)), { recursive: true });
      writeFileSync(join(exportDir, file), png);
    }
    const report = {
      runId: "run_journey",
      scenarios: [
        {
          scenarioInstanceId: INSTANCE,
          report: {
            steps: [
              step({
                device: "desktop",
                seat: "sam@desktop",
                path: "web/001-goto.png",
                views: true,
              }),
              step({ device: "phone", seat: "sam@phone", path: "web/001-goto.png" }),
            ],
          },
        },
      ],
    };
    const { document } = await buildScreensDocument({
      report: report as never,
      // the runner's one instance carries the first device only
      instances: new Map([[INSTANCE, { scenario_key: KEY, device: "desktop" }]]),
      exportDir,
    });
    expect(document?.captures.map((c) => [c.device, c.evidence_path])).toEqual([
      ["desktop", "scenarios/features-journey-i0/sam@desktop/web/001-goto.png"],
      ["phone", "scenarios/features-journey-i0/sam@phone/web/001-goto.png"],
    ]);
    expect(document?.steps?.map((s) => s.device)).toEqual(["desktop", "phone"]);
    // the dark view hangs off the desktop capture only
    expect(document?.views).toEqual([
      expect.objectContaining({
        capture_id: document?.captures[0]?.id,
        view: "dark",
        evidence_path: "scenarios/features-journey-i0/sam@desktop/web/001-goto.dark.png",
        viewport: { width: 90, height: 80 },
      }),
    ]);
  });
});

describe("a persona pinned to another device inside a runOn instance", () => {
  it("keepsCapturesAndStepsOnTheInstancesExportedDevice", async () => {
    const exportDir = mkdtempSync(join(tmpdir(), "attest-screens-pinned-"));
    temporary.push(exportDir);
    const png = grayPng(90, 80, (x) => x * 2);
    const files = [
      "scenarios/features-pin-i0/pat/web/001-goto.png",
      "scenarios/features-pin-i1/pat/web/001-goto.png",
    ];
    for (const file of files) {
      mkdirSync(dirname(join(exportDir, file)), { recursive: true });
      writeFileSync(join(exportDir, file), png);
    }
    // pat is pinned to desktop, so the phone instance still ran pat on desktop
    const pinned = {
      ...step({ device: "desktop", seat: "pat", path: "web/001-goto.png" }),
      persona: "pat",
      device: undefined,
      inventory: { device: "desktop" },
    };
    const { seat: _seat, ...pinnedStep } = pinned;
    const report = {
      runId: "run_pinned",
      scenarios: ["features-pin-i0", "features-pin-i1"].map((id) => ({
        scenarioInstanceId: id,
        report: { steps: [pinnedStep] },
      })),
    };
    const { document } = await buildScreensDocument({
      report: report as never,
      instances: new Map([
        ["features-pin-i0", { scenario_key: KEY, device: "desktop" }],
        ["features-pin-i1", { scenario_key: KEY, device: "phone" }],
      ]),
      exportDir,
    });
    expect(document?.captures.map((c) => [c.device, c.evidence_path])).toEqual([
      ["desktop", "scenarios/features-pin-i0/pat/web/001-goto.png"],
      ["phone", "scenarios/features-pin-i1/pat/web/001-goto.png"],
    ]);
    // one step per (device, ordinal): no repeated ordinal under desktop
    expect(document?.steps?.map((s) => [s.device, s.step_ordinal])).toEqual([
      ["desktop", 0],
      ["phone", 0],
    ]);
  });
});
