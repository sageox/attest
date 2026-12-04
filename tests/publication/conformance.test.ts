import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  type ContractManifest,
  EXPORT_FORMAT_VALIDATORS,
  type JSONObject,
  contractIndexSchema,
  contractManifestSchema,
  contractRoot,
  readContractJSON,
  validatePublicationDocument,
} from "./contract-validation.js";

function contractFilePaths(directory = contractRoot, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix + entry.name;
    return entry.isDirectory()
      ? contractFilePaths(join(directory, entry.name), `${path}/`)
      : path === "contract-manifest.json"
        ? []
        : [path];
  });
}

const EXPORT_FORMAT_KINDS = Object.keys(EXPORT_FORMAT_VALIDATORS);

function manifestPinsEveryFile(manifest: Pick<ContractManifest, "files">): boolean {
  const actual = new Set(contractFilePaths());
  const declared = new Set(manifest.files.map((file) => file.path));
  if ([...actual].some((path) => !declared.has(path))) return false;
  return manifest.files.every(
    (file) =>
      actual.has(file.path) &&
      createHash("sha256")
        .update(readFileSync(join(contractRoot, file.path)))
        .digest("hex") === file.sha256,
  );
}

describe("published Attest contract", () => {
  const index = contractIndexSchema.parse(readContractJSON("testdata/conformance/cases.json"));
  const manifest = contractManifestSchema.parse(readContractJSON("contract-manifest.json"));
  for (const test of index.cases) {
    it(test.name, () => {
      const value = readContractJSON(`testdata/conformance/${test.path}`);
      expect(validatePublicationDocument(test.kind, value)).toBe(test.valid);
    });
  }

  it("pins every contract file by its digest manifest", () => {
    expect(manifestPinsEveryFile(manifest)).toBe(true);
  });

  // The contract here is the export format alone. An update that brings in a
  // schema or a case of any other kind fails here, before it can be committed.
  it("carries the export-format schemas and nothing else", () => {
    const schemas = manifest.files
      .map((file) => file.path)
      .filter((path) => path.startsWith("schema/"));
    expect(schemas).toEqual(
      EXPORT_FORMAT_KINDS.map((kind) => `schema/v1/${kind}.schema.json`).sort(),
    );
    expect(index.cases.filter((test) => !EXPORT_FORMAT_KINDS.includes(test.kind))).toEqual([]);
  });

  it("rejects a manifest that omits a contract file", () => {
    const omitted = manifest.files.filter((file) => file.path !== "schema/v1/run.schema.json");
    expect(omitted.length).toBe(manifest.files.length - 1);
    expect(manifestPinsEveryFile({ files: omitted })).toBe(false);
  });

  it("rejects a pinned file that is missing", () => {
    const lost = { path: "testdata/conformance/valid/run-lost.json", sha256: "0".repeat(64) };
    expect(manifestPinsEveryFile({ files: [...manifest.files, lost] })).toBe(false);
  });

  it("isolates the forbidden steps property in the step-tree fixture", () => {
    const run = readContractJSON("testdata/conformance/invalid/run-step-tree.json");
    const corpus = run.corpus as JSONObject;
    const capability = (corpus.capabilities as JSONObject[])[0];
    const feature = (capability.features as JSONObject[])[0];
    const scenarios = feature.scenarios as JSONObject[];
    const { steps: _steps, ...withoutSteps } = scenarios[0];
    scenarios[0] = withoutSteps;
    expect(validatePublicationDocument("run", run)).toBe(true);
  });
});
