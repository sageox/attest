/**
 * Folds the @cucumber/gherkin AST to one entry per scenario. Scenario Outline
 * Examples stay unexpanded; expansion is a downstream concern.
 */

import { readFileSync } from "node:fs";

import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { type GherkinDocument, IdGenerator } from "@cucumber/messages";

export type StepPhase = "given" | "when" | "then";

export interface ParsedStep {
  /** Keyword as written, trimmed ("Given", "And", "*"). */
  keyword: string;
  /**
   * And/But/* inherit the previous concrete phase; a leading conjunction with
   * no predecessor is `given`.
   */
  phase: StepPhase;
  text: string;
  fromBackground: boolean;
}

export interface ParsedExamples {
  name: string;
  /** Merged with the enclosing scenario's tags per Gherkin inheritance. */
  tags: string[];
  /**
   * Tags authored on this Examples block only. The compiler ignores them:
   * exclusion and `--tag` judge the scenario's merged set.
   */
  ownTags: string[];
  header: string[];
  /** Unexpanded: each row is the ordered cell values for `header`. */
  rows: string[][];
}

export interface ParsedScenario {
  /**
   * 0-based document order within the feature. Duplicate names are legal
   * Gherkin, so (index, name) is the identity, never name alone.
   */
  index: number;
  name: string;
  description?: string;
  line?: number;
  /** Feature, rule, then scenario tags, de-duped in that order. */
  tags: string[];
  /** Tags authored on the scenario line itself, nothing inherited. */
  ownTags: string[];
  /**
   * Background steps (feature-level, then rule-level) followed by the
   * scenario's own. Phases resolve across the combined list.
   */
  steps: ParsedStep[];
  isOutline: boolean;
  examples: ParsedExamples[];
  rule?: string;
  /** Index into {@link ParsedFeature.rules}. Rule names may repeat, so the index is the key. */
  ruleIndex?: number;
}

export interface ParsedRule {
  index: number;
  name: string;
  description?: string;
  line?: number;
  /** Tags authored on the Rule line itself. */
  tags: string[];
}

export interface ParsedFeature {
  /** Path as supplied to the parser. */
  path: string;
  name: string;
  description?: string;
  line?: number;
  /** Feature-level tags only. */
  tags: string[];
  rules: ParsedRule[];
  scenarios: ParsedScenario[];
  /** Feature-level plus every rule-level Background block. */
  backgroundCount: number;
}

function newParser(): Parser<GherkinDocument> {
  // Ids are never persisted, so a non-deterministic generator is fine.
  return new Parser(new AstBuilder(IdGenerator.uuid()), new GherkinClassicTokenMatcher());
}

function concretePhase(keywordType: string | undefined): StepPhase | null {
  switch (keywordType) {
    case "Context":
      return "given";
    case "Action":
      return "when";
    case "Outcome":
      return "then";
    default:
      // Conjunction (And/But) and Unknown (*) carry no phase of their own.
      return null;
  }
}

interface RawStep {
  keyword: string;
  keywordType: string | undefined;
  text: string;
  fromBackground: boolean;
}

function resolvePhases(raw: RawStep[]): ParsedStep[] {
  let prev: StepPhase = "given";
  return raw.map((s) => {
    const phase = concretePhase(s.keywordType) ?? prev;
    prev = phase;
    return {
      keyword: s.keyword.trim(),
      phase,
      text: s.text.trim(),
      fromBackground: s.fromBackground,
    };
  });
}

function mergeTags(...groups: readonly (readonly { name: string }[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    for (const t of group) {
      if (!seen.has(t.name)) {
        seen.add(t.name);
        out.push(t.name);
      }
    }
  }
  return out;
}

/** `path` is metadata only, for the returned struct and errors. */
export function parseFeature(source: string, path: string): ParsedFeature {
  let doc: GherkinDocument;
  try {
    doc = newParser().parse(source);
  } catch (err) {
    throw new Error(
      `parse failed for ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const feature = doc.feature;
  if (!feature) {
    // Empty or commented-out file.
    return { path, name: "", tags: [], rules: [], scenarios: [], backgroundCount: 0 };
  }

  const featureTags = feature.tags;
  const featureBackground: RawStep[] = [];
  let backgroundCount = 0;
  const rules: ParsedRule[] = [];
  const scenarios: ParsedScenario[] = [];
  let index = 0;

  const rawFromSteps = (
    steps: readonly {
      keyword: string;
      keywordType?: string;
      text: string;
    }[],
    fromBackground: boolean,
  ): RawStep[] =>
    steps.map((s) => ({
      keyword: s.keyword,
      keywordType: s.keywordType,
      text: s.text,
      fromBackground,
    }));

  // A feature-level Background also applies to scenarios nested under a Rule.
  for (const child of feature.children) {
    if (child.background) {
      backgroundCount++;
      featureBackground.push(...rawFromSteps(child.background.steps, true));
    }
  }

  const addScenario = (
    scenario: NonNullable<(typeof feature.children)[number]["scenario"]>,
    inheritedBackground: RawStep[],
    ruleTags: readonly { name: string }[],
    ruleName: string | undefined,
    ruleIndex: number | undefined,
  ): void => {
    const isOutline = scenario.keyword.trim() === "Scenario Outline";
    const tags = mergeTags(featureTags, ruleTags, scenario.tags);
    const combined = [...inheritedBackground, ...rawFromSteps(scenario.steps, false)];
    const examples: ParsedExamples[] = (scenario.examples ?? []).map((ex) => ({
      name: ex.name,
      tags: mergeTags(featureTags, ruleTags, scenario.tags, ex.tags),
      ownTags: mergeTags(ex.tags),
      header: ex.tableHeader?.cells.map((c) => c.value) ?? [],
      rows: ex.tableBody.map((r) => r.cells.map((c) => c.value)),
    }));
    scenarios.push({
      index: index++,
      name: scenario.name,
      ...(scenario.description.length > 0 ? { description: scenario.description } : {}),
      ...(scenario.location?.line !== undefined ? { line: scenario.location.line } : {}),
      tags,
      ownTags: mergeTags(scenario.tags),
      steps: resolvePhases(combined),
      isOutline,
      examples,
      ...(ruleName ? { rule: ruleName } : {}),
      // Set for every Rule, including one whose empty name sets no `rule`.
      ...(ruleIndex !== undefined ? { ruleIndex } : {}),
    });
  };

  for (const child of feature.children) {
    if (child.scenario) {
      addScenario(child.scenario, featureBackground, [], undefined, undefined);
    } else if (child.rule) {
      const rule = child.rule;
      const ruleIndex = rules.length;
      rules.push({
        index: ruleIndex,
        name: rule.name,
        ...(rule.description.length > 0 ? { description: rule.description } : {}),
        ...(rule.location?.line !== undefined ? { line: rule.location.line } : {}),
        tags: mergeTags(rule.tags),
      });
      const ruleBackground: RawStep[] = [];
      for (const rc of rule.children) {
        if (rc.background) {
          backgroundCount++;
          ruleBackground.push(...rawFromSteps(rc.background.steps, true));
        }
      }
      const inherited = [...featureBackground, ...ruleBackground];
      for (const rc of rule.children) {
        if (rc.scenario) {
          addScenario(rc.scenario, inherited, rule.tags, rule.name, ruleIndex);
        }
      }
    }
  }

  return {
    path,
    name: feature.name,
    ...(feature.description.length > 0 ? { description: feature.description } : {}),
    ...(feature.location?.line !== undefined ? { line: feature.location.line } : {}),
    tags: featureTags.map((t) => t.name),
    rules,
    scenarios,
    backgroundCount,
  };
}

export function parseFeatureFile(path: string): ParsedFeature {
  return parseFeature(readFileSync(path, "utf8"), path);
}
