import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  type ParamClass,
  type ParamContext,
  classifyParam,
  collectSpecVarRefs,
} from "../../src/compiler/index.js";
import { RESERVED_EXPORT_NAMES } from "../../src/contracts/index.js";
import { extractRunspec } from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS_ROOT = resolve(HERE, "..", "fixtures", "compiler-corpus");

describe("classifyParam — the four named derivations + internal classes", () => {
  const ctx: ParamContext = {
    captures: new Set(["WORKSPACE_NAME", "PERSONA2"]),
    outlineColumns: new Set(["SECTION"]),
    exports: new Set(["WORKSPACE_SLUG"]),
  };

  const runtimeVar = RESERVED_EXPORT_NAMES[0];

  const table: [string, ParamClass][] = [
    ["WORKSPACE_NAME", "capture"],
    ["SECTION", "outline-row"],
    ["WORKSPACE_SLUG", "export"],
    ["EMAIL", "persona-default"],
    ["NAME", "persona-default"],
    [runtimeVar, "runtime"],
    ["EXPECTED_STATE", "judgment"],
  ];

  it.each(table)("%s → %s", (name, expected) => {
    expect(classifyParam(name, ctx)).toBe(expected);
  });
});

describe("collectSpecVarRefs over a real RunSpec v2 fence", () => {
  it("collects body + assertion vars from open-section.md and lands SECTION as outline-row / judgment by context", () => {
    const source = readFileSync(join(CORPUS_ROOT, "business-actions", "open-section.md"), "utf8");
    const spec = extractRunspec(source, "primary", "business-actions/open-section.md");
    const refs = new Set<string>();
    collectSpecVarRefs(spec, refs);
    // The body (`section: $SECTION`) and the assertion expr (`.data.section ==
    // $SECTION`) both reference SECTION — collected once.
    expect([...refs].sort()).toEqual(["SECTION"]);

    expect(
      classifyParam("SECTION", {
        captures: new Set(),
        outlineColumns: new Set(["SECTION"]),
        exports: new Set(),
      }),
    ).toBe("outline-row");
    expect(
      classifyParam("SECTION", {
        captures: new Set(),
        outlineColumns: new Set(),
        exports: new Set(),
      }),
    ).toBe("judgment");
  });

  it("does not collect literal call-address segments as vars", () => {
    const source = readFileSync(
      join(CORPUS_ROOT, "business-actions", "register-account.md"),
      "utf8",
    );
    const spec = extractRunspec(source, "primary", "business-actions/register-account.md");
    const refs = new Set<string>();
    collectSpecVarRefs(spec, refs);
    // The export name (ACCOUNT_ID) is a definition, not a reference.
    expect([...refs].sort()).toEqual(["EMAIL", "NAME", "PASSWORD"]);
  });
});
