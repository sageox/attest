import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { exportFrozenRun } from "../../src/index.js";
import { captureRunAdmission, writeRunAdmissionFile } from "../../src/publication/admission.js";
import { type RunLabels, mergeRunLabels, parseRunLabels } from "../../src/publication/labels.js";
import { validatePublicationDocument } from "./contract-validation.js";
import { RUN_ID, writeFrozenRun, writePerDeviceRun } from "./screens-fixture.js";

const temporary: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "attest-labels-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  temporary.length = 0;
});

const extensionsSchema = z.strictObject({
  "attest.corpus_hash": z.string(),
  "attest.git.first_parent": z.string().optional(),
  "attest.title": z.string().optional(),
  "attest.tags": z.array(z.string()).optional(),
  "attest.device": z.string().optional(),
  "attest.device_name": z.string().optional(),
  team: z.string().optional(),
});

/** A frozen run whose admission carries `labels`, as `attest exec --run-…` writes it. */
function labeledRun(labels?: RunLabels): string {
  const runDir = writeFrozenRun(scratch(), { facts: true });
  if (labels !== undefined)
    writeRunAdmissionFile(
      join(runDir, ".."),
      captureRunAdmission({
        runId: RUN_ID,
        cwd: runDir,
        startedAt: "2026-09-10T20:00:00.000Z",
        corpusKey: "attest:example/repo:acceptance/features",
        labels,
      }),
    );
  return runDir;
}

async function labelsOf(
  runDir: string,
  options: { labels?: RunLabels; extensions?: Record<string, string> } = {},
) {
  const outDir = scratch();
  const exported = await exportFrozenRun({ runDir, outDir, ...options });
  expect(validatePublicationDocument("run", exported.run)).toBe(true);
  const run = z
    .object({ extensions: extensionsSchema })
    .parse(JSON.parse(readFileSync(join(outDir, "run.json"), "utf8")));
  const {
    "attest.corpus_hash": _hash,
    "attest.git.first_parent": _parent,
    ...rest
  } = run.extensions;
  return rest;
}

describe("parseRunLabels", () => {
  it("foldsTheSpellingsPeopleTypeIntoOneTag", () => {
    expect(parseRunLabels({ tags: ["@Nightly", "nightly", " OFFICIAL "] }).tags).toEqual([
      "nightly",
      "official",
    ]);
  });

  it.each<[string, RunLabels, RegExp]>([
    ["a tag with a space", { tags: ["two words"] }, /run tag/],
    ["a comma-joined list", { tags: ["nightly,official"] }, /run tag/],
    ["an empty tag", { tags: ["@"] }, /run tag/],
    ["a 41-character tag", { tags: ["a".repeat(41)] }, /run tag/],
    ["21 tags", { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, /at most 20 tags/],
    ["a blank title", { title: "  " }, /run title/],
    ["a two-line title", { title: "a\nb" }, /run title/],
    ["a 121-character title", { title: "a".repeat(121) }, /at most 120/],
    ["an upper-case device", { device: "Linux" }, /run device/],
    ["a 129-character device name", { deviceName: "a".repeat(129) }, /at most 128/],
  ])("refuses %s", (_name, labels, message) => {
    expect(() => parseRunLabels(labels)).toThrow(message);
  });

  it("countsCharactersNotUtf16UnitsInATitle", () => {
    expect(parseRunLabels({ title: "🐧".repeat(120) }).title).toHaveLength(240);
  });
});

describe("mergeRunLabels", () => {
  it("addsTagsAndReplacesTheTitle", () => {
    expect(
      mergeRunLabels({ title: "old", tags: ["nightly"] }, { title: "new", tags: ["official"] }),
    ).toEqual({ title: "new", tags: ["nightly", "official"] });
  });

  it("dropsTheOldDevicesNameWhenTheDeviceChanges", () => {
    const admitted = { device: "linux", deviceName: "Omarchy 4.6.0" };
    expect(mergeRunLabels(admitted, { device: "windows" })).toEqual({
      device: "windows",
      tags: [],
    });
    expect(mergeRunLabels(admitted, { device: "linux" }).deviceName).toBe("Omarchy 4.6.0");
  });
});

describe("exporting a labeled run", () => {
  it("writesTheLabelsTheRunWasStartedWith", async () => {
    const runDir = labeledRun({
      title: "Desktop nightly",
      tags: ["official", "nightly"],
      device: "linux",
      deviceName: "Omarchy 4.6.0",
    });
    expect(await labelsOf(runDir)).toEqual({
      "attest.title": "Desktop nightly",
      "attest.tags": ["nightly", "official"],
      "attest.device": "linux",
      "attest.device_name": "Omarchy 4.6.0",
    });
  });

  it("writesNoLabelKeyForAnUnlabeledRun", async () => {
    expect(await labelsOf(labeledRun())).toEqual({});
  });

  it("addsTagsGivenAtExport", async () => {
    expect(
      await labelsOf(labeledRun({ tags: ["nightly"] }), { labels: { tags: ["official"] } }),
    ).toEqual({ "attest.tags": ["nightly", "official"] });
  });

  it("letsACallersDeviceExtensionWinWithoutInheritingTheOtherDevicesName", async () => {
    const runDir = labeledRun({ device: "linux", deviceName: "Omarchy 4.6.0" });
    expect(await labelsOf(runDir, { extensions: { "attest.device": "windows" } })).toEqual({
      "attest.device": "windows",
    });
  });

  it("refusesTagsSmuggledInAsAPlainExtension", async () => {
    await expect(
      labelsOf(labeledRun(), { extensions: { "attest.tags": "nightly" } }),
    ).rejects.toThrow(/attest\.tags/);
  });

  it("refusesOneDeviceForARunThatRecordedItsOwn", async () => {
    await expect(
      exportFrozenRun({
        runDir: writePerDeviceRun(scratch(), ["desktop", "phone"]),
        outDir: scratch(),
        labels: { device: "linux" },
      }),
    ).rejects.toThrow(/attest\.device.*per-device outcomes/);
  });

  it("refusesMoreKeysThanTheServerTakesOnceLabelsAreCounted", async () => {
    const extensions = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, "v"]));
    await expect(
      exportFrozenRun({
        runDir: labeledRun(),
        outDir: scratch(),
        extensions,
        labels: { title: "t", tags: ["nightly"] },
      }),
    ).rejects.toThrow(/at most 32 extension keys/);
  });
});
