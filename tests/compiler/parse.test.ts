import { readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseFeatureFile } from "../../src/compiler/index.js";
import { parseFeature } from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FEATURES_ROOT = resolve(HERE, "..", "fixtures", "compiler-corpus", "features");

function walkFeatures(root: string): string[] {
  let out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    if (statSync(full).isDirectory()) out = out.concat(walkFeatures(full));
    else if (name.endsWith(".feature")) out.push(full);
  }
  return out;
}

describe("parseFeature — structure", () => {
  it("preserves authored descriptions, locations and bare Rule metadata", () => {
    const feature = parseFeature(
      "Feature: Recorded corpus\n  Feature prose\n\n  Rule:\n    Rule prose\n\n    Scenario: Retained\n      Scenario prose\n      Given a frozen fact\n",
      "features/root.feature",
    );
    expect(feature.description).toContain("Feature prose");
    expect(feature.line).toBe(1);
    expect(feature.rules[0]).toMatchObject({
      name: "",
      description: expect.stringContaining("Rule prose"),
    });
    expect(feature.scenarios[0]).toMatchObject({
      ruleIndex: 0,
      description: expect.stringContaining("Scenario prose"),
    });
  });

  it("prepends Background steps and resolves And/But phase inheritance", () => {
    const src = `Feature: F
  Background:
    Given a base precondition
    And another base precondition

  Scenario: S
    When she does the thing
    And she does a second thing
    Then it should work
    But it should not break
`;
    const f = parseFeature(src, "inline");
    const s = f.scenarios[0];
    expect(s.steps.map((x) => [x.phase, x.fromBackground, x.text])).toEqual([
      ["given", true, "a base precondition"],
      ["given", true, "another base precondition"],
      ["when", false, "she does the thing"],
      ["when", false, "she does a second thing"],
      ["then", false, "it should work"],
      ["then", false, "it should not break"],
    ]);
    expect(f.backgroundCount).toBe(1);
  });

  it("merges tags feature ∪ rule ∪ scenario per inheritance, de-duped in order", () => {
    const src = `@feat @shared
Feature: F

  @ruletag @shared
  Rule: R

    @scen
    Scenario: S
      Given something
`;
    const f = parseFeature(src, "inline");
    expect(f.tags).toEqual(["@feat", "@shared"]);
    const s = f.scenarios[0];
    expect(s.rule).toBe("R");
    expect(s.tags).toEqual(["@feat", "@shared", "@ruletag", "@scen"]);
  });

  it("keeps Scenario Outline Examples rows UNEXPANDED and marks isOutline", () => {
    const src = `Feature: F

  Scenario Outline: derive <slug>
    Given a name "<name>"
    Then the slug is "<slug>"

    Examples:
      | name       | slug       |
      | Acme Corp  | acme-corp  |
      | Beta LLC   | beta-llc   |
`;
    const f = parseFeature(src, "inline");
    const s = f.scenarios[0];
    expect(s.isOutline).toBe(true);
    expect(f.scenarios).toHaveLength(1);
    expect(s.examples).toHaveLength(1);
    expect(s.examples[0]?.header).toEqual(["name", "slug"]);
    expect(s.examples[0]?.rows).toEqual([
      ["Acme Corp", "acme-corp"],
      ["Beta LLC", "beta-llc"],
    ]);
  });

  it("keys scenarios by (index, name) so duplicate names stay distinct", () => {
    const src = `Feature: F

  Scenario: same name
    Given the first
  Scenario: same name
    Given the second
`;
    const f = parseFeature(src, "inline");
    expect(f.scenarios.map((s) => [s.index, s.name])).toEqual([
      [0, "same name"],
      [1, "same name"],
    ]);
  });

  it("prepends feature Background AND rule Background to a rule-scoped scenario", () => {
    const src = `Feature: F
  Background:
    Given feature-level base

  Rule: R
    Background:
      Given rule-level base

    Scenario: S
      When she acts
`;
    const f = parseFeature(src, "inline");
    expect(f.backgroundCount).toBe(2);
    const s = f.scenarios[0];
    expect(s.steps.map((x) => x.text)).toEqual([
      "feature-level base",
      "rule-level base",
      "she acts",
    ]);
  });

  it("a scenario opening with And inherits the Background's trailing phase", () => {
    const src = `Feature: F
  Background:
    When she primes the state

  Scenario: S
    And she continues priming
    Then it holds
`;
    const f = parseFeature(src, "inline");
    const s = f.scenarios[0];
    expect(s.steps.map((x) => x.phase)).toEqual(["when", "when", "then"]);
  });
});

describe("parseFeature — un-merged tag placement (corpus snapshot facts)", () => {
  const src = `@feat
Feature: F

  @plain
  Scenario: Top level
    Given a step

  @ruletag
  Rule: R

    @scen
    Scenario Outline: Under the rule <n>
      Given a step <n>

      Examples:
        | n |
        | 1 |

      @blocktag @scen
      Examples: Second block
        | n |
        | 2 |

  Rule: R

    Scenario: Under the second rule
      Given a step
`;

  it("recordsOwnTagsSeparatelyFromTheMergedSet_forScenariosRulesAndExamplesBlocks", () => {
    const f = parseFeature(src, "inline");
    expect(f.tags).toEqual(["@feat"]);
    expect(f.scenarios.map((s) => [s.tags, s.ownTags])).toEqual([
      [["@feat", "@plain"], ["@plain"]],
      [["@feat", "@ruletag", "@scen"], ["@scen"]],
      [["@feat"], []],
    ]);
    const outline = f.scenarios[1];
    // `@scen` is repeated on the block and inherited; it appears once in each view.
    expect(outline.examples.map((e) => [e.tags, e.ownTags])).toEqual([
      [["@feat", "@ruletag", "@scen"], []],
      [
        ["@feat", "@ruletag", "@scen", "@blocktag"],
        ["@blocktag", "@scen"],
      ],
    ]);
  });

  it("keysScenariosToTheirRuleByIndex_soSameNamedRulesStayDistinct", () => {
    const f = parseFeature(src, "inline");
    expect(f.rules).toEqual([
      { index: 0, line: 9, name: "R", tags: ["@ruletag"] },
      { index: 1, line: 24, name: "R", tags: [] },
    ]);
    expect(f.scenarios.map((s) => [s.rule, s.ruleIndex])).toEqual([
      [undefined, undefined],
      ["R", 0],
      ["R", 1],
    ]);
  });

  it("aFeatureWithNoRulesHasAnEmptyRoster", () => {
    const f = parseFeature("Feature: F\n  Scenario: S\n    Given a step\n", "inline");
    expect(f.rules).toEqual([]);
    expect(f.scenarios[0].ruleIndex).toBeUndefined();
  });
});

describe("golden parse of the fixture corpus", () => {
  it("parses every fixture feature file with zero failures", () => {
    const files = walkFeatures(FEATURES_ROOT);
    expect(files.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const file of files) {
      try {
        parseFeatureFile(file);
      } catch (err) {
        failures.push(`${file}: ${(err as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("derives positive scenario/step counts from the parse trees", () => {
    const parsed = walkFeatures(FEATURES_ROOT).map(parseFeatureFile);
    const scenarios = parsed.reduce((n, f) => n + f.scenarios.length, 0);
    const steps = parsed.reduce(
      (n, f) => n + f.scenarios.reduce((m, s) => m + s.steps.length, 0),
      0,
    );
    const outlines = parsed.reduce((n, f) => n + f.scenarios.filter((s) => s.isOutline).length, 0);
    expect(scenarios).toBeGreaterThan(0);
    expect(steps).toBeGreaterThan(0);
    expect(outlines).toBeGreaterThan(0);
  });
});
