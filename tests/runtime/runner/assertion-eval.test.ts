import { describe, expect, it } from "vitest";
import {
  evaluateComparison,
  parseComparisonAssertion,
  resolveExport,
  substituteAssertionExpr,
  substituteBody,
} from "../../../src/index.js";
import type { JsonValue } from "../../../src/index.js";
import { AssertionParseError, SubstitutionError, deepEqual } from "../../../src/runtime/index.js";

const ENV: JsonValue = {
  version: 1,
  status: "completed",
  data: {
    signedIn: true,
    teamName: "Acme",
    count: 3,
    missing: null,
    items: [{ id: "a1" }, { id: "b2" }],
    nested: { deep: { value: "found" } },
  },
  diagnostics: [],
};

describe("parse + evaluate the bounded assertion grammar", () => {
  it("evaluatesEqualityAcrossLiteralKinds: string, number, bool, null", () => {
    for (const [expr, ok] of [
      ['.data.teamName == "Acme"', true],
      ['.data.teamName == "Other"', false],
      [".data.count == 3", true],
      [".data.count == 4", false],
      [".data.signedIn == true", true],
      [".data.signedIn == false", false],
      [".data.missing == null", true],
      ['.status == "completed"', true],
    ] as const) {
      const result = evaluateComparison(ENV, parseComparisonAssertion(expr));
      expect(result.ok, expr).toBe(ok);
    }
  });

  it("evaluatesInequality: != is the negation of deep-equality", () => {
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.teamName != "Other"')).ok).toBe(
      true,
    );
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.teamName != "Acme"')).ok).toBe(
      false,
    );
  });

  it("addressesArrayIndices: the selector admits [n] array indices", () => {
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.items[0].id == "a1"')).ok).toBe(
      true,
    );
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.items[1].id == "b2"')).ok).toBe(
      true,
    );
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.items[9].id == "x"')).ok).toBe(
      false,
    );
  });

  it("addressesDeepNesting", () => {
    expect(
      evaluateComparison(ENV, parseComparisonAssertion('.data.nested.deep.value == "found"')).ok,
    ).toBe(true);
  });

  it("missingPathReadsUndefinedAndFailsEquality, passesInequality", () => {
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.absent == "x"')).ok).toBe(false);
    expect(evaluateComparison(ENV, parseComparisonAssertion('.data.absent != "x"')).ok).toBe(true);
  });

  it("readsOwnPropertiesOnly: a prototype walk cannot reach Object.prototype", () => {
    // Without the own-property guard, `.data.constructor.name` resolves to the
    // string "Object" and this equality passes. A `.data.constructor == null`
    // form gives the same verdict with or without the guard, so it would not
    // exercise it.
    expect(
      evaluateComparison(ENV, parseComparisonAssertion('.data.constructor.name == "Object"')).ok,
    ).toBe(false);
  });

  it("rejectsUnsupportedGrammarForms", () => {
    for (const bad of [
      '.data.x | contains("y")',
      ".data.x > 3",
      "data.x == 1",
      ".data.x ==",
      ".data.x == [1,2]",
    ]) {
      expect(() => parseComparisonAssertion(bad), bad).toThrowError(AssertionParseError);
    }
  });

  it("readsANestedArrayScalarViaSelector: an [n] index yields the exact element", () => {
    const env: JsonValue = { data: { items: [1, 2, 3] } };
    expect(evaluateComparison(env, parseComparisonAssertion(".data.items[2] == 3")).ok).toBe(true);
  });
});

// deepEqual's array/object recursion is unreachable through the scalar-only
// grammar, so it is tested directly on nested inputs.
describe("deepEqual (the ported structural-equality core, nested inputs)", () => {
  it("comparesNestedArraysElementwise", () => {
    expect(deepEqual([1, [2, 3]], [1, [2, 3]])).toBe(true);
    expect(deepEqual([1, [2, 3]], [1, [2, 4]])).toBe(false);
    expect(deepEqual([1, 2], [1, 2, 3])).toBe(false);
  });
  it("comparesNestedObjectsKeywise", () => {
    expect(deepEqual({ a: { b: 1 } }, { a: { b: 1 } })).toBe(true);
    expect(deepEqual({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
    expect(deepEqual({ a: 1 }, { a: 1, c: 2 })).toBe(false);
    expect(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });
  it("distinguishesArrayFromObjectOfSameShape", () => {
    expect(deepEqual([1], { 0: 1 } as unknown as JsonValue)).toBe(false);
  });
});

describe("substituteBody (whole-string $UPPER leaves; keys never substituted)", () => {
  it("replacesAWholeStringPlaceholderLeafWithTheBoundValue", () => {
    const out = substituteBody(
      { url: "$INVITE_URL", note: "static" },
      {
        INVITE_URL: "https://x/invite/abc",
      },
    );
    expect(out).toEqual({ url: "https://x/invite/abc", note: "static" });
  });
  it("leavesNonPlaceholderStringsAndNestedShapeIntact", () => {
    const out = substituteBody({ a: ["x", "$V"], b: { c: "$V" } }, { V: "1" });
    expect(out).toEqual({ a: ["x", "1"], b: { c: "1" } });
  });
  it("neverSubstitutesObjectKeys: an object keyed by a placeholder-looking string stays literal", () => {
    const out = substituteBody({ $KEY: "v" } as unknown as JsonValue, { KEY: "hacked" });
    expect(out).toEqual({ $KEY: "v" });
  });
  it("throwsSubstitutionErrorOnAnUnboundWholeStringPlaceholder", () => {
    expect(() => substituteBody({ x: "$UNBOUND" }, {})).toThrowError(SubstitutionError);
  });
});

describe("substituteAssertionExpr (tail literal slot)", () => {
  it("jsonQuotesTheSubstitutedValueIntoAStringLiteral", () => {
    expect(substituteAssertionExpr(".data.name == $NAME", { NAME: "Acme Inc" })).toBe(
      '.data.name == "Acme Inc"',
    );
  });
  it("doesNotMangleAValueContainingDollarSigns (function-replacement, not string-replacement)", () => {
    // A `$1`-shaped value would be reinterpreted by String.replace's special
    // patterns if a replacement string were used; the function form is verbatim.
    const out = substituteAssertionExpr(".data.pw == $PW", { PW: "a$1$&b" });
    expect(out).toBe('.data.pw == "a$1$&b"');
    const parsed = parseComparisonAssertion(out);
    expect(parsed.value).toBe("a$1$&b");
  });
  it("rawSubstitutesNumericBooleanNullSoExportsRoundTripAsScalars", () => {
    // Exports are stringified scalars (resolveExport), so 42 arrives as "42".
    // Substituted JSON-quoted, a numeric export could never equal a numeric
    // field; raw substitution re-parses `$COUNT` as the number 42.
    for (const [value, wantExpr, wantValue] of [
      ["42", ".data.count == 42", 42],
      ["3.14", ".data.ratio == 3.14", 3.14],
      ["-7", ".data.delta == -7", -7],
      ["true", ".data.flag == true", true],
      ["false", ".data.flag == false", false],
      ["null", ".data.slot == null", null],
    ] as const) {
      const selector = wantExpr.split(" ")[0];
      const out = substituteAssertionExpr(`${selector} == $V`, { V: value });
      expect(out).toBe(wantExpr);
      expect(parseComparisonAssertion(out).value).toBe(wantValue);
    }
    const env: JsonValue = { data: { count: 42 } };
    const expr = substituteAssertionExpr(".data.count == $COUNT", { COUNT: "42" });
    expect(evaluateComparison(env, parseComparisonAssertion(expr)).ok).toBe(true);
  });
  it("stillJsonQuotesNonScalarShapedValues", () => {
    expect(substituteAssertionExpr(".data.id == $ID", { ID: "007-abc" })).toBe(
      '.data.id == "007-abc"',
    );
    expect(substituteAssertionExpr(".data.name == $N", { N: "42 things" })).toBe(
      '.data.name == "42 things"',
    );
  });
  it("throwsSubstitutionErrorWhenTheTailVarIsUnbound", () => {
    expect(() => substituteAssertionExpr(".data.x == $MISSING", {})).toThrowError(
      SubstitutionError,
    );
  });
});

describe("resolveExport (scalar-only, jq -r raw output)", () => {
  it("returnsStringForScalarPaths", () => {
    expect(resolveExport(ENV, ".data.teamName")).toBe("Acme");
    expect(resolveExport(ENV, ".data.count")).toBe("3");
    expect(resolveExport(ENV, ".data.signedIn")).toBe("true");
  });
  it("returnsNullForNonScalarOrMissingPaths", () => {
    expect(resolveExport(ENV, ".data.items")).toBeNull();
    expect(resolveExport(ENV, ".data.nested")).toBeNull();
    expect(resolveExport(ENV, ".data.absent")).toBeNull();
    expect(resolveExport(ENV, ".data.missing")).toBeNull();
  });
});
