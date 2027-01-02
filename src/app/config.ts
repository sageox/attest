import { z } from "zod";
import {
  FORBIDDEN_JSON_KEYS,
  findForbiddenKey,
  pathSegmentSchema,
  relativePathSchema,
} from "../contracts/json.js";
import { stepPhaseSchema } from "../contracts/report.js";
import { runPlanStepSchema } from "../contracts/run-plan.js";
import { RUN_SPEC_VERSION, assertionSchema } from "../contracts/run-spec.js";
import { captureGroupCount } from "../publication/admission.js";
import type { SessionProvider } from "../runtime/orchestrator/provider.js";
import { AttestError, offense } from "./errors.js";
import { projectFixturesSchema } from "./fixtures.js";

// The config is an in-process object, not a wire contract: it holds live URLs
// and the provider instance, and never crosses the VM boundary.

// ADR-003 made these always-on contract. They are rejected by name so the
// diagnostic points at the ADR instead of a generic "unrecognized key".
const DROPPED_RUNNER_FLAGS = ["multiPersona", "gangScheduling", "callerAssertedOutcome"] as const;

const projectSchema = z.strictObject({
  name: z.string().min(1),
  acceptanceRoot: z.instanceof(URL),
  // Globs relative to acceptanceRoot, in the `<dir>/**/*.<ext>` shape the
  // compiler supports. relativePathSchema because the base directory is joined
  // onto acceptanceRoot and written verbatim into selection.manifest.json: an
  // absolute or `..` base would escape the root or leak a host path.
  features: relativePathSchema,
  businessActions: relativePathSchema,
  verifications: relativePathSchema,
  // Joined onto acceptanceRoot for artifact writes and for orphan pruning,
  // which deletes stale *.plan.json files under it. A `..` here would point
  // that delete at a sibling tree, so it must be a contained relative path.
  compiledRoot: relativePathSchema,
});

const phaseBucketSchema = z.strictObject({
  Given: z.string().min(1),
  When: z.string().min(1),
  Then: z.string().min(1),
});

const compilerSchema = z.strictObject({
  excludedTags: z.array(z.string().min(1)),
  phaseBuckets: phaseBucketSchema,
  // `fail` rejects an ambiguous feature-to-L2 match; `warn`
  // records it and picks the first.
  ambiguity: z.enum(["fail", "warn"]),
  requireFreshBeforeExpand: z.boolean(),
  // The one RunSpec version this build can emit.
  runSpecVersion: z.literal(RUN_SPEC_VERSION),
});

const evidenceSchema = z.strictObject({
  runsRoot: z.string().min(1),
  cacheRoot: z.string().min(1),
  /**
   * How many of the newest finished runs stay plain files. `exec` packs older
   * ones into `<runId>.attestpack`; `"all"` never packs. At least one, because
   * the run that just ended is what people and agents open next.
   */
  plainRuns: z.union([z.number().int().positive(), z.literal("all")]).optional(),
});

// A name with `=`, whitespace or a leading digit cannot be set in any
// substrate's environment; reject it here rather than deep inside provisioning.
const envNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a POSIX environment variable name");

// A bare host, optionally with a port, never a URL. A mis-declared entry would
// not come back as a diagnostic: blocked requests surface as ordinary
// connection errors (ADR-004 decision 6) and read as an application bug.
//
// A leading `*.` label is the only wildcard. A bare `*` is an allow-all that
// the run report would record as an enforced allowlist, and an interior
// wildcard matches nothing in any substrate grammar.
const allowHostSchema = z
  .string()
  .regex(
    /^(\*\.)?[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(:\d+)?$/,
    "allowHosts entries are bare hosts (`api.example.com`, `api.example.com:8443`, `*.example.com`), not URLs: no scheme, path, or whitespace, and no bare `*` (an allow-all is not an allowlist)",
  );

/**
 * The portable half of user configuration (ADR-004 decision 7): fields every
 * backend can honor. Backend-specific settings live in the adapter factory.
 */
const sessionSchema = z
  .strictObject({
    /**
     * Where the system under test lives, passed to the adapter verbatim
     * (decision 4): any normalization here would be wrong for some backend.
     */
    baseUrl: z.string().min(1).optional(),
    fixtures: projectFixturesSchema.default([]),
    /** Plain, non-sensitive environment values: name -> value (decision 5). */
    env: z.record(envNameSchema, z.string()).default({}),
    /**
     * Approved secret names, never values (decision 5). The adapter resolves
     * each one through its substrate's secret mechanism.
     */
    secretNames: z.array(envNameSchema).default([]),
    /** Hosts the session may reach. Empty by default (decision 6). */
    allowHosts: z.array(allowHostSchema).default([]),
    /**
     * Grants the session unrestricted egress, for a plain-HTTP app under test
     * (ADR-005). A named field rather than a `*` entry so the run report records
     * `network.unrestricted: true` and an allow-all run cannot be read as
     * deny-all. Only `true` or absent, so each posture has one spelling.
     */
    allowAllHosts: z.literal(true).optional(),
  })
  .check((ctx) => {
    // A name in both channels is ambiguous: the adapter would get a plain value
    // and a request to resolve it as a secret.
    const both = ctx.value.secretNames.filter((name) => Object.hasOwn(ctx.value.env, name));
    if (both.length > 0) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["secretNames"],
        message: `${both.join(", ")} declared as both a plain env value and an approved secret name; a name belongs to exactly one channel`,
      });
    }
    // The per-host allowlist matches TLS SNI, so with even one host listed a
    // plain-HTTP request to it hangs instead of failing. The two postures
    // cannot compose.
    if (ctx.value.allowAllHosts === true && ctx.value.allowHosts.length > 0) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["allowAllHosts"],
        message: `allowAllHosts cannot be combined with allowHosts entries (declared: ${ctx.value.allowHosts.join(", ")}). The per-host allowlist matches TLS SNI, so it governs HTTPS only — with even one host listed, a plain-HTTP request to it hangs silently instead of failing. Keep the allowlist and serve everything over HTTPS, or drop the entries and keep allowAllHosts: true (unrestricted egress, recorded as network.unrestricted in the run report).`,
      });
    }
  });

export type SessionConfig = z.infer<typeof sessionSchema>;

// Validated as an instance, not parsed as data. Typed at the SessionProvider
// seam and nothing narrower: core must not name a backend (decision 1).
const sessionProviderSchema = z.custom<SessionProvider>(
  (v) =>
    v !== null &&
    typeof v === "object" &&
    typeof (v as { provision?: unknown }).provision === "function",
  { error: "provider must implement SessionProvider (an object with a `provision` method)" },
);

/**
 * A RunPlan step whose assertions are required. The implicit "verb completed"
 * gate is not enough for a warm-up: a stalled path also completes (an SSR
 * response arrives while the client bundle is still compiling).
 */
const warmupOperationSchema = runPlanStepSchema.extend({
  assert: z.array(assertionSchema).min(1),
});

const warmupStepSchema = z.strictObject({
  phase: stepPhaseSchema,
  stepText: z.string().min(1),
  operations: z.array(warmupOperationSchema).min(1),
});

export type WarmupStep = z.infer<typeof warmupStepSchema>;

/**
 * The project's pre-dispatch warm-up: one disposable scenario `attest exec`
 * runs through the real session path before the visible run is allocated, so a
 * cold system under test does not fail the first feature scenario. A failure
 * blocks the round (exit 2).
 *
 * RunPlan-shaped rather than Gherkin: it is never compiled, never in the
 * corpus and never in the run report. Call addresses are literal and resolved
 * against the driver registry before any session exists.
 */
export const warmupPlanSchema = z.strictObject({
  /** Names the warm-up in the blocked/passed line. */
  scenario: z.string().min(1),
  /**
   * The session actor: a label, not a persona-corpus key. Segment-shaped
   * because the runner keys the session's evidence directory on it.
   */
  persona: pathSegmentSchema,
  steps: z.array(warmupStepSchema).min(1),
});

export type WarmupPlan = z.infer<typeof warmupPlanSchema>;

/**
 * The publication run map (`screens.json`). Screens are grouped by the
 * deterministic rule only. `modelJudgments` reserves the opt-in for
 * model-assisted grouping, so only `false` parses.
 */
const screensSchema = z.strictObject({
  modelJudgments: z.literal(false, {
    error:
      "screens.modelJudgments is not available yet: the run map groups screens by the deterministic rule only",
  }),
});

/**
 * `firstParentReferences` extracts the reference (ticket id, session id) from
 * each first-parent commit message through its one capture group. Absent, the
 * history is shas only.
 */
const publicationSchema = z.strictObject({
  firstParentReferences: z
    .instanceof(RegExp)
    .refine((pattern) => captureGroupCount(pattern) === 1, {
      error: "publication.firstParentReferences must have exactly one capture group, the reference",
    })
    .optional(),
});

/**
 * A system under test `attest exec` starts on the host before the warm-up and
 * stops on every exit path. It changes no networking: each session still
 * reaches `session.baseUrl` exactly as it would if you had started the system
 * yourself.
 */
const systemUnderTestSchema = z.strictObject({
  /** Executable, resolved on PATH; never run through a shell. */
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Working directory. A relative string resolves against the app directory. */
  cwd: z.union([z.instanceof(URL), z.string().min(1)]).optional(),
  /** Added to the host environment. Approved secret values are never added. */
  env: z.record(envNameSchema, z.string()).default({}),
  ready: z.strictObject({
    /** Polled from the host until it answers 2xx or 3xx. */
    url: z.url({ protocol: /^https?$/, error: "ready.url must be an http:// or https:// URL" }),
    // Two minutes: a dev server's first compile (Next.js, Vite with a cold
    // cache) routinely takes most of a minute on a CI runner.
    timeoutMs: z.number().int().positive().default(120_000),
  }),
  /** When `ready.url` already answers, use it and neither start nor stop anything. */
  reuseExisting: z.boolean().optional(),
});

export type SystemUnderTestConfig = z.infer<typeof systemUnderTestSchema>;

/**
 * A named selection for `attest exec --suite <name>`. Each field narrows like
 * the matching CLI selector, and the whole suite ANDs with the CLI selectors.
 */
const suiteSchema = z.strictObject({
  /** Feature paths, globs or directories, resolved against the acceptance root. */
  scope: z.array(z.string().min(1)).min(1).optional(),
  tags: z.array(z.string().min(1)).min(1).optional(),
  scenarios: z.array(z.string().min(1)).min(1).optional(),
});

export type SuiteConfig = z.infer<typeof suiteSchema>;

// A word, so `--suite <name>` never needs quoting and a name never reads as a
// flag or a path.
const suiteNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "suite names are letters, digits, '.', '_' and '-'");

export const attestConfigSchema = z.strictObject({
  project: projectSchema,
  compiler: compilerSchema,
  // A project-corpus path (ADR-003); the framework never embeds a persona table.
  personas: z.string().min(1),
  evidence: evidenceSchema,
  // `.prefault({})`, not `.default({})`: Zod 4's `default` returns the literal
  // `{}` without parsing it, so the nested field defaults would be missing.
  session: sessionSchema.prefault({}),
  provider: sessionProviderSchema.optional(),
  // Not part of `appConfigHash`: the warm-up affects neither compile nor
  // expand, so editing it must not make committed artifacts stale.
  warmup: warmupPlanSchema.optional(),
  // Not part of `appConfigHash`: it shapes publication only.
  screens: screensSchema.optional(),
  // Not part of `appConfigHash`, for the same reason.
  publication: publicationSchema.optional(),
  // Neither is part of `appConfigHash`: both shape what exec runs around and
  // selects, never what compile emits.
  systemUnderTest: systemUnderTestSchema.optional(),
  suites: z.record(suiteNameSchema, suiteSchema).optional(),
});

export type AttestConfig = z.infer<typeof attestConfigSchema>;

/**
 * Rejects ADR-003 runner flags with a targeted diagnostic before the strict
 * parse, which would report them as anonymous "unrecognized key" errors.
 */
export function parseAttestConfig(raw: unknown): AttestConfig {
  if (raw !== null && typeof raw === "object") {
    for (const flag of DROPPED_RUNNER_FLAGS) {
      if (Object.hasOwn(raw, flag)) {
        throw AttestError.of(
          offense(
            "attest.config.dropped-runner-flag",
            `createAttestApp config carries "${flag}", a runner flag dropped by ADR-003 (runner semantics are contract, not configuration): the behavior is always-on. Remove it; configure persona corpus via \`personas\` and gang timers on the orchestrator.`,
            flag,
          ),
        );
      }
    }
    // z.record rebuilds by property assignment, so an own `__proto__` under a
    // subtree with user-chosen keys would be dropped with no diagnostic. Swept
    // on the raw value, before the parse.
    const forbidden = (["session", "systemUnderTest", "suites"] as const)
      .map((key) => findForbiddenKey((raw as Record<string, unknown>)[key], key))
      .find((path) => path !== undefined);
    if (forbidden) {
      throw AttestError.of(
        offense(
          "attest.config.forbidden-key",
          `createAttestApp config carries a prototype-pollution key at ${forbidden}; ${[...FORBIDDEN_JSON_KEYS].join(", ")} are rejected (record parsing drops them silently)`,
          forbidden,
        ),
      );
    }
  }
  const parsed = attestConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        "attest.config.invalid",
        `createAttestApp config is invalid: ${z.prettifyError(parsed.error)}`,
        "config",
      ),
    );
  }
  return parsed.data;
}
