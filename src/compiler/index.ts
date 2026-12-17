import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AttestConfig } from "../app/config.js";
import type { ResolvedDriver } from "../app/drivers.js";
import { type SelectionManifest, parseSelectionManifest } from "../contracts/selection-manifest.js";

import { type CompileCorpusOptions, artifactRelPath, compileCorpus } from "./compile-corpus.js";
import { collectManifestInputPaths, corpusDirsFromConfig, walkByExt } from "./discover.js";
import {
  SELECTION_MANIFEST_FILENAME,
  buildSelectionManifest,
  serializeSelectionManifest,
} from "./manifest.js";
import { assertAddressesResolve } from "./resolve-address.js";
import type { PlanArtifact } from "./schema.js";
import { writeArtifactAtomic } from "./serialize.js";

export {
  CompileError,
  DEFAULT_EXCLUDED_TAGS,
  DEFAULT_PHASE_BUCKETS,
  DEFAULT_POLICY,
  type CompileFeatureOptions,
  type CompilePolicy,
  type PhaseBucketMap,
  classifyScenarioParams,
  compileFeatureFile,
  compileParsedFeature,
  phaseBucket,
} from "./compile.js";
export {
  type AliasCorpus,
  type AliasEntry,
  type DriverVariant,
  type MatchOutcome,
  loadAliases,
  matchStepTotal,
} from "./match.js";
export {
  type ParsedExamples,
  type ParsedFeature,
  type ParsedRule,
  type ParsedScenario,
  type ParsedStep,
  type StepPhase,
  parseFeature,
  parseFeatureFile,
} from "./parse.js";
export {
  type PersonaBinding,
  type PersonaBindStep,
  PersonaBindError,
  bindPersonas,
  loadPersonaKeysFromFile,
} from "./bind-persona.js";
export {
  type ParamClass,
  type ParamContext,
  PERSONA_DEFAULT_VARS,
  TRUSTED_RUNTIME_VARS,
  classifyParam,
  collectSpecExportNames,
  collectSpecVarRefs,
  collectVarRefs,
} from "./classify.js";
export {
  type PlanArtifact,
  type PlanArtifactScenario,
  type PlanArtifactStep,
  type PlanArtifactExcluded,
  type PlanArtifactInput,
  PERSONA_PATTERN,
  PlanArtifactSchema,
} from "./schema.js";
export {
  serializePlanArtifact,
  writeArtifactAtomic,
  writePlanArtifact,
} from "./serialize.js";
export { type RunSpec, RunspecParseError, extractRunspec } from "./extract-runspec.js";
export {
  type AddressResolutionTarget,
  assertAddressesResolve,
  findUnresolvedAddresses,
  findUnresolvedWarmupAddresses,
} from "./resolve-address.js";
export {
  type StaleClass,
  type StaleInput,
  type VerifyOutcome,
  buildCurrentSelectionManifest,
  compareSelectionManifest,
  verifySelection,
} from "./verify.js";
export {
  type CorpusArtifact,
  type CorpusRead,
  type ExpandOptions,
  type ExpandedRunPlan,
  ExpandError,
  type ReadCorpusOptions,
  ScopeError,
  expandArtifact,
  expandArtifacts,
  expandCorpus,
  expandWarmup,
  filterScenariosByName,
  filterScenariosByTags,
  mergeParams,
  normalizeTag,
  projectScenario,
  readCorpus,
  readCorpusArtifacts,
  resolveFeatureScopes,
  scenarioInstanceIdFor,
  substituteHeaders,
} from "./expand.js";
export {
  type CollectCorpusTreeOptions,
  type CorpusSnapshotRun,
  type CorpusTree,
  artifactsByFeature,
  assembleCorpusSnapshot,
  collectCorpusTree,
} from "./corpus-snapshot.js";
export {
  type BuildSelectionManifestOptions,
  appConfigHash,
  buildSelectionManifest,
  committedSelectionManifestHash,
  driverRegistrySignature,
  selectionManifestPath,
  serializeSelectionManifest,
  sha256ContentHash,
  sha256ContentHashForFile,
} from "./manifest.js";
export {
  type CompileCorpusOptions,
  type CompiledCorpus,
  type CompiledFeature,
  compileCorpus,
  policyFromConfig,
} from "./compile-corpus.js";

export interface EmittedArtifact {
  /** Feature path relative to the acceptance root (as stamped in the artifact). */
  feature: string;
  /** Artifact path relative to the acceptance root, under compiledRoot. */
  path: string;
  artifact: PlanArtifact;
  /** The exact bytes on disk (canonical serialization, trailing LF). */
  bytes: string;
}

export interface EmitResult {
  artifacts: EmittedArtifact[];
  manifest: SelectionManifest;
  /** Manifest path relative to the acceptance root. */
  manifestPath: string;
  /** The exact manifest bytes on disk. */
  manifestBytes: string;
}

export { SELECTION_MANIFEST_FILENAME } from "./manifest.js";

/**
 * Compile the corpus and write the artifacts and selectionManifest under
 * `<acceptanceRoot>/<compiledRoot>`.
 *
 * Output is byte-identical across repeated runs: canonical key order, trailing
 * LF, no absolute paths, timestamps or machine identity.
 *
 * Also deletes any `*.plan.json` under compiledRoot that the current feature
 * set no longer produces.
 *
 * `drivers` is the finalized registry's driver list. Its signature is a
 * manifest input, and every emitted call address must resolve against it or
 * emission aborts before any write. A schema-rejected manifest and, under
 * `options.strict`, an unmatched scenario also abort before any write.
 */
export function emitCorpus(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  options: CompileCorpusOptions = {},
): EmitResult {
  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const compiledRoot = config.project.compiledRoot;

  const dirs = corpusDirsFromConfig(config);
  const featuresDir = dirs.featuresDir;

  const compiled = compileCorpus(config, options);

  // The RunSpec schema proves an address's grammar, never its existence.
  assertAddressesResolve(compiled.features, drivers);

  // The whole discovered corpus, through the discovery verifySelection shares
  // (see collectManifestInputPaths).
  const inputPaths = collectManifestInputPaths(acceptanceRoot, dirs);

  const manifest = buildSelectionManifest({ config, acceptanceRoot, inputPaths, drivers });
  const manifestBytes = serializeSelectionManifest(manifest);
  // Never emit what the schema rejects: parse the EXACT bytes a later reader
  // would load, before the first write.
  parseSelectionManifest(JSON.parse(manifestBytes));

  const artifacts: EmittedArtifact[] = compiled.features.map((f) => {
    const relPath = artifactRelPath(f.feature, featuresDir, compiledRoot);
    writeArtifactAtomic(join(acceptanceRoot, relPath), f.serialized);
    return { feature: f.feature, path: relPath, artifact: f.artifact, bytes: f.serialized };
  });

  // A *.plan.json whose feature was renamed or deleted would otherwise be
  // expanded under a now-fresh manifest. Only *.plan.json files are removed.
  const written = new Set(artifacts.map((a) => join(acceptanceRoot, a.path)));
  for (const abs of walkByExt(join(acceptanceRoot, compiledRoot), ".plan.json")) {
    if (!written.has(abs)) rmSync(abs, { force: true });
  }

  const manifestPath = `${compiledRoot}/${SELECTION_MANIFEST_FILENAME}`;
  writeArtifactAtomic(join(acceptanceRoot, manifestPath), manifestBytes);

  return { artifacts, manifest, manifestPath, manifestBytes };
}

export {
  type DevicePlan,
  corpusInstanceId,
  devicePlanFromWebConfig,
  devicePlanProblems,
  journeyDevicePlanFromWebConfig,
  deviceInstanceId,
  devicesForScenario,
} from "./devices.js";
// Re-exported so a rerun can fold a reported `-d-<device>` id back onto its corpus id.
export { DEVICE_PROFILE_NAMES } from "../contracts/device-profile.js";
