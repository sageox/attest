// One RunPlan per compiled step, because a RunPlan's `spec` provenance names
// the single RunSpec it instantiates.
//
// Runtime-only values (credentials, run ids, base URLs: anything in
// `opts.vars`) exist only in the in-memory RunPlans this module returns.
// Expansion never writes, so nothing under compiledRoot can carry one.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FixtureMetadata } from "../contracts/session-fixture.js";

import type { AttestConfig, WarmupPlan } from "../app/config.js";
import type { ResolvedDriver } from "../app/drivers.js";
import type { DeviceProfileName } from "../contracts/device-profile.js";
import { RUN_PLAN_VERSION, type RunPlanV1, parseRunPlanV1 } from "../contracts/run-plan.js";
import { RUN_SPEC_VERSION } from "../contracts/run-spec.js";
import type { ContentHash } from "../contracts/selection-manifest.js";

import { artifactRelPath } from "./compile-corpus.js";
import {
  type DevicePlan,
  deviceInstanceId,
  devicesForScenario,
  resolveJourneyDevices,
} from "./devices.js";
import { type CorpusDirs, corpusDirsFromConfig, relPosix, walkByExt } from "./discover.js";
import { committedSelectionManifestHash } from "./manifest.js";
import type { StepPhase } from "./parse.js";
import {
  type PlanArtifact,
  type PlanArtifactScenario,
  type PlanArtifactStep,
  makePlanArtifactSchema,
} from "./schema.js";
import { type VerifyOutcome, verifySelection } from "./verify.js";

export class ExpandError extends Error {
  /**
   * Marks the stale-freshness refusal, so the CLI maps it to the STALE exit code
   * without matching the message text.
   */
  readonly stale: boolean;
  constructor(message: string, options: { stale?: boolean } = {}) {
    super(message);
    this.name = "ExpandError";
    this.stale = options.stale ?? false;
  }
}

/**
 * An `attest exec` positional scope that names nothing runnable. Not an
 * ExpandError: nothing has been read yet, and the remedy is a different
 * argument, never a recompile.
 */
export class ScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeError";
  }
}

export interface ExpandOptions {
  /** Restrict to one scenario by 0-based artifact index (keys with `name` on dup names). */
  index?: number;
  /** Restrict to one scenario by name. */
  name?: string;
  /** Restrict a Scenario Outline to a single 0-based Examples row; default all rows. */
  row?: number;
  /**
   * Keep only scenarios carrying at least one of these tags (OR). Matched
   * against the scenario's merged tag set (feature ∪ rule ∪ scenario). A leading
   * `@` is optional. Compile-time exclusions are not in `scenarios` at all, so
   * a tag filter cannot resurrect them.
   */
  tags?: string[];
  /**
   * Keep only scenarios whose name is in this set (OR, exact match). Unlike
   * `name`, this narrows without throwing when nothing matches, because it is
   * applied across many artifacts. Composes with `tags` as AND. The caller owns
   * typo protection: `attest exec` refuses a run in which a requested name
   * matched nothing.
   */
  scenarios?: string[];
  /**
   * Acceptance-relative POSIX feature paths, e.g. `features/auth/login.feature`.
   * Only artifacts compiled from these features are expanded; empty or omitted
   * means the whole corpus. The freshness gate still runs over the whole corpus.
   * {@link resolveFeatureScopes} turns CLI arguments into this form.
   */
  features?: string[];
  /**
   * Caller-supplied values, highest precedence. Runtime-only values
   * (credentials, run-scoped ids) enter here and bind into the in-memory
   * RunPlans only. Keys are $VAR names (UPPERCASE).
   */
  vars?: Record<string, string>;
  /**
   * The web executor's device declaration. With it, each scenario instance that
   * drives the web executor becomes one instance per device it runs on; without
   * it nothing expands and ids are unchanged.
   */
  devices?: DevicePlan;
}

/**
 * One expanded RunPlan plus its execution context. RunPlan v1 is
 * runtime-neutral (no persona/session fields), so the actor binding and report
 * provenance ride alongside the plan.
 */
export interface ExpandedRunPlan {
  /** The bound actor whose session executes this plan. */
  persona: string;
  /** Feature path, acceptance-relative. */
  feature: string;
  /** Always one of the three concrete phases: the compiler resolves And/But/*. */
  phase: StepPhase;
  /** Enclosing Gherkin Rule name, or null. */
  rule: string | null;
  /** The L2 corpus file that witnessed this step's match. */
  l2File: string;
  /**
   * Shared by every plan of one scenario instance (feature, scenario index and
   * Examples row). The runner groups steps and keys sessions and reports on it.
   * Unlike `planId`, it includes the feature, so same-named scenarios in
   * different feature files do not collide.
   */
  scenarioInstanceId: string;
  /**
   * The device this instance runs on. Present only for an instance the compiler
   * expanded per device, whose id then ends `-d-<device>`.
   */
  device?: DeviceProfileName;
  /**
   * The device this step's persona's session launches with, when it differs
   * from `device`: a persona pinned in `browser.devices` keeps its own.
   */
  sessionDevice?: DeviceProfileName;
  /**
   * The device this step's seat launches with, for a journey scenario (D9):
   * the step's own phrase, else what its persona last named, else its home
   * device. Wins over `sessionDevice` and `device`. Absent outside journeys.
   */
  seatDevice?: DeviceProfileName;
  /** The Gherkin step, Examples-row substituted. Report-only. */
  stepText: string;
  plan: RunPlanV1;
}

/** Cosmetic only: the runner never routes on stepText, but the report renders it. */
export function substituteHeaders(stepText: string, row: Record<string, string>): string {
  return stepText.replace(/<([^<>]+)>/g, (whole, header: string) =>
    header in row ? row[header] : whole,
  );
}

/**
 * Precedence, low to high: compile-time captures, Examples-row values, caller
 * `vars`. Examples-row keys are the raw lowercase Gherkin header, so they are
 * uppercased here to the `$VAR` name the compiler declared in `inputs`.
 */
export function mergeParams(
  captures: Record<string, string> | undefined,
  row: Record<string, string> | null,
  vars: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...(captures ?? {}) };
  if (row) for (const [k, v] of Object.entries(row)) merged[k.toUpperCase()] = v;
  if (vars) for (const [k, v] of Object.entries(vars)) merged[k] = v;
  return merged;
}

// RunSpec v2 substitutes only a string leaf that is a whole `$UPPER`
// placeholder; there is no interpolation inside larger strings.
const WHOLE_PLACEHOLDER = /^\$([A-Z][A-Z0-9_]*)$/;

// Object keys are never substituted. Unknown $VARs stay symbolic: session
// exports, persona defaults and runner-owned vars bind at dispatch.
function substituteBody(value: unknown, params: Record<string, string>): unknown {
  if (typeof value === "string") {
    const m = WHOLE_PLACEHOLDER.exec(value);
    return m && m[1] in params ? params[m[1]] : value;
  }
  if (Array.isArray(value)) return value.map((v) => substituteBody(v, params));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteBody(v, params);
    }
    return out;
  }
  return value;
}

// A $UPPER literal in trailing (literal) position of the bounded assertion
// grammar: `<selector> ==|!= $VAR`.
const ASSERT_PLACEHOLDER_TAIL = /\$([A-Z][A-Z0-9_]*)$/;

// The value is JSON-quoted into the grammar's string-literal form. A value the
// grammar cannot carry (embedded `"` or `\`) is rejected by the RunPlan
// boundary parse, never truncated.
function substituteAssertExpr(expr: string, params: Record<string, string>): string {
  const m = ASSERT_PLACEHOLDER_TAIL.exec(expr);
  // A function replacement, not a string: a replacement string reinterprets
  // `$1`, `$&` and `$$`, so a value containing `$` would be mangled.
  return m && m[1] in params
    ? expr.replace(ASSERT_PLACEHOLDER_TAIL, () => JSON.stringify(params[m[1]]))
    : expr;
}

type SpecOperation = PlanArtifactStep["spec"]["operations"][number];

function substituteOperation(op: SpecOperation, params: Record<string, string>): unknown {
  return {
    // Call addresses are literal: substitution changes data, never routing.
    call: op.call,
    ...(op.body !== undefined ? { body: substituteBody(op.body, params) } : {}),
    ...(op.assert !== undefined
      ? {
          assert: op.assert.map((a) => ({
            expr: substituteAssertExpr(a.expr, params),
            check: a.check,
          })),
        }
      : {}),
    ...(op.exports !== undefined ? { exports: op.exports } : {}),
  };
}

// Ids are derived only from artifact content, so repeated expansions of the
// same artifact yield byte-identical plans.
function slugSegment(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (s === "") return "scenario";
  // The slug grammar requires a leading letter; a digit-leading name gets a
  // stable prefix rather than a rejection.
  return /^[a-z]/.test(s) ? s : `s-${s}`;
}

function planIdFor(
  scenario: PlanArtifactScenario,
  rowIdx: number | null,
  stepIdx: number,
  device?: DeviceProfileName,
): string {
  const row = rowIdx === null ? "" : `-r${rowIdx}`;
  const suffix = device === undefined ? "" : `-d-${device}`;
  return `${slugSegment(scenario.name)}-i${scenario.index}${row}-s${stepIdx}${suffix}`;
}

// The whole acceptance-relative path, not the basename, so `auth/login.feature`
// and `admin/login.feature` diverge.
function featureSlug(feature: string): string {
  return slugSegment(feature.replace(/\.feature$/i, ""));
}

// The slugs alone are not injective: slugSegment collapses `/`, `.` and
// punctuation to `-`, so `auth/login.feature` + `Reset` and `auth.feature` +
// `Login Reset` slug identically. A fingerprint of the raw path separates them.
function featureFingerprint(feature: string): string {
  // sha256 rather than sha1/md5 only to satisfy weak-hash scanners; this is a
  // dedup key, not a security boundary.
  return createHash("sha256").update(feature).digest("hex").slice(0, 8);
}

/**
 * `<featureSlug>-<nameSlug>-i<index>[-r<row>]-<fingerprint>`. Exported so the
 * corpus snapshot mints the same id from the parse tree. `rowIdx` is the global
 * row index across every Examples block.
 */
export function scenarioInstanceIdFor(
  feature: string,
  scenario: { name: string; index: number },
  rowIdx: number | null,
): string {
  const row = rowIdx === null ? "" : `-r${rowIdx}`;
  return `${featureSlug(feature)}-${slugSegment(scenario.name)}-i${scenario.index}${row}-${featureFingerprint(feature)}`;
}

/**
 * Pure; the freshness gate lives in `expandCorpus`. The order is the execution
 * order: Examples rows outermost, steps within a row in document order.
 */
export function projectScenario(
  scenario: PlanArtifactScenario,
  artifact: PlanArtifact,
  opts: ExpandOptions = {},
): ExpandedRunPlan[] {
  const devices =
    opts.devices === undefined ? undefined : devicesForScenario(opts.devices, scenario);
  if (devices?.length === 0) {
    throw new ExpandError(
      `scenario "${scenario.name}" in ${artifact.feature} runs on no device: its limit tags share no device with browser.runOn`,
    );
  }
  const journeyDevices = resolveJourneyDevices(opts.devices, scenario);
  const buildPlansOn = (
    row: Record<string, string> | null,
    rowIdx: number | null,
    device: DeviceProfileName | undefined,
  ) =>
    scenario.steps.map((step, stepIdx) => {
      const params = mergeParams(step.params, row, opts.vars);
      const rawPlan = {
        version: RUN_PLAN_VERSION,
        planId: planIdFor(scenario, rowIdx, stepIdx, device),
        // The raw name is the `<header>` template; substituted so the report can
        // tell Outline rows apart.
        scenario: row ? substituteHeaders(scenario.name, row) : scenario.name,
        spec: { specVersion: step.spec.version, source: step.spec.source },
        steps: step.spec.operations.map((op) => substituteOperation(op, params)),
      };
      // The boundary parse turns a projection bug into a named error instead of
      // a mid-dispatch surprise.
      let plan: RunPlanV1;
      try {
        plan = parseRunPlanV1(rawPlan);
      } catch (err) {
        throw new ExpandError(
          `expanded RunPlan for "${scenario.name}" step "${step.stepText}" fails the RunPlan v1 contract: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const instanceId = scenarioInstanceIdFor(artifact.feature, scenario, rowIdx);
      return {
        persona: step.persona,
        feature: artifact.feature,
        phase: step.phase,
        rule: scenario.rule,
        l2File: step.source.l2File,
        scenarioInstanceId:
          device === undefined ? instanceId : deviceInstanceId(instanceId, device),
        ...(device !== undefined ? { device } : {}),
        ...(device !== undefined &&
        opts.devices !== undefined &&
        Object.hasOwn(opts.devices.pinned, step.persona) &&
        opts.devices.pinned[step.persona] !== device
          ? { sessionDevice: opts.devices.pinned[step.persona] }
          : {}),
        ...(journeyDevices?.[stepIdx] !== undefined ? { seatDevice: journeyDevices[stepIdx] } : {}),
        stepText: row ? substituteHeaders(step.stepText, row) : step.stepText,
        plan,
      };
    });
  // One instance per device, devices outermost within a row so each device's
  // steps stay contiguous for the runner's per-instance grouping.
  const buildPlans = (row: Record<string, string> | null, rowIdx: number | null) =>
    (devices ?? [undefined]).flatMap((device) => buildPlansOn(row, rowIdx, device));

  // `row` applies to Outlines only; a mixed selection can include plain scenarios.
  if (scenario.rows === null) return buildPlans(null, null);

  if (opts.row !== undefined) {
    const row = scenario.rows[opts.row];
    if (!row) {
      throw new ExpandError(
        `Outline "${scenario.name}" has ${scenario.rows.length} row(s); row ${opts.row} is out of range`,
      );
    }
    return buildPlans(row, opts.row);
  }
  return scenario.rows.flatMap((row, rowIdx) => buildPlans(row, rowIdx));
}

/**
 * Stands in for the feature path and L2 file on warm-up plans. The runner
 * requires both non-empty, but no report renders a warm-up; the angle brackets
 * keep it from reading as a path.
 */
const WARMUP_PROVENANCE = "<warmup>";

/**
 * One ExpandedRunPlan per declared warm-up step, all under one scenario
 * instance. The warm-up is never compiled, so its bodies are used literally:
 * no Examples row, no persona defaults.
 */
export function expandWarmup(warmup: WarmupPlan): ExpandedRunPlan[] {
  // One instance id for every step: the runner groups plans by it, so a split
  // warm-up would be several sessions.
  const scenarioInstanceId = `warmup-${slugSegment(warmup.scenario)}`;
  return warmup.steps.map((step, stepIdx) => {
    const rawPlan = {
      version: RUN_PLAN_VERSION,
      planId: `warmup-s${stepIdx}`,
      scenario: warmup.scenario,
      spec: { specVersion: RUN_SPEC_VERSION, source: { kind: "action", id: "warmup" } },
      steps: step.operations,
    };
    let plan: RunPlanV1;
    try {
      plan = parseRunPlanV1(rawPlan);
    } catch (err) {
      throw new ExpandError(
        `warm-up "${warmup.scenario}" step "${step.stepText}" fails the RunPlan v1 contract: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {
      persona: warmup.persona,
      feature: WARMUP_PROVENANCE,
      phase: step.phase,
      rule: null,
      l2File: WARMUP_PROVENANCE,
      scenarioInstanceId,
      stepText: step.stepText,
      plan,
    };
  });
}

/** Prepend a leading `@` if absent so `smoke` and `@smoke` both match the stored `@smoke`. */
export function normalizeTag(tag: string): string {
  const t = tag.trim();
  return t.startsWith("@") ? t : `@${t}`;
}

/**
 * OR semantics. A zero-length result is legal: the caller decides whether a
 * run-wide zero match is a failure.
 */
export function filterScenariosByTags(
  scenarios: readonly PlanArtifactScenario[],
  tags: readonly string[] | undefined,
): PlanArtifactScenario[] {
  if (!tags || tags.length === 0) return [...scenarios];
  const want = new Set(tags.map(normalizeTag));
  return scenarios.filter((s) => s.tags.some((t) => want.has(t)));
}

/**
 * OR semantics, never throws. Exact match on purpose: a near-miss must fail at
 * the caller's zero-match guard rather than dispatch a different scenario.
 */
export function filterScenariosByName(
  scenarios: readonly PlanArtifactScenario[],
  names: readonly string[] | undefined,
): PlanArtifactScenario[] {
  if (!names || names.length === 0) return [...scenarios];
  const want = new Set(names);
  return scenarios.filter((s) => want.has(s.name));
}

function inFeatureScope(artifact: PlanArtifact, features: readonly string[] | undefined): boolean {
  return !features || features.length === 0 || features.includes(artifact.feature);
}

// Non-throwing. The caller decides when zero matches is an error:
// expandArtifact within one artifact, expandArtifacts across the corpus.
function matchScenarios(artifact: PlanArtifact, opts: ExpandOptions): PlanArtifactScenario[] {
  let selected: PlanArtifactScenario[];
  if (opts.index !== undefined) {
    const byIndex = artifact.scenarios.filter((s) => s.index === opts.index);
    selected = opts.name ? byIndex.filter((s) => s.name === opts.name) : byIndex;
  } else if (opts.name !== undefined) {
    selected = artifact.scenarios.filter((s) => s.name === opts.name);
  } else {
    selected = artifact.scenarios;
  }
  // Both filters narrow, so they compose as AND.
  return filterScenariosByName(filterScenariosByTags(selected, opts.tags), opts.scenarios);
}

function selectScenarios(artifact: PlanArtifact, opts: ExpandOptions): PlanArtifactScenario[] {
  const selected = matchScenarios(artifact, opts);
  // A missing named or indexed scenario is an error; a tag-only zero match is legal.
  if (selected.length === 0 && (opts.index !== undefined || opts.name !== undefined)) {
    throw new ExpandError(
      opts.index !== undefined
        ? `no scenario at index ${opts.index}${opts.name ? ` named "${opts.name}"` : ""}`
        : `no scenario named "${opts.name}"`,
    );
  }
  if (opts.name !== undefined && opts.index === undefined && selected.length > 1) {
    throw new ExpandError(
      `scenario name "${opts.name}" is ambiguous (${selected.length} matches — duplicate names are legal Gherkin); pass index to disambiguate`,
    );
  }
  return selected;
}

/** Expand an already-trusted artifact. No freshness gate: that lives in `expandCorpus`. */
export function expandArtifact(
  artifact: PlanArtifact,
  opts: ExpandOptions = {},
): ExpandedRunPlan[] {
  if (!inFeatureScope(artifact, opts.features)) return [];
  return selectScenarios(artifact, opts).flatMap((s) => projectScenario(s, artifact, opts));
}

export interface CorpusArtifact {
  /** Artifact path relative to the acceptance root (under compiledRoot, POSIX form). */
  path: string;
  artifact: PlanArtifact;
}

/**
 * The same derivation emission used, so scope narrowing and emission agree on
 * where a feature's plan lives.
 */
function artifactPathForFeature(feature: string, dirs: CorpusDirs, compiledRoot: string): string {
  if (!feature.startsWith(`${dirs.featuresDir}/`) || !feature.endsWith(".feature")) {
    throw new ExpandError(
      `"${feature}" is not an acceptance-relative feature path under ${dirs.featuresDir}/ — nothing compiled from it can be in scope`,
    );
  }
  return artifactRelPath(feature, dirs.featuresDir, compiledRoot);
}

export interface CorpusRead {
  /**
   * Every artifact that could be read, in dispatch order. Equals `inScope`
   * unless `includeOutOfScope` is set.
   */
  all: CorpusArtifact[];
  /** The artifacts `opts.features` admits — what `expandArtifacts` dispatches. */
  inScope: CorpusArtifact[];
  /**
   * Out-of-scope artifacts that exist but could not be read or parsed (artifact
   * rel path → detail). An in-scope failure throws ExpandError instead.
   */
  unreadable: Map<string, string>;
  /**
   * sha256 of `selection.manifest.json`'s bytes, as the run report and corpus
   * snapshot stamp it. Under the freshness gate it is the hash of the bytes the
   * gate verified, so a concurrent recompile cannot make the run record a
   * manifest it never checked. Gate off it is the file as it is now, or `null`
   * when none was compiled.
   */
  manifestHash: ContentHash | null;
}

export interface ReadCorpusOptions extends Pick<ExpandOptions, "features"> {
  /** When supplied, freshness checks these identities; execution must stage their exact bytes. */
  fixtures?: readonly FixtureMetadata[];
  /**
   * Also read the artifacts `features` does not admit, best-effort, into `all`
   * and `unreadable` (the corpus snapshot covers the whole corpus). Default false.
   */
  includeOutOfScope?: boolean;
}

/**
 * Read the committed corpus, parsed and schema-checked, in dispatch order.
 *
 * When `config.compiler.requireFreshBeforeExpand` is true, verifySelection
 * runs first over the whole corpus, scoped or not, and any stale verdict
 * refuses the read. The artifacts are then parsed from the bytes verify read,
 * never re-opened, so a plan swapped after the check cannot be dispatched.
 *
 * With the gate off each wanted file is read from disk. An unreadable
 * out-of-scope artifact is recorded, not thrown.
 */
export function readCorpus(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  opts: ReadCorpusOptions = {},
): CorpusRead {
  let blessed: ReadonlyMap<string, string> | null = null;
  let manifestHash: ContentHash | null = null;
  if (config.compiler.requireFreshBeforeExpand) {
    const outcome: VerifyOutcome = verifySelection(config, drivers, opts.fixtures);
    if (!outcome.fresh) {
      throw new ExpandError(
        `refusing to expand stale compiled artifacts: ${outcome.stale
          .map((s) => `[${s.class}] ${s.detail}`)
          .join("; ")} — recompile (emitCorpus) first`,
        { stale: true },
      );
    }
    // Fresh means every committed *.plan.json is in `artifacts`, keyed by
    // acceptance-relative path.
    blessed = outcome.artifacts;
    manifestHash = outcome.manifestHash;
  } else {
    manifestHash = committedSelectionManifestHash(config);
  }

  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const dirs = corpusDirsFromConfig(config);
  const artifactSchema = makePlanArtifactSchema([dirs.actionsDir, dirs.verificationsDir]);

  // Scope is decided by path before any read, so with the gate off an
  // out-of-scope artifact is not opened unless includeOutOfScope asks for it. A
  // scoped feature with no artifact is an error, not an empty selection.
  const scope =
    opts.features && opts.features.length > 0
      ? new Map(
          opts.features.map((f) => [
            artifactPathForFeature(f, dirs, config.project.compiledRoot),
            f,
          ]),
        )
      : null;
  const admits = (rel: string): boolean => scope === null || scope.has(rel);
  const wanted = (rel: string): boolean => opts.includeOutOfScope === true || admits(rel);

  // Under the gate, iterate `blessed` and never re-walk compiledRoot: a
  // *.plan.json added after verify would be expanded unverified, and one
  // deleted after verify would be silently skipped.
  // relPosix because the blessed and scope maps are keyed in POSIX form.
  const unreadable = new Map<string, string>();
  const sources: { rel: string; source: string }[] = [];
  if (blessed) {
    for (const [rel, source] of blessed) {
      if (wanted(rel)) sources.push({ rel, source });
    }
  } else {
    for (const abs of walkByExt(join(acceptanceRoot, config.project.compiledRoot), ".plan.json")) {
      const rel = relPosix(acceptanceRoot, abs);
      if (!wanted(rel)) continue;
      if (admits(rel)) {
        sources.push({ rel, source: readFileSync(abs, "utf8") });
        continue;
      }
      try {
        sources.push({ rel, source: readFileSync(abs, "utf8") });
      } catch (err) {
        // The errno code only, never `err.message`: Node puts the absolute path
        // in it, and this detail lands in the corpus snapshot, which must carry
        // no machine-local value.
        const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
        unreadable.set(rel, `could not read (${code})`);
      }
    }
  }

  if (scope) {
    const present = new Set(sources.filter((s) => admits(s.rel)).map((s) => s.rel));
    const missing = [...scope].filter(([rel]) => !present.has(rel)).map(([, f]) => f);
    if (missing.length > 0) {
      throw new ExpandError(
        `no compiled plan for ${missing.map((f) => `"${f}"`).join(", ")} under ${config.project.compiledRoot}/ — recompile (emitCorpus)`,
      );
    }
  }

  const all: CorpusArtifact[] = [];
  const inScope: CorpusArtifact[] = [];
  for (const { rel, source } of sources) {
    const inside = admits(rel);
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      if (!inside) {
        unreadable.set(rel, "not parseable JSON");
        continue;
      }
      throw new ExpandError(`${rel} is not parseable JSON — recompile (emitCorpus)`);
    }
    const checked = artifactSchema.safeParse(parsed);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const where = issue ? ` (${issue.path.join(".") || "(root)"}: ${issue.message})` : "";
      if (!inside) {
        unreadable.set(rel, `fails the compiled-plan schema${where}`);
        continue;
      }
      throw new ExpandError(
        `${rel} fails the compiled-plan schema${where} — recompile (emitCorpus)`,
      );
    }
    const entry: CorpusArtifact = { path: rel, artifact: checked.data };
    all.push(entry);
    if (inside) inScope.push(entry);
  }
  return { all, inScope, unreadable, manifestHash };
}

/** The in-scope half of {@link readCorpus}. */
export function readCorpusArtifacts(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  opts: Pick<ExpandOptions, "features"> = {},
): CorpusArtifact[] {
  return readCorpus(config, drivers, opts).inScope;
}

/**
 * Split from {@link expandCorpus} so `attest exec` can run its zero-match
 * guards between the read and the projection.
 */
export function expandArtifacts(
  corpus: readonly CorpusArtifact[],
  opts: ExpandOptions = {},
): ExpandedRunPlan[] {
  const matched: { scenario: PlanArtifactScenario; artifact: PlanArtifact }[] = [];
  for (const { artifact } of corpus) {
    if (!inFeatureScope(artifact, opts.features)) continue;
    for (const scenario of matchScenarios(artifact, opts)) {
      matched.push({ scenario, artifact });
    }
  }

  if (matched.length === 0 && (opts.index !== undefined || opts.name !== undefined)) {
    throw new ExpandError(
      opts.index !== undefined
        ? `no scenario at index ${opts.index}${opts.name ? ` named "${opts.name}"` : ""}`
        : `no scenario named "${opts.name}"`,
    );
  }
  if (opts.name !== undefined && opts.index === undefined && matched.length > 1) {
    throw new ExpandError(
      `scenario name "${opts.name}" is ambiguous (${matched.length} matches across the corpus); pass index to disambiguate`,
    );
  }
  return matched.flatMap(({ scenario, artifact }) => projectScenario(scenario, artifact, opts));
}

/**
 * Read the committed corpus under the freshness gate and expand it to ordered
 * RunPlans. `opts.features` narrows the read; `tags`, `scenarios`, `name` and
 * `index` narrow the selection within it.
 */
export function expandCorpus(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  opts: ExpandOptions = {},
): ExpandedRunPlan[] {
  return expandArtifacts(readCorpusArtifacts(config, drivers, opts), opts);
}

function isGlob(scope: string): boolean {
  return /[*?]/.test(scope);
}

/**
 * An anchored RegExp over `/`-separated relative paths: `**` matches any depth,
 * `*` within one segment, `?` one non-`/` char. No brace or character-class
 * expansion. Hand-rolled because `fs.globSync` is experimental on Node 22, the
 * engines floor.
 */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*" && glob[i + 2] === "/") {
        // `**/` is zero or more whole directory segments, so the `/` is
        // consumed here. Emitted literally it would demand at least one
        // directory, and `**/*.feature` would drop every top-level feature.
        re += "(?:.*/)?";
        i += 2;
      } else if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Resolve `attest exec` positional scopes to the acceptance-relative feature
 * paths {@link ExpandOptions.features} takes, de-duplicated and sorted. A scope
 * is a `*.feature` path, a glob over the feature tree, or a directory.
 *
 * Paths resolve against `cwd` first, then the acceptance root, then the
 * feature directory. A bare glob is read over the feature tree, not the cwd,
 * which could descend node_modules.
 *
 * Every directory walked and file selected must lie under the configured
 * feature directory (realpath-compared): a feature outside the corpus has no
 * compiled artifact. A scope that names nothing is a ScopeError, not a green
 * run over an empty set.
 */
export function resolveFeatureScopes(
  config: AttestConfig,
  scopes: readonly string[],
  cwd: string,
): string[] {
  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const { featuresDir } = corpusDirsFromConfig(config);
  const featuresRoot = join(acceptanceRoot, featuresDir);
  if (!existsSync(featuresRoot)) {
    throw new ScopeError(
      `the feature directory ${featuresDir}/ does not exist under the acceptance root — nothing can be in scope`,
    );
  }
  const realFeaturesRoot = realpathSync(featuresRoot);

  const locate = (arg: string): string | undefined => {
    if (isAbsolute(arg)) return existsSync(arg) ? arg : undefined;
    for (const base of [cwd, acceptanceRoot, featuresRoot]) {
      const candidate = resolve(base, arg);
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };
  // Feature-directory-relative POSIX path, or undefined when outside it. "" is
  // the directory itself.
  const innerOf = (abs: string): string | undefined => {
    const inner = relPosix(realFeaturesRoot, realpathSync(abs));
    return inner === ".." || inner.startsWith("../") || isAbsolute(inner) ? undefined : inner;
  };
  const outside = (scope: string, abs: string): ScopeError =>
    new ScopeError(
      `"${scope}" resolves to ${abs}, outside the feature directory ${featuresDir}/ — only features under it are compiled`,
    );
  const featureRel = (scope: string, abs: string): string => {
    const inner = innerOf(abs);
    if (inner === undefined || inner === "") throw outside(scope, abs);
    return `${featuresDir}/${inner}`;
  };
  // Checked before walking, so the walk is bounded to the corpus.
  const containedDir = (scope: string, abs: string): string => {
    if (!statSync(abs).isDirectory()) {
      throw new ScopeError(`"${scope}" is not a feature file, a glob, or a directory (${abs})`);
    }
    if (innerOf(abs) === undefined) throw outside(scope, abs);
    return abs;
  };

  const features = new Set<string>();
  for (const scope of scopes) {
    if (isGlob(scope)) {
      const firstMagic = scope.search(/[*?]/);
      const slash = scope.lastIndexOf("/", firstMagic);
      const baseArg = slash >= 0 ? scope.slice(0, slash) : undefined;
      const pattern = slash >= 0 ? scope.slice(slash + 1) : scope;
      const baseAbs = baseArg === undefined ? featuresRoot : locate(baseArg);
      if (baseAbs === undefined) {
        throw new ScopeError(`glob "${scope}": no directory "${baseArg}" to expand it under`);
      }
      const base = containedDir(scope, baseAbs);
      const re = globToRegExp(pattern);
      const matches = walkByExt(base, ".feature").filter((abs) => re.test(relPosix(base, abs)));
      if (matches.length === 0) throw new ScopeError(`glob "${scope}" matched no feature file`);
      for (const abs of matches) features.add(featureRel(scope, abs));
    } else if (scope.endsWith(".feature")) {
      const abs = locate(scope);
      if (abs === undefined || !statSync(abs).isFile()) {
        throw new ScopeError(
          `no feature file "${scope}" — looked under the current directory, the acceptance root, and ${featuresDir}/`,
        );
      }
      features.add(featureRel(scope, abs));
    } else {
      const abs = locate(scope);
      if (abs === undefined) {
        throw new ScopeError(
          `"${scope}" is not a feature file, a glob, or a directory under ${featuresDir}/`,
        );
      }
      const dir = containedDir(scope, abs);
      const found = walkByExt(dir, ".feature");
      if (found.length === 0) throw new ScopeError(`directory "${scope}" holds no *.feature file`);
      for (const abs of found) features.add(featureRel(scope, abs));
    }
  }
  return [...features].sort();
}
