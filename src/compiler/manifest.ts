// Manifest hashes are the contract's `sha256:<hex>` form
// (contracts/selection-manifest.ts), not the git OIDs of the per-artifact
// fingerprint (fingerprint.ts).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FixtureMetadata } from "../contracts/session-fixture.js";
import { fixtureMetadata, snapshotProjectFixtures } from "../runtime/project-fixtures.js";

import type { AttestConfig } from "../app/config.js";
import type { ResolvedDriver } from "../app/drivers.js";
import type { JsonValue } from "../contracts/json.js";
import { RUN_SPEC_VERSION } from "../contracts/run-spec.js";
import {
  type ContentHash,
  SELECTION_MANIFEST_VERSION,
  type SelectionManifest,
} from "../contracts/selection-manifest.js";

import { COMPILER_VERSION } from "./schema.js";
import { canonOpaque } from "./serialize.js";

/** Lives here, not in index.ts, so verify.ts can import it without a barrel cycle. */
export const SELECTION_MANIFEST_FILENAME = "selection.manifest.json";

/** `sha256:<64 hex>` over raw bytes. */
export function sha256ContentHash(content: Buffer | string): ContentHash {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

/** Raw on-disk bytes: no line-ending or encoding normalization. */
export function sha256ContentHashForFile(absPath: string): ContentHash {
  return sha256ContentHash(readFileSync(absPath));
}

/**
 * `<acceptanceRoot>/<compiledRoot>/selection.manifest.json`, absolute. The one
 * spelling the freshness gate and the run-report stamp share.
 */
export function selectionManifestPath(config: AttestConfig): string {
  return join(
    fileURLToPath(config.project.acceptanceRoot),
    config.project.compiledRoot,
    SELECTION_MANIFEST_FILENAME,
  );
}

/**
 * sha256 over the committed manifest's bytes on disk, or `null` when no
 * manifest is committed. Bytes, not the parsed document, so a reader can verify
 * the stamp with `shasum`.
 *
 * Only absence (ENOENT / ENOTDIR) folds to null. Any other read failure throws:
 * null means "no committed corpus", which would be false for a manifest that
 * exists but could not be read. `existsSync` cannot tell the two apart, so the
 * read itself is the probe.
 *
 * With the freshness gate on, the run records `CorpusRead.manifestHash` (the
 * bytes the gate verified) instead; this serves the gate-off path.
 */
export function committedSelectionManifestHash(config: AttestConfig): ContentHash | null {
  const manifestAbs = selectionManifestPath(config);
  let bytes: Buffer;
  try {
    bytes = readFileSync(manifestAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
  return sha256ContentHash(bytes);
}

/**
 * One line per verb address with the module specifier that implements it,
 * sorted so registration order cannot move the hash. Function bodies do not
 * participate: the manifest guards which addresses exist and where they live,
 * not driver implementation churn.
 */
export function driverRegistrySignature(drivers: readonly ResolvedDriver[]): ContentHash {
  const lines = drivers
    .flatMap((d) =>
      Object.keys(d.verbs).map((verb) => `${d.surface}/${d.moduleId}/${verb} ${d.specifier}`),
    )
    .sort();
  return sha256ContentHash(lines.join("\n"));
}

/**
 * Hash of the config that influences compile or expand and has no manifest
 * field of its own. `acceptanceRoot` is excluded on purpose: it is an absolute
 * machine-local URL and would make the manifest differ per checkout.
 */
export function appConfigHash(
  config: AttestConfig,
  fixtures?: readonly FixtureMetadata[],
): ContentHash {
  const identities = fixtureMetadata(fixtures ?? snapshotProjectFixtures(config.session.fixtures));
  const relevant: JsonValue = {
    ...(identities.length > 0 ? { fixtures: identities } : {}),
    compiledRoot: config.project.compiledRoot,
    personas: config.personas,
    requireFreshBeforeExpand: config.compiler.requireFreshBeforeExpand,
  };
  return sha256ContentHash(JSON.stringify(canonOpaque(relevant)));
}

export interface BuildSelectionManifestOptions {
  /** An execution snapshot avoids reopening inputs after the freshness check. */
  fixtures?: readonly FixtureMetadata[];
  config: AttestConfig;
  /** Absolute path form of config.project.acceptanceRoot (hash reads only). */
  acceptanceRoot: string;
  /**
   * Acceptance-relative POSIX paths of every discovered feature file and L2
   * doc, sorted by the caller.
   */
  inputPaths: readonly string[];
  drivers: readonly ResolvedDriver[];
}

export function buildSelectionManifest(opts: BuildSelectionManifestOptions): SelectionManifest {
  const { config, acceptanceRoot } = opts;
  return {
    version: SELECTION_MANIFEST_VERSION,
    compilerVersion: String(COMPILER_VERSION),
    runSpecVersion: RUN_SPEC_VERSION,
    matcherPolicy: { ambiguity: config.compiler.ambiguity },
    // Sorted: exclusion is set membership, so reordering tags must not flip
    // `verify` stale.
    excludedTags: [...config.compiler.excludedTags].sort(),
    phaseBuckets: {
      Given: config.compiler.phaseBuckets.Given,
      When: config.compiler.phaseBuckets.When,
      Then: config.compiler.phaseBuckets.Then,
    },
    corpusGlobs: [
      config.project.features,
      config.project.businessActions,
      config.project.verifications,
    ],
    inputs: opts.inputPaths.map((path) => ({
      path,
      hash: sha256ContentHashForFile(join(acceptanceRoot, path)),
    })),
    personaCorpus: {
      path: config.personas,
      hash: sha256ContentHashForFile(join(acceptanceRoot, config.personas)),
    },
    driverRegistrySignature: driverRegistrySignature(opts.drivers),
    appConfigHash: appConfigHash(config, opts.fixtures),
  };
}

// Structural levels use schema-declaration order; opaque subtrees get sorted
// keys via canonOpaque.
function orderedManifest(manifest: SelectionManifest): Record<string, unknown> {
  return {
    version: manifest.version,
    compilerVersion: manifest.compilerVersion,
    runSpecVersion: manifest.runSpecVersion,
    matcherPolicy: canonOpaque(manifest.matcherPolicy),
    excludedTags: manifest.excludedTags,
    phaseBuckets: canonOpaque(manifest.phaseBuckets),
    corpusGlobs: manifest.corpusGlobs,
    inputs: manifest.inputs.map((i) => ({ path: i.path, hash: i.hash })),
    personaCorpus: { path: manifest.personaCorpus.path, hash: manifest.personaCorpus.hash },
    driverRegistrySignature: manifest.driverRegistrySignature,
    appConfigHash: manifest.appConfigHash,
  };
}

/** Stable key order, 2-space indent, trailing LF: byte-identical for deep-equal input. */
export function serializeSelectionManifest(manifest: SelectionManifest): string {
  return `${JSON.stringify(orderedManifest(manifest), null, 2)}\n`;
}
