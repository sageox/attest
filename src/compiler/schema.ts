// Contract for `<compiledRoot>/<feature>.plan.json`. Every object is strict, and
// runtime-only keys (baseUrl, runId, forceFail) and timestamp-shaped keys are
// refused at any depth so a committed plan stays deterministic.

import { z } from "zod";

import { deviceProfileNameSchema } from "../contracts/device-profile.js";
import { runSpecV2Schema } from "../contracts/run-spec.js";

// The schema checks only the shape of the `planContract` stamp; the verifier
// compares stamps, so a mismatch is a verdict, not an unparseable file.
export const ARTIFACT_SCHEMA_VERSION = 1;
export const COMPILER_VERSION = 1;

// Subdirectories are allowed: the corpus loader walks its dirs recursively.
// Which top-level dir the path must live under is checked separately
// (scanL2CorpusDirs) because the corpus is relocatable via config.
const L2FilePathSchema = z
  .string()
  .min(1)
  .regex(
    // Each "/"-separated segment: first char is neither "." (blocks ".." and
    // dotfiles) nor "/" (blocks a leading "/" absolute path); the rest carry no
    // "/". Final segment ends in ".md".
    /^(?:[^./][^/]*\/)*[^./][^/]*\.md$/,
    'source.l2File must be a relative .md path with no leading-dot segments and no ".." traversal',
  );

// Runtime fields stamped at dispatch (baseUrl, runId) or a test-only hook
// (forceFail): a committed artifact carrying them could redirect a run or
// force a failure.
const FORBIDDEN_EXACT = new Set(["baseurl", "runid", "forcefail"]);

// A stamped time breaks byte-identical recompiles. Case-sensitive on the `At`
// suffix so words that merely end in "at" (e.g. "format") are not swept up.
function isTimestampKey(key: string): boolean {
  if (/At$/.test(key)) return true; // compiledAt, createdAt, startedAt
  if (/_at$/.test(key)) return true; // created_at, updated_at
  return ["timestamp", "datetime", "date", "time", "epoch"].includes(key.toLowerCase());
}

// Values under these keys are author-controlled data (request bodies, Examples
// columns) that may legitimately hold names like `scheduledAt` or `date`, so
// the forbidden-key scan does not descend into them. Every structural level,
// including a runspec operation, is still scanned.
const OPAQUE_PAYLOAD_KEYS = new Set(["body", "exports", "params", "rows"]);

function scanForbiddenKeys(
  value: unknown,
  ctx: z.RefinementCtx,
  path: (string | number)[] = [],
): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForbiddenKeys(v, ctx, [...path, i]));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const key of Object.getOwnPropertyNames(value)) {
    const here = [...path, key];
    const lower = key.toLowerCase();
    if (FORBIDDEN_EXACT.has(lower)) {
      ctx.addIssue({
        code: "custom",
        path: here,
        message: `forbidden key "${key}": baseUrl / runId / forceFail are runtime-only and must never appear in a committed compiled plan (§3.2)`,
      });
    } else if (isTimestampKey(key)) {
      ctx.addIssue({
        code: "custom",
        path: here,
        message: `forbidden timestamp-shaped key "${key}": compiled plans carry no timestamps — they break byte-identical recompiles; git history records "when" (§3.2)`,
      });
    }
    if (!OPAQUE_PAYLOAD_KEYS.has(key)) {
      scanForbiddenKeys((value as Record<string, unknown>)[key], ctx, here);
    }
  }
}

const OidSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, "oid must be a 40-char lowercase git blob SHA-1");

const FingerprintInputSchema = z
  .object({
    path: z.string().min(1),
    oid: OidSchema,
  })
  .strict();

const FingerprintSchema = z
  .object({
    inputs: z.array(FingerprintInputSchema).min(1),
  })
  .strict();

const ExcludedSchema = z
  .object({
    name: z.string().min(1),
    index: z.number().int().nonnegative(),
    tags: z.array(z.string().min(1)),
    reason: z.enum(["tag", "unmatched-step"]),
    stepText: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.reason === "unmatched-step" && val.stepText === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["stepText"],
        message: 'excluded reason "unmatched-step" must record the offending stepText',
      });
    }
    if (val.reason === "tag" && val.stepText !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["stepText"],
        message:
          'excluded reason "tag" is a whole-scenario exclusion and must not carry a stepText',
      });
    }
  });

// `source`: a compile-time `capture`, a Scenario Outline `outline-row`, or an
// exec-time `caller` (`--var`).
const ScenarioInputSchema = z
  .object({
    name: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, "input name must be an UPPERCASE identifier ($VAR convention)"),
    source: z.enum(["capture", "outline-row", "caller"]),
    required: z.boolean(),
  })
  .strict();

// `variant` is the matched alias's bucket. The bucket vocabulary is open, so
// this is a non-empty string, not an enum.
const StepSourceSchema = z
  .object({
    l2File: L2FilePathSchema,
    variant: z.string().min(1),
    alias: z.string().min(1),
  })
  .strict();

// The persona names its session's evidence directory verbatim, so it must be a
// safe path segment. Constraining the identifier keeps the persona-to-directory
// mapping injective, with no sanitizer that could fold two personas into one
// directory or open a `../` traversal.
export const PERSONA_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// superRefine, not .regex, so the refusal names the offending persona.
const PersonaSchema = z.string().superRefine((val, ctx) => {
  if (!PERSONA_PATTERN.test(val)) {
    ctx.addIssue({
      code: "custom",
      message: `persona "${val}" is not a portable identifier: personas must match [A-Za-z0-9_-]{1,64} because the persona names its session's evidence directory verbatim`,
    });
  }
});

const StepSchema = z
  .object({
    // And/But/* steps carry the phase of the nearest preceding concrete keyword.
    phase: z.enum(["given", "when", "then"]),
    stepText: z.string().min(1),
    persona: PersonaSchema,
    // The device a step names for its actor ("... on Sam's phone"); absent on
    // every step without the phrase, so those artifacts are unchanged.
    device: deviceProfileNameSchema.optional(),
    source: StepSourceSchema,
    // A spec carrying `forceFail` is rejected by the forbidden-key scan, not here.
    spec: runSpecV2Schema,
    // Captures: uppercased placeholder name to bound value. Opaque to the
    // forbidden-key scan.
    params: z
      .record(
        z
          .string()
          .regex(
            /^[A-Z][A-Z0-9_]*$/,
            "param key must be an UPPERCASE identifier ($VAR convention)",
          ),
        z.string(),
      )
      .optional(),
  })
  .strict();

const ScenarioSchema = z
  .object({
    name: z.string().min(1),
    // Duplicate scenario names are legal Gherkin; (index, name) keys a scenario.
    index: z.number().int().nonnegative(),
    rule: z.string().min(1).nullable(),
    tags: z.array(z.string().min(1)),
    inputs: z.array(ScenarioInputSchema),
    // Scenario Outline Examples, unexpanded: one record per row keyed by column
    // header. `null` for a plain scenario.
    rows: z.array(z.record(z.string().min(1), z.string())).nullable(),
    steps: z.array(StepSchema).min(1),
  })
  .strict()
  .superRefine((val, ctx) => {
    // The same name captured in two steps is not a collision (binding is
    // per-step), so the declaration lists each name once.
    const seen = new Set<string>();
    val.inputs.forEach((input, i) => {
      if (seen.has(input.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["inputs", i, "name"],
          message: `duplicate declared input "${input.name}": the inputs signature must list each variable exactly once`,
        });
      }
      seen.add(input.name);
    });
  });

const StructuralPlanArtifactSchema = z
  .object({
    schemaVersion: z.number().int().positive(),
    planContract: z.string().min(1),
    compilerVersion: z.number().int().positive(),
    feature: z.string().min(1),
    featureName: z.string().min(1),
    fingerprint: FingerprintSchema,
    excluded: z.array(ExcludedSchema),
    scenarios: z.array(ScenarioSchema),
  })
  .strict();

// The standard layout. A project may relocate its corpus via config, so
// corpus-dir membership is parameterized.
export const DEFAULT_CORPUS_DIRS = ["business-actions", "verifications"] as const;

// Runs on the raw artifact before the structural stage, so it navigates
// defensively.
function scanL2CorpusDirs(
  value: unknown,
  corpusDirs: readonly string[],
  ctx: z.RefinementCtx,
): void {
  const scenarios = (value as { scenarios?: unknown } | null)?.scenarios;
  if (!Array.isArray(scenarios)) return;
  const under = (p: string) => corpusDirs.some((d) => p === d || p.startsWith(`${d}/`));
  scenarios.forEach((sc, si) => {
    const steps = (sc as { steps?: unknown } | null)?.steps;
    if (!Array.isArray(steps)) return;
    steps.forEach((st, ti) => {
      const l2 = (st as { source?: { l2File?: unknown } } | null)?.source?.l2File;
      if (typeof l2 === "string" && !under(l2)) {
        ctx.addIssue({
          code: "custom",
          path: ["scenarios", si, "steps", ti, "source", "l2File"],
          message: `source.l2File "${l2}" is not under a configured corpus dir (${corpusDirs.join(
            ", ",
          )})`,
        });
      }
    });
  });
}

// The scans run first: `.pipe` runs the structural stage only when they find
// nothing, so a forbidden key reports its named message instead of being buried
// under strictness errors.

export function makePlanArtifactSchema(corpusDirs: readonly string[] = DEFAULT_CORPUS_DIRS) {
  return z
    .unknown()
    .superRefine((raw, ctx) => {
      scanForbiddenKeys(raw, ctx);
      scanL2CorpusDirs(raw, corpusDirs, ctx);
    })
    .pipe(StructuralPlanArtifactSchema);
}

export const PlanArtifactSchema = makePlanArtifactSchema();

export type PlanArtifact = z.infer<typeof StructuralPlanArtifactSchema>;
export type PlanArtifactScenario = PlanArtifact["scenarios"][number];
export type PlanArtifactStep = PlanArtifactScenario["steps"][number];
export type PlanArtifactExcluded = PlanArtifact["excluded"][number];
export type PlanArtifactInput = PlanArtifactScenario["inputs"][number];
