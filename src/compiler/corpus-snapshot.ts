/**
 * Builds `<runDir>/corpus-snapshot.json` (shape and rationale in
 * contracts/corpus-snapshot.ts).
 *
 * Status is decided by (index, name) lookup against the artifact, never by name
 * alone (duplicate names are legal Gherkin) and never by re-matching steps (a
 * second compiler whose verdicts could drift). The excluded-tag set is
 * recomputed as `tags.merged ∩ config.compiler.excludedTags` because the
 * artifact records only that a tag hit, not which one.
 */

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AttestConfig } from "../app/config.js";
import {
  CORPUS_SNAPSHOT_VERSION,
  type CorpusSnapshot,
  type CorpusSnapshotFeature,
  type CorpusSnapshotScenario,
  type CorpusSnapshotScenarioStatus,
  parseCorpusSnapshot,
} from "../contracts/corpus-snapshot.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import { FORBIDDEN_JSON_KEYS } from "../contracts/json.js";
import type { ContentHash } from "../contracts/selection-manifest.js";

import { artifactRelPath } from "./compile-corpus.js";
import { corpusDirsFromConfig, relPosix, walkByExt } from "./discover.js";
import { type CorpusArtifact, scenarioInstanceIdFor, substituteHeaders } from "./expand.js";
import { type ParsedFeature, type ParsedScenario, parseFeature } from "./parse.js";
import { ARTIFACT_SCHEMA_VERSION, COMPILER_VERSION, type PlanArtifact } from "./schema.js";
import { canonOpaque } from "./serialize.js";

/** The run-independent half of a snapshot: everything but the run's identity. */
export interface CorpusTree {
  compiler: CorpusSnapshot["compiler"];
  features: CorpusSnapshot["features"];
  diagnostics: Diagnostic[];
}

export interface CollectCorpusTreeOptions {
  config: AttestConfig;
  /** Every readable compiled artifact, keyed by `artifact.feature` ({@link artifactsByFeature}). */
  artifacts: ReadonlyMap<string, PlanArtifact>;
  /** Artifacts that exist but could not be read or parsed: artifact rel path → detail. */
  unreadableArtifacts?: ReadonlyMap<string, string>;
}

export function artifactsByFeature(corpus: readonly CorpusArtifact[]): Map<string, PlanArtifact> {
  return new Map(corpus.map(({ artifact }) => [artifact.feature, artifact]));
}

type ScenarioTree = CorpusSnapshotScenario;
type ExampleRow = ScenarioTree["rows"][number];

interface ParsedRow {
  examplesIndex: number;
  values: Record<string, string>;
}

/**
 * Flattens Examples blocks exactly as compile.ts outlineInfo does, so the
 * global row index (the `-r<n>` of every instance id) is the compiler's. One
 * deliberate divergence: a column the JSON contract cannot carry as a record
 * key (empty, or a name such as `__proto__`) is dropped with a diagnostic.
 * Only a pending outline can reach this, and refusing the whole snapshot for
 * one column would abort the run it describes.
 */
function parsedRows(
  scenario: ParsedScenario,
  feature: string,
  diagnostics: Diagnostic[],
): ParsedRow[] {
  const rows: ParsedRow[] = [];
  const reported = new Set<string>();
  scenario.examples.forEach((block, examplesIndex) => {
    const keep = block.header.map((h) => {
      const ok = h !== "" && !FORBIDDEN_JSON_KEYS.has(h);
      if (!ok && !reported.has(h)) {
        reported.add(h);
        diagnostics.push({
          severity: "warning",
          code: "attest.corpus-snapshot.examples-column-unrepresentable",
          message: `${feature}: Scenario Outline "${scenario.name}" (index ${scenario.index}) has an Examples column ${JSON.stringify(h)} the snapshot cannot carry as a record key; its cells are omitted from rows[].values`,
          detail: { feature, scenario: scenario.index, header: h },
        });
      }
      return ok;
    });
    for (const row of block.rows) {
      const values: Record<string, string> = {};
      block.header.forEach((h, i) => {
        if (keep[i]) values[h] = row[i] ?? "";
      });
      rows.push({ examplesIndex, values });
    }
  });
  return rows;
}

function scenarioTree(
  parsed: ParsedScenario,
  feature: string,
  rules: ParsedFeature["rules"],
  artifact: PlanArtifact | undefined,
  planStatus: CorpusSnapshotFeature["plan"]["status"],
  excludedTags: ReadonlySet<string>,
  diagnostics: Diagnostic[],
): ScenarioTree {
  const key = { name: parsed.name, index: parsed.index };
  const compiled = artifact?.scenarios.find((s) => s.index === key.index && s.name === key.name);
  const excluded = artifact?.excluded.find((e) => e.index === key.index && e.name === key.name);

  let status: CorpusSnapshotScenarioStatus;
  if (artifact === undefined) {
    status = {
      kind: "no-compiled-plan",
      reason: planStatus === "unreadable" ? "artifact-unreadable" : "artifact-missing",
    };
  } else if (compiled !== undefined) {
    status = { kind: "compiled" };
  } else if (excluded?.reason === "tag") {
    const hits = parsed.tags.filter((t) => excludedTags.has(t));
    if (hits.length === 0) {
      // The config changed since the compile; reachable only with the gate off.
      diagnostics.push({
        severity: "warning",
        code: "attest.corpus-snapshot.excluded-tag-not-configured",
        message: `${feature}: "${parsed.name}" (index ${parsed.index}) was excluded by a tag when compiled, but none of its tags is in compiler.excludedTags now — the compiled plan predates the current config`,
        detail: { feature, scenario: parsed.index, tags: parsed.tags },
      });
    }
    status = { kind: "excluded-tag", excludedTags: hits };
  } else if (excluded?.reason === "unmatched-step") {
    // The artifact schema's refinement guarantees the stepText for this
    // reason; the fallback only keeps the type honest.
    status = { kind: "unmatched-step", stepText: excluded.stepText ?? "(step text not recorded)" };
  } else {
    diagnostics.push({
      severity: "warning",
      code: "attest.corpus-snapshot.scenario-not-in-artifact",
      message: `${feature}: "${parsed.name}" (index ${parsed.index}) is in the feature file but neither compiled nor excluded in its artifact — the compiled plan predates this scenario`,
      detail: { feature, scenario: parsed.index },
    });
    status = { kind: "no-compiled-plan", reason: "not-in-artifact" };
  }

  // The Rule name comes from the roster, not `parsed.rule`: the parser sets
  // `rule` only for a named Rule, but a bare `Rule:` still has a roster index,
  // and the contract pairs the two.
  const ruleIndex = parsed.ruleIndex ?? null;
  const base = {
    index: parsed.index,
    name: parsed.name,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    rule: ruleIndex === null ? null : (rules[ruleIndex]?.name ?? null),
    ruleIndex,
    tags: { own: parsed.ownTags, merged: parsed.tags },
    stepCount: parsed.steps.length,
    status,
  };

  if (!parsed.isOutline) {
    if (compiled?.rows) {
      diagnostics.push(
        rowsDrift(feature, parsed, "the compiled plan carries Examples rows for a plain scenario"),
      );
    }
    return {
      ...base,
      kind: "scenario",
      scenarioInstanceId: scenarioInstanceIdFor(feature, key, null),
      examples: [],
      rows: [],
    };
  }

  const examples = parsed.examples.map((block, index) => ({
    index,
    name: block.name,
    tags: block.ownTags,
    header: block.header,
    rowCount: block.rows.length,
  }));
  for (const block of examples) {
    if (block.tags.length > 0) {
      diagnostics.push({
        severity: "info",
        code: "attest.corpus-snapshot.examples-tags-ignored",
        message: `${feature}: Examples block ${block.index} of "${parsed.name}" (index ${parsed.index}) is tagged ${block.tags.join(" ")}; the compiler judges the scenario's merged tags only, so every row of this block compiles regardless`,
        detail: { feature, scenario: parsed.index, examples: block.index, tags: block.tags },
      });
    }
  }

  const fromParse = parsedRows(parsed, feature, diagnostics);
  // A compiled outline's rows are the artifact's: the runner dispatches those,
  // so the instance ids here match the report's. When artifact and parse differ
  // the artifact still wins.
  let records: { examplesIndex: number; values: Record<string, string> }[] = fromParse;
  if (compiled !== undefined) {
    if (compiled.rows === null) {
      diagnostics.push(
        rowsDrift(
          feature,
          parsed,
          "the compiled plan carries no Examples rows for a Scenario Outline",
        ),
      );
    } else {
      const same =
        JSON.stringify(canonOpaque(compiled.rows)) ===
        JSON.stringify(canonOpaque(fromParse.map((r) => r.values)));
      if (!same) {
        diagnostics.push(
          rowsDrift(
            feature,
            parsed,
            `the compiled plan's ${compiled.rows.length} Examples row(s) differ from the ${fromParse.length} in the feature file`,
          ),
        );
      }
      // No Examples block at all in the file means no block to attribute a
      // row to; the drift diagnostic above is the record, and rows stay empty.
      records =
        examples.length === 0
          ? []
          : compiled.rows.map((values, k) => ({
              examplesIndex: fromParse[k]?.examplesIndex ?? examples.length - 1,
              values,
            }));
    }
  }

  const rows: ExampleRow[] = records.map(({ examplesIndex, values }, rowIndex) => {
    const canon = canonOpaque(values) as Record<string, string>;
    return {
      rowIndex,
      examplesIndex,
      scenarioInstanceId: scenarioInstanceIdFor(feature, key, rowIndex),
      name: substituteHeaders(parsed.name, canon),
      values: canon,
    };
  });

  return { ...base, kind: "outline", scenarioInstanceId: null, examples, rows };
}

function rowsDrift(feature: string, parsed: ParsedScenario, what: string): Diagnostic {
  return {
    severity: "warning",
    code: "attest.corpus-snapshot.rows-drift",
    message: `${feature}: "${parsed.name}" (index ${parsed.index}): ${what} — the compiled plan predates the feature file`,
    detail: { feature, scenario: parsed.index },
  };
}

function featureTree(
  abs: string,
  opts: CollectCorpusTreeOptions,
  dirs: { featuresDir: string; compiledRoot: string },
  excludedTags: ReadonlySet<string>,
  diagnostics: Diagnostic[],
): CorpusSnapshotFeature {
  const acceptanceRoot = fileURLToPath(opts.config.project.acceptanceRoot);
  const path = relPosix(acceptanceRoot, abs);
  const inner = path.slice(dirs.featuresDir.length + 1);
  const slash = inner.indexOf("/");
  const capability = slash === -1 ? "" : inner.slice(0, slash);
  const planPath = artifactRelPath(path, dirs.featuresDir, dirs.compiledRoot);
  const artifact = opts.artifacts.get(path);
  const unreadable = opts.unreadableArtifacts?.get(planPath);
  const plan: CorpusSnapshotFeature["plan"] =
    artifact !== undefined
      ? { status: "present", path: planPath }
      : unreadable !== undefined
        ? { status: "unreadable", path: planPath, detail: unreadable }
        : { status: "missing", path: planPath };
  // A file without a `Feature:` title, or one that will not parse, never
  // compiled, but the snapshot is a census of the corpus, so it is still a node.
  const fallbackTitle = basename(path, ".feature") || path;

  // Parsed with the relative path, not parseFeatureFile(abs): the parser names
  // the file in its error, and that message lands in a document that must carry
  // no machine-local path.
  let parsed: ParsedFeature;
  try {
    let source: string;
    try {
      source = readFileSync(abs, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
      throw new Error(`${path}: the feature file could not be read (${code})`);
    }
    parsed = parseFeature(source, path);
  } catch (err) {
    diagnostics.push({
      severity: "error",
      code: "attest.corpus-snapshot.feature-parse-failed",
      message: err instanceof Error ? err.message : String(err),
      detail: { feature: path },
    });
    return {
      path,
      capability,
      title: fallbackTitle,
      titleSource: "basename",
      tags: [],
      rules: [],
      plan,
      scenarios: [],
    };
  }

  const titleSource = parsed.name === "" ? "basename" : "authored";
  if (titleSource === "basename") {
    diagnostics.push({
      severity: "warning",
      code: "attest.corpus-snapshot.feature-title-missing",
      message: `${path}: the Feature: line has no title; the snapshot names it by its file name`,
      detail: { feature: path },
    });
  }

  const seenNames = new Map<string, number>();
  const scenarios = parsed.scenarios.map((scenario) => {
    const prior = seenNames.get(scenario.name);
    if (prior !== undefined) {
      diagnostics.push({
        severity: "info",
        code: "attest.corpus-snapshot.duplicate-scenario-name",
        message: `${path}: "${scenario.name}" is declared at index ${prior} and again at index ${scenario.index}; consumers must key on scenarioInstanceId, never on the name`,
        detail: { feature: path, name: scenario.name, indices: [prior, scenario.index] },
      });
    } else {
      seenNames.set(scenario.name, scenario.index);
    }
    return scenarioTree(
      scenario,
      path,
      parsed.rules,
      artifact,
      plan.status,
      excludedTags,
      diagnostics,
    );
  });

  return {
    path,
    capability,
    title: titleSource === "authored" ? parsed.name : fallbackTitle,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    titleSource,
    tags: parsed.tags,
    rules: parsed.rules.map((rule) => ({
      index: rule.index,
      name: rule.name,
      ...(rule.description !== undefined ? { description: rule.description } : {}),
      ...(rule.line !== undefined ? { line: rule.line } : {}),
      tags: rule.tags,
    })),
    plan,
    scenarios,
  };
}

/**
 * Deterministic for a given corpus. A feature that will not parse is a node
 * with an error diagnostic, not a throw: a census that aborts on one bad file
 * describes nothing.
 */
export function collectCorpusTree(opts: CollectCorpusTreeOptions): CorpusTree {
  const acceptanceRoot = fileURLToPath(opts.config.project.acceptanceRoot);
  const dirs = corpusDirsFromConfig(opts.config);
  const layout = { featuresDir: dirs.featuresDir, compiledRoot: opts.config.project.compiledRoot };
  const excludedTags = new Set(opts.config.compiler.excludedTags);
  const diagnostics: Diagnostic[] = [];

  const features = walkByExt(join(acceptanceRoot, dirs.featuresDir), ".feature").map((abs) =>
    featureTree(abs, opts, layout, excludedTags, diagnostics),
  );

  // emitCorpus prunes these, so one survives only with the gate off. Recorded
  // because a dispatch would still run it.
  const present = new Set(features.map((f) => f.path));
  for (const feature of [...opts.artifacts.keys()].sort()) {
    if (!present.has(feature)) {
      diagnostics.push({
        severity: "warning",
        code: "attest.corpus-snapshot.orphan-artifact",
        message: `a compiled plan exists for "${feature}" but no such feature file does — recompile to prune it`,
        detail: { feature },
      });
    }
  }

  return {
    compiler: {
      compilerVersion: String(COMPILER_VERSION),
      artifactSchemaVersion: ARTIFACT_SCHEMA_VERSION,
      excludedTags: [...opts.config.compiler.excludedTags].sort(),
      featuresDir: dirs.featuresDir,
      compiledRoot: opts.config.project.compiledRoot,
    },
    features,
    diagnostics,
  };
}

export interface CorpusSnapshotRun {
  runId: string;
  /** `RunReport.engine.corpusHash` — the SAME value, so the two files cross-check. */
  corpusHash: ContentHash | null;
  selection: {
    features: readonly string[];
    tags: readonly string[];
    scenarios: readonly string[];
  };
}

/** Throws on a failed contract parse: that is a builder bug, not a document to persist. */
export function assembleCorpusSnapshot(tree: CorpusTree, run: CorpusSnapshotRun): CorpusSnapshot {
  const doc = {
    version: CORPUS_SNAPSHOT_VERSION,
    runId: run.runId,
    corpusHash: run.corpusHash,
    compiler: tree.compiler,
    selection: {
      features: [...run.selection.features].sort(),
      tags: [...run.selection.tags],
      scenarios: [...run.selection.scenarios],
    },
    features: tree.features,
    diagnostics: tree.diagnostics,
  };
  try {
    return parseCorpusSnapshot(doc);
  } catch (err) {
    throw new Error(
      `corpus snapshot failed self-validation (builder bug): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
