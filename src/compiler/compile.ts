// Selection only: this never generates execution content. Each step's `spec`
// is the unchanged parse of the matched fence, and RunSpec bodies keep their
// `$VAR`s symbolic.
//
// Two failure shapes:
//   - CompileError (hard stop): a corpus defect a human resolves.
//   - Scenario exclusion (recorded in `excluded`): an excluded tag, or a step no
//     alias matches. The rest of the feature compiles.

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { RUN_PLAN_VERSION } from "../contracts/run-plan.js";

import { type PersonaBindStep, bindPersonas, loadPersonaKeysFromFile } from "./bind-persona.js";
import {
  type ParamClass,
  classifyParam,
  collectSpecExportNames,
  collectSpecVarRefs,
} from "./classify.js";
import { splitDeviceClause } from "./devices.js";
import { relPosix } from "./discover.js";
import { type RunSpec, extractRunspec } from "./extract-runspec.js";
import { fingerprintInputs } from "./fingerprint.js";
import {
  type AliasCorpus,
  type AliasEntry,
  type DriverVariant,
  loadAliases,
  matchStepTotal,
} from "./match.js";
import {
  type ParsedFeature,
  type ParsedScenario,
  type ParsedStep,
  type StepPhase,
  parseFeatureFile,
} from "./parse.js";
import {
  ARTIFACT_SCHEMA_VERSION,
  COMPILER_VERSION,
  DEFAULT_CORPUS_DIRS,
  type PlanArtifact,
  type PlanArtifactScenario,
  type PlanArtifactStep,
  makePlanArtifactSchema,
} from "./schema.js";

export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompileError";
  }
}

// The RunPlan contract version a run of this plan expands to; a bump surfaces
// as a stale verdict.
const PLAN_CONTRACT = `v${RUN_PLAN_VERSION}`;

/** Default exclusion tags, matched by exact equality. */
export const DEFAULT_EXCLUDED_TAGS: readonly string[] = ["@pending", "@speculative", "@wip"];

export interface PhaseBucketMap {
  given: DriverVariant;
  when: DriverVariant;
  then: DriverVariant;
}

export const DEFAULT_PHASE_BUCKETS: PhaseBucketMap = {
  given: "fast",
  when: "primary",
  // biome-ignore lint/suspicious/noThenProperty: `then` is the Gherkin phase name (StepPhase), not a Promise `then` — this is a data map, never a thenable.
  then: "verification",
};

export interface CompilePolicy {
  excludedTags: ReadonlySet<string>;
  phaseBuckets: PhaseBucketMap;
  /**
   * Sink for non-fatal compile warnings, so callers need not scrape console
   * output. Defaults to console.warn.
   */
  onWarn?: (message: string) => void;
  /**
   * `fail` rejects an ambiguous match. `warn` records it and picks the first
   * claimant in corpus-walk order. It does not rank across files: the matcher
   * returns AMBIGUOUS so a human resolves it. The pick is deterministic.
   */
  ambiguity: "fail" | "warn";
}

export const DEFAULT_POLICY: CompilePolicy = {
  excludedTags: new Set(DEFAULT_EXCLUDED_TAGS),
  phaseBuckets: DEFAULT_PHASE_BUCKETS,
  ambiguity: "fail",
};

/** The verifier must re-match through the identical map, so it is passed explicitly. */
export function phaseBucket(phase: StepPhase, buckets: PhaseBucketMap): DriverVariant {
  return buckets[phase];
}

const OUTLINE_HEADER = /^[a-z][a-z0-9_]*$/;

interface StepBuild {
  step: PlanArtifactStep;
  /** UPPERCASE capture names this step contributed. */
  captureNames: string[];
}

interface OutlineInfo {
  /** Raw lowercase Examples headers (the `<token>` names). */
  headers: Set<string>;
  /** HEADER_UPPER column keys (the $VAR names). */
  columns: Set<string>;
  /** Rows keyed by raw header, verbatim; null for a plain scenario. */
  rows: PlanArtifactScenario["rows"];
}

/**
 * Headers must be lowercase shell-safe identifiers so the uppercased header is
 * an unambiguous $VAR name.
 */
function outlineInfo(scenario: ParsedScenario): OutlineInfo {
  if (!scenario.isOutline) {
    return { headers: new Set(), columns: new Set(), rows: null };
  }
  const headers = new Set<string>();
  const columns = new Set<string>();
  const rows: Record<string, string>[] = [];
  // Rows are keyed by header name: a duplicate header would overwrite a cell,
  // and differing headers across Examples blocks would yield rows missing
  // required columns. Every block must declare the identical header set.
  let expectedHeaders: Set<string> | undefined;
  for (const block of scenario.examples) {
    const seenInBlock = new Set<string>();
    for (const header of block.header) {
      if (seenInBlock.has(header)) {
        throw new CompileError(
          `Scenario Outline "${scenario.name}": Examples column "${header}" is declared twice in one block — duplicate headers overwrite each other's cells`,
        );
      }
      seenInBlock.add(header);
      if (!OUTLINE_HEADER.test(header)) {
        throw new CompileError(
          `Scenario Outline "${scenario.name}": Examples column "${header}" must match /^[a-z][a-z0-9_]*$/ (lowercase, no spaces/dashes/leading digit)`,
        );
      }
      headers.add(header);
      columns.add(header.toUpperCase());
    }
    if (expectedHeaders === undefined) {
      expectedHeaders = seenInBlock;
    } else if (
      seenInBlock.size !== expectedHeaders.size ||
      [...seenInBlock].some((h) => !expectedHeaders?.has(h))
    ) {
      const want = [...expectedHeaders].sort().join(", ");
      const got = [...seenInBlock].sort().join(", ");
      throw new CompileError(
        `Scenario Outline "${scenario.name}": Examples blocks declare inconsistent ` +
          `columns ({${want}} vs {${got}}) — every block must share one header signature`,
      );
    }
    for (const row of block.rows) {
      const record: Record<string, string> = {};
      block.header.forEach((h, i) => {
        record[h] = row[i] ?? "";
      });
      rows.push(record);
    }
  }
  return { headers, columns, rows };
}

export interface CompileFeatureOptions {
  /** Root containing features/, business-actions/, verifications/, personas.md. */
  acceptanceRoot: string;
  policy?: CompilePolicy;
  /**
   * Persona corpus path relative to `acceptanceRoot`. Defaults to "personas.md".
   * The same path loads the persona keys and is recorded in the fingerprint.
   */
  personas?: string;
}

/** Loads the alias corpus and persona keys itself. Throws CompileError on a corpus defect. */
export function compileFeatureFile(featurePath: string, opts: CompileFeatureOptions): PlanArtifact {
  const parsed = parseFeatureFile(featurePath);
  const corpus = loadAliases(opts.acceptanceRoot);
  const personasRel = opts.personas ?? "personas.md";
  const personaKeys = loadPersonaKeysFromFile(join(opts.acceptanceRoot, personasRel));
  return compileParsedFeature(
    parsed,
    corpus,
    personaKeys,
    opts.acceptanceRoot,
    opts.policy ?? DEFAULT_POLICY,
    personasRel,
  );
}

/** Separated from the file loader so a batch compile shares one corpus load. */
export function compileParsedFeature(
  parsed: ParsedFeature,
  corpus: AliasCorpus,
  personaKeys: Set<string>,
  acceptanceRoot: string,
  policy: CompilePolicy = DEFAULT_POLICY,
  // Must be the file the persona keys were loaded from: it is also a
  // fingerprint input, so a mismatch would let persona edits go undetected by
  // `verify`.
  personasRel = "personas.md",
  // Must be the dirs the corpus was loaded from; otherwise self-validation
  // would reject a relocated corpus's own l2File witnesses.
  corpusDirs: readonly string[] = DEFAULT_CORPUS_DIRS,
): PlanArtifact {
  // POSIX form: this is stamped into the artifact's `feature` field and feeds
  // artifactRelPath's prefix check and the manifest inputs, which use forward
  // slashes on every platform.
  const featureRel = relPosix(acceptanceRoot, parsed.path);

  const excluded: PlanArtifact["excluded"] = [];
  const scenarios: PlanArtifactScenario[] = [];
  const matchedL2: Set<string> = new Set();

  for (const scenario of parsed.scenarios) {
    const tagHit = scenario.tags.find((t) => policy.excludedTags.has(t));
    if (tagHit) {
      excluded.push({
        name: scenario.name,
        index: scenario.index,
        tags: scenario.tags,
        reason: "tag",
      });
      continue;
    }

    const result = compileScenario(
      scenario,
      corpus,
      personaKeys,
      acceptanceRoot,
      policy,
      personasRel,
    );
    if (result.kind === "excluded") {
      excluded.push(result.excluded);
      continue;
    }
    for (const l2 of result.matchedL2) matchedL2.add(l2);
    scenarios.push(result.scenario);
  }

  // Fingerprint inputs: the feature, the matched L2 files (sorted, deduped) and
  // the persona corpus.
  const fingerprintPaths = [featureRel, ...[...matchedL2].sort(), personasRel];

  const artifact: PlanArtifact = {
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    planContract: PLAN_CONTRACT,
    compilerVersion: COMPILER_VERSION,
    feature: featureRel,
    featureName: parsed.name,
    fingerprint: { inputs: fingerprintInputs(acceptanceRoot, fingerprintPaths) },
    excluded,
    scenarios,
  };

  // A schema violation here is a compiler bug, not a source defect.
  const check = makePlanArtifactSchema(corpusDirs).safeParse(artifact);
  if (!check.success) {
    throw new CompileError(
      `compiled artifact for ${featureRel} failed self-validation (compiler bug): ${check.error.issues
        .map((e) => `${e.path.join(".") || "(root)"}: ${e.message}`)
        .join("; ")}`,
    );
  }
  return check.data;
}

type ScenarioOutcome =
  | { kind: "compiled"; scenario: PlanArtifactScenario; matchedL2: string[] }
  | { kind: "excluded"; excluded: PlanArtifact["excluded"][number] };

interface ResolvedMatch {
  entry: AliasEntry;
  params: Record<string, string>;
}

function compileScenario(
  scenario: ParsedScenario,
  corpus: AliasCorpus,
  personaKeys: Set<string>,
  acceptanceRoot: string,
  policy: CompilePolicy,
  // Only names the source in the unknown-persona diagnostic.
  personasRel: string,
): ScenarioOutcome {
  const builds: StepBuild[] = [];
  const bindSteps: PersonaBindStep[] = [];
  const matchedL2 = new Set<string>();

  const outline = outlineInfo(scenario);

  // Per step, the device its "on <Persona>'s <device>" phrase names (D9).
  const clauses: (ReturnType<typeof splitDeviceClause> | undefined)[] = [];

  for (const step of scenario.steps) {
    // Stripped before matching and binding: aliases and the actor scan must not
    // see the phrase, or "Riley ... on Sam's phone" would bind to Sam. The
    // artifact keeps the authored text.
    const clause = splitDeviceClause(step.text);
    clauses.push(clause);
    const matchText = clause?.text ?? step.text;
    const outcome = matchStepTotal(matchText, phaseBucket(step.phase, policy.phaseBuckets), corpus);

    let resolved: ResolvedMatch;
    if (outcome.outcome === "ambiguous") {
      const files = [...new Set(outcome.claimants.map((c) => c.file))]
        .map((f) => relative(acceptanceRoot, f))
        .sort();
      if (policy.ambiguity === "fail") {
        throw new CompileError(
          `AMBIGUOUS step "${step.text}" in scenario "${scenario.name}": claimed by ${files.join(" vs ")} — one phrase must lead to one behavior; remove or reword the matching alias (the \`aliases:\` front matter) in all but one of these files`,
        );
      }
      // See CompilePolicy.ambiguity for why the first claimant wins.
      resolved = resolveAmbiguityFirst(matchText, outcome.claimants);
      (policy.onWarn ?? console.warn)(
        `attest(compile): AMBIGUOUS step "${step.text}" in scenario "${scenario.name}" claimed by ${files.join(" vs ")}; ambiguity:warn picked ${relative(acceptanceRoot, resolved.entry.file)} (first in corpus-walk order) — remove or reword the matching alias (the \`aliases:\` front matter) in all but one of these files to silence this`,
      );
    } else if (outcome.outcome === "unmatched") {
      // The rest of the feature still compiles.
      return {
        kind: "excluded",
        excluded: {
          name: scenario.name,
          index: scenario.index,
          tags: scenario.tags,
          reason: "unmatched-step",
          stepText: step.text,
        },
      };
    } else {
      resolved = { entry: outcome.entry, params: outcome.params };
    }

    const build = buildStep(step, resolved, acceptanceRoot, outline.headers);
    matchedL2.add(build.step.source.l2File);
    builds.push(build);
    bindSteps.push({
      capturedPersona: resolved.params.persona,
      stepText: matchText,
    });
  }

  const { actors } = bindPersonas(bindSteps, personaKeys, personasRel);
  builds.forEach((b, i) => {
    b.step.persona = actors[i];
    const clause = clauses[i];
    if (clause === undefined) return;
    if (clause.persona !== undefined && clause.persona !== actors[i]) {
      throw new CompileError(
        `step "${scenario.steps[i]?.text}" in scenario "${scenario.name}" names ${clause.persona}'s ${clause.device}, but the step's actor is ${actors[i]}: a step can only use its own actor's device`,
      );
    }
    b.step.device = clause.device;
  });

  const inputs = assembleInputs(scenario, builds, outline.columns);

  return {
    kind: "compiled",
    matchedL2: [...matchedL2],
    scenario: {
      name: scenario.name,
      index: scenario.index,
      rule: scenario.rule ?? null,
      tags: scenario.tags,
      inputs,
      rows: outline.rows,
      steps: builds.map((b) => b.step),
    },
  };
}

/**
 * Claimants arrive in sorted-corpus order, so `claimants[0]` is a deterministic
 * pick. See CompilePolicy.ambiguity.
 */
function resolveAmbiguityFirst(stepText: string, claimants: AliasEntry[]): ResolvedMatch {
  const entry = claimants[0];
  const m = entry.regex.exec(stepText.trim());
  const params: Record<string, string> = {};
  entry.placeholders.forEach((name, i) => {
    params[name] = m?.[i + 1] ?? "";
  });
  return { entry, params };
}

/** An Outline placeholder token, e.g. `<page>` — captured verbatim in an outline step. */
const OUTLINE_TOKEN = /^<([a-z][a-z0-9_]*)>$/;

function buildStep(
  step: ParsedStep,
  resolved: ResolvedMatch,
  acceptanceRoot: string,
  outlineHeaders: Set<string>,
): StepBuild {
  const entry = resolved.entry;
  // POSIX form: `source.l2File` is validated against forward-slash corpus dir
  // prefixes.
  const l2File = relPosix(acceptanceRoot, entry.file);

  let spec: RunSpec;
  try {
    spec = extractRunspec(readFileSync(entry.file, "utf8"), entry.bucket, l2File);
  } catch (err) {
    throw new CompileError(
      `step "${step.text}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // The {persona} capture becomes step.persona, never a substitution param.
  const params: Record<string, string> = {};
  const captureNames: string[] = [];
  for (const [name, value] of Object.entries(resolved.params)) {
    if (name === "persona") continue;
    const key = name.toUpperCase();
    // An Outline step's placeholder captures the literal `<column>` token. The
    // Examples row supplies the real value at expand time, so it is an
    // outline-row input, not a compile-time capture.
    const token = OUTLINE_TOKEN.exec(value);
    if (token && outlineHeaders.has(token[1])) continue;
    params[key] = value;
    captureNames.push(key);
  }

  const artifactStep: PlanArtifactStep = {
    phase: step.phase,
    stepText: step.text,
    persona: "", // filled by bindPersonas after the whole scenario matches
    source: {
      l2File,
      variant: entry.bucket,
      alias: entry.template,
    },
    spec,
    ...(captureNames.length > 0 ? { params } : {}),
  };
  return { step: artifactStep, captureNames };
}

function assembleInputs(
  scenario: ParsedScenario,
  builds: StepBuild[],
  outlineColumns: Set<string>,
): PlanArtifactScenario["inputs"] {
  const captureOwner = new Map<string, string>();
  for (const b of builds) {
    for (const name of b.captureNames) {
      if (!captureOwner.has(name)) captureOwner.set(name, b.step.stepText);
    }
  }

  // A capture and an Examples column sharing a name has no defined winner:
  // reject rather than pick.
  for (const col of outlineColumns) {
    if (captureOwner.has(col)) {
      throw new CompileError(
        `Scenario "${scenario.name}": capture "${col}" (from step "${captureOwner.get(col)}") collides with Examples column "${col}" — the capture-vs-row winner is ambiguous; rename one (§3.3)`,
      );
    }
  }

  return [
    ...[...captureOwner.keys()].map((name) => ({
      name,
      source: "capture" as const,
      required: true,
    })),
    ...[...outlineColumns].map((name) => ({
      name,
      source: "outline-row" as const,
      required: true,
    })),
    // Code-unit compare, NOT localeCompare: collation varies by host locale/ICU
    // build, and this order feeds byte-deterministic artifacts.
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Name → class for every `$VAR` a compiled scenario references. `caller` is never produced here. */
export function classifyScenarioParams(scenario: PlanArtifactScenario): Map<string, ParamClass> {
  const captures = new Set<string>();
  const outlineColumns = new Set<string>();
  const exports = new Set<string>();
  const refs = new Set<string>();

  for (const input of scenario.inputs) {
    if (input.source === "capture") captures.add(input.name);
    else if (input.source === "outline-row") outlineColumns.add(input.name);
  }
  for (const step of scenario.steps) {
    collectSpecExportNames(step.spec, exports);
    collectSpecVarRefs(step.spec, refs);
  }

  const out = new Map<string, ParamClass>();
  for (const name of refs) {
    out.set(name, classifyParam(name, { captures, outlineColumns, exports }));
  }
  return out;
}
