import { z } from "zod";
import { FORBIDDEN_JSON_KEYS, findForbiddenKey, jsonObjectSchema } from "./json.js";
import { parseVersioned } from "./version.js";

/**
 * RunSpec v2: one L2 action or verification as structured verb calls.
 * `surface`, `module` and `verb` are literal identifiers resolved against the
 * driver registry at compile time; their grammars exclude every placeholder
 * syntax. Substitution applies to `body` string leaves and assertion
 * expressions: it changes operation data, never which code executes.
 */

export const RUN_SPEC_VERSION = 2;

// None of $, {, } are in any character class, so placeholders are rejected
// structurally.
const KEBAB_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// Module ids are POSIX-style relative ids derived from driver file paths,
// so they may contain / between kebab segments.
const MODULE_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*)*$/;
// Verbs are exported driver function names, so camelCase (e.g.
// "getSignedInState") rather than kebab-case.
const VERB_ID_RE = /^[a-z][a-zA-Z0-9]*$/;

const LITERAL_ADDRESS_MSG =
  "call addresses are literal identifiers; placeholders ($VAR, {{var}}, ${...}) are rejected";

export const surfaceIdSchema = z
  .string()
  .regex(KEBAB_SLUG_RE, `surface must be a kebab-case id — ${LITERAL_ADDRESS_MSG}`);

export const moduleIdSchema = z
  .string()
  .regex(MODULE_ID_RE, `module must be a kebab-case path id — ${LITERAL_ADDRESS_MSG}`);

export const verbIdSchema = z
  .string()
  .regex(VERB_ID_RE, `verb must be a camelCase identifier — ${LITERAL_ADDRESS_MSG}`);

/** Reused wherever a kebab-case slug is the whole grammar (L2 ids, executor ids). */
export const slugSchema = z.string().regex(KEBAB_SLUG_RE, "must be a kebab-case slug");

export const callAddressSchema = z.strictObject({
  surface: surfaceIdSchema,
  module: moduleIdSchema,
  verb: verbIdSchema,
});

export type CallAddress = z.infer<typeof callAddressSchema>;

// 64 KiB serialized. Bodies are form-fill-sized operation inputs; anything
// larger is evidence/blob traffic that belongs in artifacts, not in a
// compiled, reviewable, checked-in RunSpec.
export const MAX_OPERATION_BODY_BYTES = 65_536;

/**
 * String leaves may be literals or whole-string `$UPPER` placeholders; there
 * is no interpolation inside larger strings. The guard runs on the raw input
 * before the record schema: z.record rebuilds the object by property
 * assignment, so an own `__proto__` key vanishes from the output where no
 * later refine can see it.
 */
const bodySafetyGuard = z.unknown().superRefine((raw, ctx) => {
  const forbidden = findForbiddenKey(raw, "body");
  if (forbidden) {
    ctx.addIssue({
      code: "custom",
      message: `prototype-pollution key rejected at ${forbidden}`,
    });
    return;
  }
  let bytes: number;
  try {
    // TextEncoder, not Buffer.byteLength: this module is reachable from the
    // dashboard SPA bundle, where no node global exists.
    bytes = new TextEncoder().encode(JSON.stringify(raw)).length;
  } catch {
    // Cyclic input: fail here so the pipe never hands a cycle to the lazy
    // recursive jsonObjectSchema, which would overflow the stack.
    ctx.addIssue({ code: "custom", message: "body must be acyclic JSON" });
    return;
  }
  if (bytes > MAX_OPERATION_BODY_BYTES) {
    ctx.addIssue({
      code: "custom",
      message: `body is ${bytes} bytes; limit is ${MAX_OPERATION_BODY_BYTES}`,
    });
  }
});

export const operationBodySchema = bodySafetyGuard.pipe(jsonObjectSchema);

// A bounded grammar over the result envelope, not a general expression language:
//   <selector> (== | !=) <literal>
//   selector: .ident(.ident | [n])*        e.g. .data.items[0].id
//   literal:  true | false | null | number | "string" | $UPPER placeholder
// Widen the regex here and the evaluator together, never one without the other.
const SELECTOR_RE_SRC = String.raw`\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*`;
const LITERAL_RE_SRC = String.raw`(?:true|false|null|-?\d+(?:\.\d+)?|"[^"\\]*"|\$[A-Z][A-Z0-9_]*)`;
const ASSERT_EXPR_RE = new RegExp(`^${SELECTOR_RE_SRC} (?:==|!=) ${LITERAL_RE_SRC}$`);

export const assertionSchema = z.strictObject({
  expr: z
    .string()
    .regex(ASSERT_EXPR_RE, "expr must match the bounded grammar: <.selector> ==|!= <literal>"),
  /** Human-readable intent, required so every failure names what it checked. */
  check: z.string().min(1),
});

export type RunSpecAssertion = z.infer<typeof assertionSchema>;

// Runtime-owned keys a RunSpec may never overwrite.
export const RESERVED_EXPORT_NAMES: readonly string[] = Object.freeze([
  "RUN_ID",
  "SCENARIO_ID",
  "SESSION_ID",
  "PERSONA",
]);

const EXPORT_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const EXPORT_SELECTOR_RE = new RegExp(`^${SELECTOR_RE_SRC}$`);

export const exportNameSchema = z
  .string()
  .regex(EXPORT_NAME_RE, "export names are UPPER_SNAKE identifiers")
  .refine((name) => !RESERVED_EXPORT_NAMES.includes(name), {
    message: `reserved runtime export names cannot be overwritten: ${RESERVED_EXPORT_NAMES.join(", ")}`,
  });

export const exportSelectorSchema = z
  .string()
  .regex(EXPORT_SELECTOR_RE, "export values are bounded selectors over the result envelope");

// Guards the raw exports object for the same reason as bodySafetyGuard.
// `constructor`, `prototype` and every lowercase name are already rejected by
// EXPORT_NAME_RE; only `__proto__` slips the record.
const exportsSafetyGuard = z.unknown().superRefine((raw, ctx) => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      ctx.addIssue({
        code: "custom",
        message: `prototype-pollution key rejected as export name: ${key}`,
      });
    }
  }
});

/**
 * `{ private: "<key>" }` binds the value the verb handed over with
 * `ctx.exportPrivate(key, value)` to the export name. The value never enters
 * the result envelope; the runner keeps it in host memory, substitutes it only
 * into operation bodies (never assertions, whose substituted text is recorded
 * in the report), and records the body leaf as `<private:NAME>`. Keys use the
 * verb-name grammar: they name driver data, not scenario variables.
 */
export const privateExportSchema = z.strictObject({
  private: z
    .string()
    .regex(VERB_ID_RE, "private export keys are camelCase identifiers set by ctx.exportPrivate"),
});

export type PrivateExport = z.infer<typeof privateExportSchema>;

/** A selector over the result envelope (public) or a private export binding. */
export const exportSourceSchema = z.union([exportSelectorSchema, privateExportSchema]);

export type ExportSource = z.infer<typeof exportSourceSchema>;

export const runSpecExportsSchema = exportsSafetyGuard.pipe(
  z.record(exportNameSchema, exportSourceSchema),
);

export const runSpecOperationSchema = z.strictObject({
  call: callAddressSchema,
  body: operationBodySchema.optional(),
  // Absent assertions leave the implicit `status == "completed"` gate.
  assert: z.array(assertionSchema).min(1).optional(),
  exports: runSpecExportsSchema.optional(),
});

export type RunSpecOperation = z.infer<typeof runSpecOperationSchema>;

export const runSpecV2Schema = z.strictObject({
  version: z.literal(RUN_SPEC_VERSION),
  /** The single L2 document this RunSpec belongs to. */
  source: z.strictObject({
    kind: z.enum(["action", "verification"]),
    id: slugSchema,
  }),
  operations: z.array(runSpecOperationSchema).min(1),
});

export type RunSpecV2 = z.infer<typeof runSpecV2Schema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseRunSpecV2(input: unknown): RunSpecV2 {
  return parseVersioned("RunSpec", RUN_SPEC_VERSION, runSpecV2Schema, input);
}
