// A separate module from the compiler barrel so write mode (index.ts) and the
// freshness gate (verify.ts) recompile through the same function without an
// import cycle.

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AttestConfig } from "../app/config.js";

import { loadPersonaKeysFromFile } from "./bind-persona.js";
import {
  CompileError,
  type CompilePolicy,
  type PhaseBucketMap,
  compileParsedFeature,
} from "./compile.js";
import { type DevicePlan, devicePlanProblems } from "./devices.js";
import { corpusDirsFromConfig, relPosix, walkByExt } from "./discover.js";
import { type DriverVariant, loadAliases } from "./match.js";
import { parseFeatureFile } from "./parse.js";
import type { PlanArtifact } from "./schema.js";
import { serializePlanArtifact } from "./serialize.js";

export interface CompiledFeature {
  /** Feature path relative to the acceptance root, POSIX form. */
  feature: string;
  artifact: PlanArtifact;
  /** Canonical serialized artifact (trailing LF) — byte-stable across recompiles. */
  serialized: string;
}

export interface CompiledCorpus {
  features: CompiledFeature[];
  /** Keep diagnostics as returned data so SDK callers never need to scrape console output. */
  warnings: string[];
}

export interface CompileCorpusOptions {
  /**
   * Reject partial coverage before emission can overwrite artifacts; configured
   * tags intentionally park scenarios, so those exclusions must not fail this check.
   */
  strict?: boolean;
  /** Warning sink; defaults to console.warn. Warnings are also returned as data. */
  onWarn?: (message: string) => void;
  /**
   * The web executor's device declaration, so compile can judge `browser.limits`
   * against the scenarios it compiled. Absent means the suite declares none.
   */
  devices?: DevicePlan;
}

// Only these buckets drive the phase filter; any other value would silently
// degrade the matcher's direction logic.
const STANDARD_BUCKETS: ReadonlySet<string> = new Set(["primary", "fast", "verification"]);

function asVariant(bucket: string, phase: string): DriverVariant {
  if (!STANDARD_BUCKETS.has(bucket)) {
    throw new Error(
      `compiler.phaseBuckets.${phase} = "${bucket}" is not one of primary | fast | verification; only the standard buckets drive the phase filter`,
    );
  }
  return bucket as DriverVariant;
}

export function policyFromConfig(config: AttestConfig): CompilePolicy {
  const pb = config.compiler.phaseBuckets;
  const phaseBuckets: PhaseBucketMap = {
    given: asVariant(pb.Given, "Given"),
    when: asVariant(pb.When, "When"),
    // biome-ignore lint/suspicious/noThenProperty: `then` is the Gherkin phase name (StepPhase), not a Promise `then` — this is a data map, never a thenable.
    then: asVariant(pb.Then, "Then"),
  };
  return {
    excludedTags: new Set(config.compiler.excludedTags),
    phaseBuckets,
    ambiguity: config.compiler.ambiguity,
  };
}

/**
 * Compile every feature in the corpus to a deterministic PlanArtifact.
 *
 * Throws CompileError on a corpus defect (an ambiguous match under
 * `ambiguity: fail`, a capture/column collision, an unparseable fence, or an
 * unmatched scenario when options.strict is enabled).
 */
export function compileCorpus(
  config: AttestConfig,
  options: CompileCorpusOptions = {},
): CompiledCorpus {
  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const warnings: string[] = [];
  const basePolicy = policyFromConfig(config);
  const policy: CompilePolicy = {
    ...basePolicy,
    onWarn: (message) => {
      warnings.push(message);
      (options.onWarn ?? basePolicy.onWarn ?? console.warn)(message);
    },
  };

  const { featuresDir, actionsDir, verificationsDir } = corpusDirsFromConfig(config);

  const corpus = loadAliases(acceptanceRoot, actionsDir, verificationsDir);
  const personaKeys = loadPersonaKeysFromFile(join(acceptanceRoot, config.personas));

  const featuresRoot = join(acceptanceRoot, featuresDir);
  const featureFiles = walkByExt(featuresRoot, ".feature");

  const features: CompiledFeature[] = featureFiles.map((featurePath) => {
    const parsed = parseFeatureFile(featurePath);
    // The persona fingerprint must track the same file the keys loaded from.
    const artifact = compileParsedFeature(
      parsed,
      corpus,
      personaKeys,
      acceptanceRoot,
      policy,
      config.personas,
      // l2File witnesses validate against the dirs this corpus loaded from.
      [actionsDir, verificationsDir],
    );
    return {
      feature: relPosix(acceptanceRoot, featurePath),
      artifact,
      serialized: serializePlanArtifact(artifact),
    };
  });

  const unmatched = features.flatMap(({ feature, artifact }) =>
    artifact.excluded
      .filter((excluded) => excluded.reason === "unmatched-step")
      .map(
        (excluded) =>
          `${feature}: scenario "${excluded.name}" excluded (unmatched-step): "${excluded.stepText}"`,
      ),
  );
  if (unmatched.length > 0) {
    const diagnostic = `${unmatched.length} scenario(s) excluded because no alias matched a step:\n${unmatched.map((message) => `  ${message}`).join("\n")}\n  remedy: each step must match an alias in a business action or verification file (the \`aliases:\` list in its front matter); add the missing alias, or correct the step's wording`;
    // Check before emitCorpus writes anything: strict failure must never replace
    // a complete selection manifest with a fresh-looking partial compilation.
    if (options.strict) throw new CompileError(`strict compilation failed: ${diagnostic}`);
    policy.onWarn?.(
      `attest(compile): WARNING: ${diagnostic}\n  use attest compile --strict to reject unmatched exclusions`,
    );
  }

  if (options.devices !== undefined) {
    const problems = devicePlanProblems(
      options.devices,
      features.flatMap(({ feature, artifact }) =>
        artifact.scenarios.map((scenario) => ({ ...scenario, feature })),
      ),
    );
    if (problems.length > 0) {
      const diagnostic = `browser.runOn / browser.limits do not match the corpus:\n${problems.map((p) => `  ${p.message}`).join("\n")}`;
      // Before emitCorpus writes anything, for the reason the unmatched check gives.
      if (options.strict) throw new CompileError(`strict compilation failed: ${diagnostic}`);
      policy.onWarn?.(
        `attest(compile): WARNING: ${diagnostic}\n  use attest compile --strict to reject these`,
      );
    }
  }

  return { features, warnings };
}

/**
 * The compiled tree mirrors the feature tree: the features base dir swapped
 * for compiledRoot, and `.feature` → `.plan.json`.
 */
export function artifactRelPath(
  featureRel: string,
  featuresDir: string,
  compiledRoot: string,
): string {
  // A mismatch here is a compiler bug, not a config error.
  if (!featureRel.startsWith(`${featuresDir}/`) || !featureRel.endsWith(".feature")) {
    throw new Error(
      `feature path "${featureRel}" is not under "${featuresDir}/" — cannot derive its compiled path`,
    );
  }
  return `${compiledRoot}/${featureRel.slice(featuresDir.length + 1).replace(/\.feature$/, ".plan.json")}`;
}
