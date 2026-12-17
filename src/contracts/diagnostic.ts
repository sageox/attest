import { z } from "zod";
import { viewNameSchema } from "./inventory.js";
import { jsonObjectSchema, relativePathSchema } from "./json.js";

export const DIAGNOSTIC_SEVERITIES = ["info", "warning", "error"] as const;

// Dotted/kebab machine code, e.g. "attest.dispatch.unknown-executor".
const DIAGNOSTIC_CODE_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

export const diagnosticSchema = z.strictObject({
  severity: z.enum(DIAGNOSTIC_SEVERITIES),
  code: z.string().regex(DIAGNOSTIC_CODE_RE, "diagnostic code must be a dotted/kebab identifier"),
  message: z.string().min(1),
  detail: jsonObjectSchema.optional(),
});

export type Diagnostic = z.infer<typeof diagnosticSchema>;

// An open slug, not an enum: custom executors declare their own capture kinds.
const EVIDENCE_KIND_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export const evidenceRefSchema = z.strictObject({
  kind: z.string().regex(EVIDENCE_KIND_RE, "evidence kind must be a kebab-case slug"),
  /** Relative to its own session's evidence root
   * (`runs/<runId>/scenarios/<scenarioInstanceId>/<persona>/`), never the run or
   * scenario root: gang scenarios repeat identical relative paths per persona. */
  path: relativePathSchema,
  label: z.string().min(1).optional(),
  /** Set on a `view-screenshot` ref: the emulated view (ADR-009 D8) it shows. */
  view: viewNameSchema.optional(),
});

export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
