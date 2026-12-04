import { describe, expect, it } from "vitest";

import { importSpecifiers } from "./source-scan.js";

// Tested directly because scanner faults are silent in the guards that use it:
// a missed edge shape hides a real dependency, and a counted non-edge raises a
// false alarm somewhere else.

const runtimeOnly = { includeTypeOnly: false } as const;
const everything = { includeTypeOnly: true } as const;

describe("importSpecifiers finds every shape of module edge", () => {
  it("findsAStaticImport", () => {
    expect(importSpecifiers(`import { a } from "kept";`, runtimeOnly)).toEqual(["kept"]);
  });

  it("findsASideEffectImport", () => {
    expect(importSpecifiers(`import "kept";`, runtimeOnly)).toEqual(["kept"]);
  });

  it("findsAReExport", () => {
    expect(importSpecifiers(`export { a } from "kept";`, runtimeOnly)).toEqual(["kept"]);
    expect(importSpecifiers(`export * from "kept";`, runtimeOnly)).toEqual(["kept"]);
  });

  it("findsADynamicImport", () => {
    expect(importSpecifiers(`const m = await import("kept");`, runtimeOnly)).toEqual(["kept"]);
  });

  it("findsADynamicImportNestedInsideAFunction", () => {
    const source = `async function load() { return (await import("kept")).x; }`;
    expect(importSpecifiers(source, runtimeOnly)).toEqual(["kept"]);
  });

  it("skipsADynamicImportWhoseSpecifierIsComputed", () => {
    // Reporting the identifier text would invent an edge to a package named
    // `name`.
    const computed = "const m = await import(name);";
    expect(importSpecifiers(computed, runtimeOnly)).toEqual([]);
    expect(importSpecifiers(computed, everything)).toEqual([]);
    const mixed = 'import { a } from "kept";\nconst m = await import(name);';
    expect(importSpecifiers(mixed, runtimeOnly)).toEqual(["kept"]);
    expect(importSpecifiers(mixed, everything)).toEqual(["kept"]);
  });

  it("findsADefaultAndNamespaceImport", () => {
    expect(importSpecifiers(`import d from "kept";`, runtimeOnly)).toEqual(["kept"]);
    expect(importSpecifiers(`import * as ns from "kept";`, runtimeOnly)).toEqual(["kept"]);
  });
});

describe("importSpecifiers counts only edges, never text that looks like one", () => {
  it("ignoresAnImportInsideATemplateLiteral", () => {
    const source = 'const template = `import { x } from "./gone.js";\nexport default x;`;';
    expect(importSpecifiers(source, everything)).toEqual([]);
  });

  it("ignoresAnImportInsideAPlainStringLiteral", () => {
    expect(importSpecifiers(`const s = 'import "gone";';`, everything)).toEqual([]);
  });

  it("ignoresASpecifierQuotedInABlockComment", () => {
    expect(importSpecifiers(`/* see import("./gone.js") */`, everything)).toEqual([]);
  });

  it("ignoresASpecifierOnALineComment", () => {
    expect(importSpecifiers(`// import { x } from "gone";`, everything)).toEqual([]);
  });

  it("ignoresATrailingCommentWithoutLosingTheCodeBeforeIt", () => {
    const source = `import { a } from "kept"; // import { b } from "gone";`;
    expect(importSpecifiers(source, everything)).toEqual(["kept"]);
  });
});

describe("importSpecifiers separates erased specifiers from runtime edges", () => {
  it("dropsAStatementFormTypeImport", () => {
    expect(importSpecifiers(`import type { A } from "gone";`, runtimeOnly)).toEqual([]);
  });

  it("dropsAnInlineTypeOnlyClause", () => {
    expect(importSpecifiers(`import { type A } from "gone";`, runtimeOnly)).toEqual([]);
  });

  it("dropsAMultiBindingClauseWhereEveryBindingIsAType", () => {
    expect(importSpecifiers(`import { type A, type B } from "gone";`, runtimeOnly)).toEqual([]);
  });

  it("dropsATypeOnlyReExport", () => {
    expect(importSpecifiers(`export type { A } from "gone";`, runtimeOnly)).toEqual([]);
    expect(importSpecifiers(`export { type A } from "gone";`, runtimeOnly)).toEqual([]);
  });

  it("keepsAClauseMixingATypeBindingWithAValueBinding", () => {
    expect(importSpecifiers(`import { type A, b } from "kept";`, runtimeOnly)).toEqual(["kept"]);
  });

  it("keepsErasedSpecifiersWhenTypeOnlyIsIncluded", () => {
    expect(importSpecifiers(`import type { A } from "seen";`, everything)).toEqual(["seen"]);
    expect(importSpecifiers(`type T = import("seen").A;`, everything)).toEqual(["seen"]);
  });

  it("dropsATypePositionImportFromTheRuntimeGraph", () => {
    expect(importSpecifiers(`type T = import("gone").A;`, runtimeOnly)).toEqual([]);
  });
});
