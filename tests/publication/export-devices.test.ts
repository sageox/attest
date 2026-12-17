import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { exportFrozenRun } from "../../src/index.js";
import { validatePublicationDocument } from "./contract-validation.js";
import { PLAIN, RUN_ID, writeFrozenRun } from "./screens-fixture.js";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const deviceSlug = z.string().regex(/^[a-z0-9-]{1,32}$/);
const runSchema = z.object({
  outcomes: z.array(
    z.object({
      instance: z.strictObject({
        scenario_key: hex64,
        examples_block_ordinal: z.number().optional(),
        row_ordinal: z.number().optional(),
        device: deviceSlug.optional(),
      }),
      status: z.string(),
    }),
  ),
  extensions: z.record(z.string(), z.unknown()),
});
const screensSchema = z.object({
  captures: z.array(
    z.object({ scenario_key: z.string(), seq: z.number(), device: deviceSlug.optional() }),
  ),
  steps: z.array(z.object({ scenario_key: z.string(), device: deviceSlug.optional() })).optional(),
});

const temporary: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "attest-export-devices-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  temporary.length = 0;
});

/** The screens fixture's plain scenario, re-recorded as one instance per device. */
function perDeviceRun(devices: readonly ("desktop" | "phone")[]): string {
  const runDir = writeFrozenRun(scratch(), { facts: true });
  const reportPath = join(runDir, "run-report.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    scenarios: { scenarioInstanceId: string; report: Record<string, unknown> }[];
  };
  const plain = report.scenarios.find((item) => item.scenarioInstanceId === PLAIN);
  if (plain === undefined) throw new Error("fixture lost its plain scenario");
  const others = report.scenarios.filter((item) => item.scenarioInstanceId !== PLAIN);
  const variants = devices.map((device) => ({
    ...plain,
    scenarioInstanceId: `${PLAIN}-d-${device}`,
    report: { ...plain.report, device },
  }));
  report.scenarios = [...variants, ...others];
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  for (const device of devices)
    cpSync(join(runDir, "scenarios", PLAIN), join(runDir, "scenarios", `${PLAIN}-d-${device}`), {
      recursive: true,
    });
  return runDir;
}

async function exportOf(runDir: string, extensions?: Record<string, string>) {
  const outDir = scratch();
  const exported = await exportFrozenRun({
    runDir,
    outDir,
    ...(extensions === undefined ? {} : { extensions }),
  });
  const read = (name: string) => JSON.parse(readFileSync(join(outDir, name), "utf8"));
  return {
    exported,
    run: runSchema.parse(read("run.json")),
    screens: screensSchema.parse(read("screens.json")),
  };
}

describe("exporting a run that executed per device", () => {
  it("writesOneOutcomePerDeviceAndTagsEveryCaptureAndStepWithItsDevice", async () => {
    const { exported, run, screens } = await exportOf(perDeviceRun(["desktop", "phone"]));
    const plain = run.outcomes.filter(
      (outcome) => outcome.instance.examples_block_ordinal === undefined,
    );
    expect(plain.map((outcome) => outcome.instance.device)).toEqual(["desktop", "phone"]);
    // the outline rows did not run per device and stay device-less
    expect(
      run.outcomes
        .filter((outcome) => outcome.instance.examples_block_ordinal !== undefined)
        .every((outcome) => outcome.instance.device === undefined),
    ).toBe(true);
    expect(validatePublicationDocument("run", exported.run)).toBe(true);
    const deviceCaptures = screens.captures.filter((capture) => capture.device !== undefined);
    expect(new Set(deviceCaptures.map((capture) => capture.device))).toEqual(
      new Set(["desktop", "phone"]),
    );
    // seq restarts per (instance, device), so two devices never collide
    expect(deviceCaptures.filter((capture) => capture.seq === 0)).toHaveLength(2);
    expect(new Set((screens.steps ?? []).map((step) => step.device))).toContain("phone");
    // never the run-wide one-device extension
    expect(Object.keys(run.extensions)).not.toContain("attest.device");
  });

  it("refusesACallerExtensionThatNamesOneDeviceForTheWholeRun", async () => {
    await expect(
      exportOf(perDeviceRun(["desktop", "phone"]), { "attest.device": "phone" }),
    ).rejects.toThrow(/attest\.device.*per-device outcomes/);
  });
});

describe("exporting a run with no device configured", () => {
  it("writesNoDeviceKeyAnywhereAndStillAllowsTheRunWideExtension", async () => {
    const outDir = scratch();
    await exportFrozenRun({
      runDir: writeFrozenRun(scratch(), { facts: true }),
      outDir,
      extensions: { "attest.device": "phone" },
    });
    for (const name of ["run.json", "screens.json"]) {
      const text = readFileSync(join(outDir, name), "utf8");
      // structured check: no object in either file has a device key
      const hasDeviceKey = (value: unknown): boolean =>
        Array.isArray(value)
          ? value.some(hasDeviceKey)
          : value !== null && typeof value === "object"
            ? Object.entries(value).some(([key, child]) => key === "device" || hasDeviceKey(child))
            : false;
      expect(hasDeviceKey(JSON.parse(text))).toBe(false);
    }
    expect(RUN_ID.length).toBeGreaterThan(0);
  });
});
