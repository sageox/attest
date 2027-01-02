// D9, S10: an instance whose steps ran on two devices exports one outcome per
// device used, each with the scenario's one verdict.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { exportFrozenRun } from "../../src/index.js";
import { validatePublicationDocument } from "./contract-validation.js";
import { PLAIN, writeFrozenRun } from "./screens-fixture.js";

const runSchema = z.object({
  outcomes: z.array(
    z.object({
      instance: z.strictObject({
        scenario_key: z.string(),
        examples_block_ordinal: z.number().optional(),
        row_ordinal: z.number().optional(),
        device: z.string().optional(),
      }),
      status: z.string(),
      failure: z.strictObject({ message: z.string() }).optional(),
    }),
  ),
  extensions: z.record(z.string(), z.unknown()),
});

const temporary: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "attest-export-journey-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

interface MutableReport {
  scenarios: {
    scenarioInstanceId: string;
    report: {
      outcome: string;
      diagnostics: unknown[];
      steps: { persona: string; status: string; device?: string; seat?: string }[];
      pulledEvidence: { persona: string; path: string; seat?: string; device?: string }[];
    };
  }[];
}

/**
 * The fixture's plain scenario, re-recorded as a journey: violet acts on her
 * desktop, then on her phone, with the evidence moved into her seat folders.
 */
function journeyRun(failOnPhone: boolean): string {
  const runDir = writeFrozenRun(scratch(), { facts: true });
  const reportPath = join(runDir, "run-report.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as MutableReport;
  const plain = report.scenarios.find((item) => item.scenarioInstanceId === PLAIN)?.report;
  if (plain === undefined) throw new Error("fixture lost its plain scenario");
  const seatOf = (device: "desktop" | "phone") => ({ device, seat: `violet@${device}` });
  const [open, enter, , verify] = plain.steps;
  Object.assign(open ?? {}, seatOf("desktop"));
  Object.assign(enter ?? {}, seatOf("phone"));
  Object.assign(verify ?? {}, seatOf("phone"));
  if (verify !== undefined) verify.status = failOnPhone ? "failed" : "passed";
  plain.outcome = failOnPhone ? "failed" : "passed";
  if (failOnPhone) {
    plain.diagnostics = [
      {
        severity: "error",
        code: "attest.runner.scenario-failed",
        message: "the code was rejected",
      },
    ];
  }
  const moves = [
    ["web/001-goto.png", "desktop"],
    ["web/002-act.png", "phone"],
  ] as const;
  const scenarioDir = join(runDir, "scenarios", PLAIN);
  for (const [path, device] of moves) {
    mkdirSync(join(scenarioDir, `violet@${device}`, "web"), { recursive: true });
    renameSync(join(scenarioDir, "violet", path), join(scenarioDir, `violet@${device}`, path));
    const ref = plain.pulledEvidence.find((r) => r.persona === "violet" && r.path === path);
    Object.assign(ref ?? {}, seatOf(device));
  }
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  return runDir;
}

async function exportOf(runDir: string) {
  const outDir = scratch();
  const exported = await exportFrozenRun({ runDir, outDir });
  return {
    outDir,
    exported,
    run: runSchema.parse(JSON.parse(readFileSync(join(outDir, "run.json"), "utf8"))),
  };
}

const plainOutcomes = (run: z.infer<typeof runSchema>) =>
  run.outcomes.filter((outcome) => outcome.instance.examples_block_ordinal === undefined);

describe("exporting a journey (one persona on two devices)", () => {
  it("writesOneOutcomePerDeviceUsedAndNeverTheRunWideDeviceExtension", async () => {
    const { run, exported, outDir } = await exportOf(journeyRun(false));
    expect(plainOutcomes(run).map((o) => [o.instance.device, o.status])).toEqual([
      ["desktop", "passed"],
      ["phone", "passed"],
    ]);
    expect(validatePublicationDocument("run", exported.run)).toBe(true);
    expect(Object.keys(run.extensions)).not.toContain("attest.device");
    // evidence is copied from the seat folders it was pulled into
    expect(existsSync(join(outDir, "scenarios", PLAIN, "violet@phone", "web/002-act.png"))).toBe(
      true,
    );
    expect(existsSync(join(outDir, "scenarios", PLAIN, "violet@desktop", "web/001-goto.png"))).toBe(
      true,
    );
  });

  it("putsTheFailureOnTheDeviceWhoseStepFailedAndPointsTheOtherAtIt", async () => {
    const { run, exported } = await exportOf(journeyRun(true));
    const [desktop, phone] = plainOutcomes(run);
    expect([desktop?.instance.device, desktop?.status]).toEqual(["desktop", "failed"]);
    expect([phone?.instance.device, phone?.status]).toEqual(["phone", "failed"]);
    expect(phone?.failure?.message).toBe("the code was rejected");
    // the contract requires a failure on every failed outcome
    expect(desktop?.failure?.message).toBe("scenario failed on phone");
    expect(validatePublicationDocument("run", exported.run)).toBe(true);
  });

  it("keepsOneDevicelessOutcomeWhenEveryStepRanOnOneDevice", async () => {
    const runDir = writeFrozenRun(scratch(), { facts: true });
    const reportPath = join(runDir, "run-report.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as MutableReport;
    for (const step of report.scenarios.find((s) => s.scenarioInstanceId === PLAIN)?.report.steps ??
      [])
      step.device = "phone";
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const { run } = await exportOf(runDir);
    expect(plainOutcomes(run).map((o) => o.instance.device)).toEqual([undefined]);
  });
});

describe("exporting equal screenshots", () => {
  const desktop = `scenarios/${PLAIN}/violet@desktop/web/001-goto.png`;
  const phone = `scenarios/${PLAIN}/violet@phone/web/002-act.png`;

  // A copy, not a link: a run that was unpacked or downloaded has no links left.
  it("keepsOneFileThatThePagesAndTheScreensIndexBothName", async () => {
    const runDir = journeyRun(false);
    copyFileSync(join(runDir, desktop), join(runDir, phone));
    const { outDir, exported } = await exportOf(runDir);

    expect(existsSync(join(outDir, desktop))).toBe(true);
    expect(existsSync(join(outDir, phone))).toBe(false);
    // the run itself keeps both
    expect(existsSync(join(runDir, phone))).toBe(true);

    const pagesDir = join(outDir, "report", "scenarios");
    const images = readdirSync(pagesDir).flatMap((page) =>
      [...readFileSync(join(pagesDir, page), "utf8").matchAll(/(?:src|href)="([^"]+\.png)"/g)].map(
        ([, href]) => join(pagesDir, decodeURIComponent(href as string)),
      ),
    );
    expect(images).toContain(join(outDir, desktop));
    expect(images.filter((image) => !existsSync(image))).toEqual([]);

    const screens = z
      .object({ captures: z.array(z.object({ evidence_path: z.string() })) })
      .parse(JSON.parse(readFileSync(exported.screens.path as string, "utf8")));
    const named = screens.captures.map((capture) => capture.evidence_path);
    expect(named.filter((path) => path === desktop)).toHaveLength(2);
    expect(named.filter((path) => !existsSync(join(outDir, path)))).toEqual([]);
  });

  it("leavesDifferentScreenshotsAlone", async () => {
    const { outDir } = await exportOf(journeyRun(false));
    expect(existsSync(join(outDir, desktop))).toBe(true);
    expect(existsSync(join(outDir, phone))).toBe(true);
  });

  it("neverLinksAnExportToTheRun, so editing one cannot change the other", async () => {
    const runDir = journeyRun(false);
    const { outDir } = await exportOf(runDir);
    const inode = (root: string) => statSync(join(root, desktop)).ino;
    expect(inode(outDir)).not.toBe(inode(runDir));
  });
});
