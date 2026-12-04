// Freshness gate between compile and expand. Version stamps are checked first,
// on the raw JSON, so a contract or compiler bump reports once as its true
// cause. The manifest fingerprints inputs only, so verifyCompiledArtifacts also
// recompiles and byte-compares the committed artifacts to catch tampered,
// orphaned and missing plan files.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FixtureMetadata } from "../contracts/session-fixture.js";

import type { AttestConfig } from "../app/config.js";
import type { ResolvedDriver } from "../app/drivers.js";
import { RUN_SPEC_VERSION } from "../contracts/run-spec.js";
import {
  type ContentHash,
  SELECTION_MANIFEST_VERSION,
  type SelectionManifest,
  parseSelectionManifest,
} from "../contracts/selection-manifest.js";

import { artifactRelPath, compileCorpus } from "./compile-corpus.js";
import {
  collectManifestInputPaths,
  corpusDirsFromConfig,
  relPosix,
  walkByExt,
} from "./discover.js";
import {
  SELECTION_MANIFEST_FILENAME,
  buildSelectionManifest,
  selectionManifestPath,
  sha256ContentHash,
} from "./manifest.js";
import { COMPILER_VERSION } from "./schema.js";
import { canonOpaque } from "./serialize.js";

/**
 * One code per manifest input class. The `manifest-*` codes cover states where
 * no per-class comparison is possible.
 */
export type StaleClass =
  | "manifest-missing"
  | "manifest-unparseable"
  | "manifest-version"
  | "manifest-shape"
  | "compiler-version"
  | "run-spec-version"
  | "matcher-policy"
  | "excluded-tags"
  | "phase-buckets"
  | "corpus-globs"
  | "feature"
  | "l2-doc"
  | "persona-corpus"
  | "driver-registry"
  | "app-config"
  // The manifest fingerprints inputs, never artifact bytes; the `artifact-*`
  // classes come from recompile-and-compare.
  | "artifact-tampered"
  | "artifact-unreadable"
  | "artifact-orphan"
  // An expected artifact whose committed .plan.json is gone. Its inputs hash
  // clean, so without this class expand would silently run a subset of the corpus.
  | "artifact-missing"
  | "source-error";

export interface StaleInput {
  class: StaleClass;
  detail: string;
}

/**
 * A fresh verdict carries `artifacts`: acceptance-relative plan path to the
 * exact bytes verify read. expandCorpus consumes these instead of re-opening
 * each file, so a plan swapped between verify and expand is never dispatched.
 * A stale verdict lists every mismatch.
 */
export type VerifyOutcome =
  | {
      fresh: true;
      manifest: SelectionManifest;
      /**
       * sha256 of the committed manifest's bytes as this verification read
       * them. Returned from the gate's own read so a concurrent recompile
       * cannot change what the run records.
       */
      manifestHash: ContentHash;
      artifacts: ReadonlyMap<string, string>;
    }
  | { fresh: false; stale: StaleInput[] };

/** Uses the same discovery and fingerprinting as emitCorpus. */
export function buildCurrentSelectionManifest(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  fixtures?: readonly FixtureMetadata[],
): SelectionManifest {
  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const inputPaths = collectManifestInputPaths(acceptanceRoot, corpusDirsFromConfig(config));
  return buildSelectionManifest({
    config,
    acceptanceRoot,
    inputPaths,
    drivers,
    ...(fixtures !== undefined ? { fixtures } : {}),
  });
}

// Order-independent equality for the manifest's opaque subtrees.
function sameCanon(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonOpaque(a)) === JSON.stringify(canonOpaque(b));
}

function inputClass(path: string): StaleClass {
  return path.endsWith(".feature") ? "feature" : "l2-doc";
}

/** Returns every per-class mismatch, not just the first. Pure. */
export function compareSelectionManifest(
  stored: SelectionManifest,
  current: SelectionManifest,
): StaleInput[] {
  const stale: StaleInput[] = [];

  if (stored.compilerVersion !== current.compilerVersion) {
    stale.push({
      class: "compiler-version",
      detail: `compilerVersion ${stored.compilerVersion} was compiled; this build is ${current.compilerVersion}`,
    });
  }
  if (stored.runSpecVersion !== current.runSpecVersion) {
    // Normally caught by the raw stamp check in verifySelection; kept so the
    // pure comparison is total for direct callers.
    stale.push({
      class: "run-spec-version",
      detail: `runSpecVersion ${stored.runSpecVersion} was compiled; this build emits ${current.runSpecVersion}`,
    });
  }
  if (!sameCanon(stored.matcherPolicy, current.matcherPolicy)) {
    stale.push({
      class: "matcher-policy",
      detail: `matcherPolicy changed: compiled ${JSON.stringify(canonOpaque(stored.matcherPolicy))}, config now ${JSON.stringify(canonOpaque(current.matcherPolicy))}`,
    });
  }
  // Tag exclusion has set semantics; sort so a hand-edited stored manifest
  // still compares as a set.
  if (!sameCanon([...stored.excludedTags].sort(), [...current.excludedTags].sort())) {
    stale.push({
      class: "excluded-tags",
      detail: `excludedTags changed: compiled [${stored.excludedTags.join(", ")}], config now [${current.excludedTags.join(", ")}]`,
    });
  }
  if (!sameCanon(stored.phaseBuckets, current.phaseBuckets)) {
    stale.push({
      class: "phase-buckets",
      detail: `phaseBuckets changed: compiled ${JSON.stringify(canonOpaque(stored.phaseBuckets))}, config now ${JSON.stringify(canonOpaque(current.phaseBuckets))}`,
    });
  }
  // Glob order is meaningful (positional), so compare ordered.
  if (JSON.stringify(stored.corpusGlobs) !== JSON.stringify(current.corpusGlobs)) {
    stale.push({
      class: "corpus-globs",
      detail: `corpusGlobs changed: compiled [${stored.corpusGlobs.join(", ")}], config now [${current.corpusGlobs.join(", ")}]`,
    });
  }

  // Drift counts in both directions: a removed file can un-match a step, an
  // added L2 can newly claim or ambiguate one.
  const currentByPath = new Map(current.inputs.map((i) => [i.path, i.hash]));
  for (const input of stored.inputs) {
    const live = currentByPath.get(input.path);
    if (live === undefined) {
      stale.push({ class: inputClass(input.path), detail: `${input.path} was removed` });
    } else if (live !== input.hash) {
      stale.push({ class: inputClass(input.path), detail: `${input.path} changed` });
    }
  }
  const storedPaths = new Set(stored.inputs.map((i) => i.path));
  for (const input of current.inputs) {
    if (!storedPaths.has(input.path)) {
      stale.push({ class: inputClass(input.path), detail: `${input.path} was added` });
    }
  }

  if (stored.personaCorpus.path !== current.personaCorpus.path) {
    stale.push({
      class: "persona-corpus",
      detail: `persona corpus moved: compiled ${stored.personaCorpus.path}, config now ${current.personaCorpus.path}`,
    });
  } else if (stored.personaCorpus.hash !== current.personaCorpus.hash) {
    stale.push({
      class: "persona-corpus",
      detail: `${stored.personaCorpus.path} changed`,
    });
  }
  if (stored.driverRegistrySignature !== current.driverRegistrySignature) {
    stale.push({
      class: "driver-registry",
      detail:
        "driver registry signature changed (a verb was added/removed/renamed or a driver module moved)",
    });
  }
  if (stored.appConfigHash !== current.appConfigHash) {
    stale.push({
      class: "app-config",
      detail:
        "compile-relevant app config changed (compiledRoot / personas path / requireFreshBeforeExpand)",
    });
  }
  return stale;
}

/**
 * Runs only when inputs are fresh: with drifted inputs a recompile legitimately
 * differs and the input comparison already named the cause. `blessed` maps each
 * fresh committed artifact to the exact bytes read (see VerifyOutcome). A
 * compile throw becomes a `source-error` verdict so verifySelection never throws.
 */
function verifyCompiledArtifacts(
  config: AttestConfig,
  acceptanceRoot: string,
): { stale: StaleInput[]; blessed: Map<string, string> } {
  const compiledRoot = config.project.compiledRoot;
  const { featuresDir } = corpusDirsFromConfig(config);

  let fresh: { features: { feature: string; serialized: string }[] };
  try {
    fresh = compileCorpus(config);
  } catch (err) {
    return {
      stale: [
        {
          class: "source-error",
          detail: `recompiling the corpus failed (${err instanceof Error ? err.message : String(err)}) — fix the source defect, then recompile (emitCorpus)`,
        },
      ],
      blessed: new Map(),
    };
  }

  const expected = new Map<string, string>(
    fresh.features.map((f) => [
      artifactRelPath(f.feature, featuresDir, compiledRoot),
      f.serialized,
    ]),
  );

  const stale: StaleInput[] = [];
  const blessed = new Map<string, string>();
  const committed = new Set<string>();
  for (const abs of walkByExt(join(acceptanceRoot, compiledRoot), ".plan.json")) {
    const rel = relPosix(acceptanceRoot, abs);
    committed.add(rel);
    const expectedBytes = expected.get(rel);
    if (expectedBytes === undefined) {
      stale.push({
        class: "artifact-orphan",
        detail: `${rel} has no source feature (renamed or deleted) — delete it and recompile (emitCorpus)`,
      });
      continue;
    }
    // Read once: the bytes compared are the bytes blessed and dispatched. The
    // walk already listed this path, so a read failure is a permission or IO
    // fault, not absence.
    let actual: string;
    try {
      actual = readFileSync(abs, "utf8");
    } catch (err) {
      stale.push({
        class: "artifact-unreadable",
        detail: `${rel} exists but cannot be read (${(err as NodeJS.ErrnoException).code ?? "unknown error"}) — fix filesystem permissions or recompile (emitCorpus)`,
      });
      continue;
    }
    if (actual !== expectedBytes) {
      stale.push({
        class: "artifact-tampered",
        detail: `${rel} was hand-edited: its bytes differ from a fresh compile of its feature — recompile (emitCorpus) to restore it`,
      });
      continue;
    }
    blessed.set(rel, actual);
  }

  // Iterate `expected` (deterministic feature order) so the diagnostic list is
  // stable.
  for (const rel of expected.keys()) {
    if (!committed.has(rel)) {
      stale.push({
        class: "artifact-missing",
        detail: `${rel} is missing (its feature still compiles but the committed plan.json is gone) — recompile (emitCorpus) to restore it`,
      });
    }
  }
  return { stale, blessed };
}

/**
 * Never throws for a stale, missing or corrupt manifest: the verdict is data
 * and callers choose refusal.
 */
export function verifySelection(
  config: AttestConfig,
  drivers: readonly ResolvedDriver[],
  fixtures?: readonly FixtureMetadata[],
): VerifyOutcome {
  const acceptanceRoot = fileURLToPath(config.project.acceptanceRoot);
  const manifestRel = `${config.project.compiledRoot}/${SELECTION_MANIFEST_FILENAME}`;
  const manifestAbs = selectionManifestPath(config);

  if (!existsSync(manifestAbs)) {
    return {
      fresh: false,
      stale: [
        {
          class: "manifest-missing",
          detail: `${manifestRel} does not exist — compile the corpus (emitCorpus) first`,
        },
      ],
    };
  }

  let raw: unknown;
  // Read once and hashed here, so a fresh outcome reports the identity of the
  // document that was verified.
  let manifestHash: ContentHash;
  try {
    const bytes = readFileSync(manifestAbs);
    manifestHash = sha256ContentHash(bytes);
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return {
      fresh: false,
      stale: [
        {
          class: "manifest-unparseable",
          detail: `${manifestRel} is not parseable JSON — corrupt/truncated; recompile (emitCorpus)`,
        },
      ],
    };
  }

  // Stamps first, on the raw JSON: a future shape this parser can't read still
  // reports its one true cause, not per-field schema errors.
  const stamps = raw as {
    version?: unknown;
    compilerVersion?: unknown;
    runSpecVersion?: unknown;
  } | null;
  if (stamps?.version !== SELECTION_MANIFEST_VERSION) {
    return {
      fresh: false,
      stale: [
        {
          class: "manifest-version",
          detail: `manifest version ${String(stamps?.version)} ≠ supported ${SELECTION_MANIFEST_VERSION} — recompile with this build`,
        },
      ],
    };
  }
  if (stamps.runSpecVersion !== RUN_SPEC_VERSION) {
    return {
      fresh: false,
      stale: [
        {
          class: "run-spec-version",
          detail: `manifest was compiled for RunSpec v${String(stamps.runSpecVersion)}; this build emits v${RUN_SPEC_VERSION} — recompile`,
        },
      ],
    };
  }
  if (stamps.compilerVersion !== String(COMPILER_VERSION)) {
    return {
      fresh: false,
      stale: [
        {
          class: "compiler-version",
          detail: `manifest was compiled by compiler ${String(stamps.compilerVersion)}; this build is ${COMPILER_VERSION} — recompile`,
        },
      ],
    };
  }

  let stored: SelectionManifest;
  try {
    stored = parseSelectionManifest(raw);
  } catch (err) {
    // Stamps match yet the shape is invalid: the file is corrupt or hand-edited
    // below the stamp level.
    return {
      fresh: false,
      stale: [
        {
          class: "manifest-shape",
          detail: `${manifestRel} fails the selectionManifest schema (${err instanceof Error ? err.message : String(err)}) — recompile (emitCorpus)`,
        },
      ],
    };
  }

  // The persona corpus is a config-fixed path that is always read, so deleting
  // it after emission makes the recompute throw ENOENT. Turn that into a named
  // stale verdict; any other unreadable input degrades to source-error.
  let current: SelectionManifest;
  try {
    current = buildCurrentSelectionManifest(config, drivers, fixtures);
  } catch (err) {
    if (!existsSync(join(acceptanceRoot, config.personas))) {
      return {
        fresh: false,
        stale: [
          {
            class: "persona-corpus",
            detail: `persona corpus ${config.personas} is missing (deleted after compile) — restore it or recompile (emitCorpus)`,
          },
        ],
      };
    }
    return {
      fresh: false,
      stale: [
        {
          class: "source-error",
          detail: `recomputing the selection manifest failed (${err instanceof Error ? err.message : String(err)}) — a corpus input is unreadable; fix it and recompile (emitCorpus)`,
        },
      ],
    };
  }
  const stale = compareSelectionManifest(stored, current);
  if (stale.length > 0) return { fresh: false, stale };

  const { stale: artifactStale, blessed } = verifyCompiledArtifacts(config, acceptanceRoot);
  return artifactStale.length === 0
    ? { fresh: true, manifest: stored, manifestHash, artifacts: blessed }
    : { fresh: false, stale: artifactStale };
}
