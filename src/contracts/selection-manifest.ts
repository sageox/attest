import { z } from "zod";
import { jsonObjectSchema, relativePathSchema } from "./json.js";
import { RUN_SPEC_VERSION } from "./run-spec.js";
import { parseVersioned } from "./version.js";

/**
 * selectionManifest v1: the fingerprint of every input that changes matching
 * or expansion. Runtime values (baseUrl, runId, temp dirs, secrets) are
 * structurally absent; they must never enter committed artifacts.
 */

export const SELECTION_MANIFEST_VERSION = 1;

export const contentHashSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, "content hashes are sha256:<64 lowercase hex>");

export type ContentHash = z.infer<typeof contentHashSchema>;

const fingerprintedInputSchema = z.strictObject({
  /** POSIX-style path relative to the acceptance root. */
  path: relativePathSchema,
  hash: contentHashSchema,
});

export const selectionManifestSchema = z.strictObject({
  version: z.literal(SELECTION_MANIFEST_VERSION),
  compilerVersion: z.string().min(1),
  runSpecVersion: z.literal(RUN_SPEC_VERSION),
  matcherPolicy: jsonObjectSchema,
  excludedTags: z.array(z.string().min(1)),
  phaseBuckets: z.record(z.string(), z.string()),
  corpusGlobs: z.array(z.string().min(1)),
  /** Feature file blobs and matched L2 docs. */
  inputs: z.array(fingerprintedInputSchema),
  // Personas are a manifest input so persona edits invalidate compiled plans
  // (ADR-003).
  personaCorpus: fingerprintedInputSchema,
  driverRegistrySignature: contentHashSchema,
  /** Hash of the app config subset that influences compile or expand. */
  appConfigHash: contentHashSchema,
});

export type SelectionManifest = z.infer<typeof selectionManifestSchema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseSelectionManifest(input: unknown): SelectionManifest {
  return parseVersioned(
    "selectionManifest",
    SELECTION_MANIFEST_VERSION,
    selectionManifestSchema,
    input,
  );
}
