import { z } from "zod";
import { diagnosticSchema, evidenceRefSchema } from "./diagnostic.js";
import { controlCaptureSchema } from "./inventory.js";
import { jsonValueSchema } from "./json.js";
import { parseVersioned } from "./version.js";

/**
 * The daemon-to-runner transport for one verb invocation result. The daemon
 * wraps the driver's result; drivers never construct envelopes. `status` is
 * infrastructure lifecycle only: a `completed` envelope carrying an HTTP 404
 * body is normal, and the RunSpec assertion decides business pass/fail.
 */

export const RUNTIME_ENVELOPE_VERSION = 1;

export const runtimeEnvelopeStatusSchema = z.enum(["completed", "failed", "timeout"]);

export type RuntimeEnvelopeStatus = z.infer<typeof runtimeEnvelopeStatusSchema>;

/**
 * What one LLM-capable call (a Stagehand `act`/`extract`) spent. A record is
 * emitted even when the call spent nothing: an all-zero record marks a call
 * that ran against a configured model and never reached it (a plan-cache hit),
 * as opposed to a call no meter watched. `goto` and the dry-run stub emit none.
 *
 * Cost is absent on purpose: the reducer derives it from the rate table in
 * src/events/pricing.ts, keeping the billable facts (tokens) separate from a
 * number that changes when a published rate does.
 */
export const llmUsageSchema = z.strictObject({
  /** Verbatim from the provider. Whether it contains `cachedInputTokens` is
   *  provider-dependent; see that field. */
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  /**
   * Cache-read input tokens, verbatim from the provider. Not universally a
   * subset of `promptTokens`: Anthropic's `input_tokens` excludes cache reads,
   * so a cache-warm call can report `promptTokens: 12` beside
   * `cachedInputTokens: 4000`; OpenAI's `prompt_tokens` includes them. Never
   * compute `promptTokens - cachedInputTokens` or their ratio.
   */
  cachedInputTokens: z.number().int().nonnegative(),
  /** Wall-clock inference time this call spent inside the provider, in ms. */
  inferenceTimeMs: z.number().nonnegative(),
  /** The model id exactly as configured (`anthropic/claude-sonnet-5`); one run
   *  may configure several. */
  model: z.string().min(1),
});

export type LlmUsage = z.infer<typeof llmUsageSchema>;

/**
 * One concrete action a sub-action's LLM plan resolved to (Stagehand's
 * `Action` shape). `arguments` are recorded after variable values are redacted
 * to `%name%` at the producer (src/executors/web.ts): the raw values may be
 * credentials.
 */
export const subActionResolvedActionSchema = z.strictObject({
  method: z.string(),
  arguments: z.array(z.string()),
  /** The selector/xpath the plan targeted; null when the library reported none. */
  selector: z.string().nullable(),
  /** The element description the LLM resolved ("textbox: Work email"). */
  description: z.string().nullable(),
});

export type SubActionResolvedAction = z.infer<typeof subActionResolvedActionSchema>;

/**
 * What the page was when a web sub-action's screenshot was taken; the
 * publication's run map (`screens.json`) places the screenshot by these. Every
 * field is data-free, because the map groups one screen across personas:
 *  - `route` is the URL path only, with id-like segments templated to `:id`
 *    and type-prefixed ids to `<type>_:id`;
 *  - `structHash` is 16 hex of sha256 over an accessibility outline with every
 *    text and attribute value stripped, or `""` when the page had none;
 *  - `title` is `document.title`, redacted like the label.
 *
 * A screen the `screen` executor rendered carries `surface` (absent means a
 * web page): `email` is placed by `/mail/<slug>` and its masked subject, `tui`
 * by its command line (the route, not a path) and its first non-empty line.
 * `native` is a native app or desktop screen an executor wrote through its
 * evidence writer, placed by `/<stable screen name>` (ADR-008 D5). The set is
 * core-owned: each kind needs a grouping rule every run-map reader knows.
 *
 * A web page opened from a `file://` URL carries `scheme: "file"`, no `host`,
 * and its URL path untemplated as the route (absent `scheme` means http(s)). Its
 * route is a filesystem path, so the export publishes it only when it names a
 * declared session fixture.
 */
export const subActionPageSchema = z.strictObject({
  surface: z.enum(["email", "tui", "native"]).optional(),
  scheme: z.literal("file").optional(),
  route: z.string().min(1),
  title: z.string(),
  viewport: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  /** A visible alert/alertdialog (or aria-live=assertive) region held text. */
  alert: z.boolean(),
  structHash: z.string().regex(/^(?:[0-9a-f]{16})?$/),
  /**
   * The page's `host` (name and port). Local report only: the export turns it
   * into a site label so a published map never carries a deployment's host
   * names.
   */
  host: z.string().min(1).max(255).optional(),
});

export type SubActionPage = z.infer<typeof subActionPageSchema>;

/**
 * One dispatched executor action within a verb invocation. The dispatch router
 * (src/app/dispatch.ts) records one for every dispatched action and owns
 * `seq`, `status`, `durationMs` and the evidence refs; the executor
 * contributes the rest through `ExecutorOutcome.subAction`. `llm` is non-null
 * exactly when the action is LLM-driven: its presence earns the report's
 * "Stagehand LLM" badge.
 */
export const subActionRecordSchema = z.strictObject({
  /** 1-based dispatch position within the verb invocation. */
  seq: z.number().int().positive(),
  /** The executor that ran it ("web", "cli", "rest-api", a custom id). */
  executor: z.string().min(1),
  /** The action kind ("goto", "act", "extract", "run", …). */
  kind: z.string().min(1),
  /** Human-readable description ("Fill the email address field"). Falls back
   *  to the action's own key text when the driver authored none. */
  label: z.string().min(1),
  status: runtimeEnvelopeStatusSchema,
  durationMs: z.number().nonnegative(),
  /** Why the action failed/timed out; null on a completed action. */
  failureMessage: z.string().nullable(),
  /** Plan-cache decision for the action ("hit" | "miss" | "bypass"), when the
   *  executor made one; null otherwise. Open string: cache vocabularies belong
   *  to executors, not this contract. */
  cacheStatus: z.string().nullable(),
  llm: z
    .strictObject({
      /** The executor's redacted prompt. Web records retain authored variable
       * placeholders (`%email%`); text judges record their comparison inputs. */
      prompt: z.string(),
      /** Absent in older reports. */
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      /** The model-driven result or resolved action; null when none was reported. */
      actionDescription: z.string().nullable(),
      /** The resolved concrete actions, argument-redacted (see
       *  {@link subActionResolvedActionSchema}). Empty for extract. */
      actions: z.array(subActionResolvedActionSchema),
    })
    .nullable(),
  /** The evidence refs this dispatch produced, a subset of the envelope's
   *  aggregate `evidence`. */
  evidence: z.array(evidenceRefSchema),
  /** Page facts read beside this action's screenshot (web, email or TUI). Best-effort. */
  page: subActionPageSchema.optional(),
  /**
   * The selectors a web `inspect` outlined in this action's screenshot, in
   * the order given, each with how many elements it matched when the
   * screenshot was prepared. `matched: 0` means the screenshot shows no
   * outline for it. Absent when no highlight was asked for, when the page did
   * not answer it in time, or when the outline did not last through the
   * screenshot (the page replaced its document): counts it cannot vouch for.
   */
  highlight: z
    .array(
      z.strictObject({
        selector: z.string().min(1),
        matched: z.number().int().nonnegative(),
      }),
    )
    .min(1)
    .optional(),
  /**
   * The controls this web action's page offered, used and sent (ADR-009 D5),
   * redacted by the daemon. Present only for a suite with `browser.runOn`, so
   * a run without it keeps its envelopes byte for byte.
   */
  controls: controlCaptureSchema.optional(),
});

export type SubActionRecord = z.infer<typeof subActionRecordSchema>;

export const runtimeEnvelopeSchema = z.strictObject({
  version: z.literal(RUNTIME_ENVELOPE_VERSION),
  status: runtimeEnvelopeStatusSchema,
  /** The verb's result as generic JSON; null when the invocation produced none. */
  data: jsonValueSchema,
  diagnostics: z.array(diagnosticSchema),
  /**
   * Evidence refs the invocation's dispatched executor actions produced,
   * aggregated by the daemon. Defaulted so an envelope minted before anything
   * dispatched (unknown-verb) stays valid.
   */
  evidence: z.array(evidenceRefSchema).default([]),
  /**
   * One {@link llmUsageSchema} record per LLM-capable call, in dispatch order,
   * aggregated by the daemon. Empty for producers that report no usage
   * (non-web executors, the dry-run stub).
   */
  llm: z.array(llmUsageSchema).default([]),
  /**
   * One {@link subActionRecordSchema} per dispatched action, in dispatch
   * order, aggregated by the daemon.
   */
  subActions: z.array(subActionRecordSchema).default([]),
  /** Human-readable title of the invoked verb, from the driver's
   *  `verbsMeta[verb].title`. */
  verbTitle: z.string().min(1).optional(),
  timing: z.strictObject({
    startedAt: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
  }),
});

export type RuntimeEnvelope = z.infer<typeof runtimeEnvelopeSchema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseRuntimeEnvelope(input: unknown): RuntimeEnvelope {
  return parseVersioned("RuntimeEnvelope", RUNTIME_ENVELOPE_VERSION, runtimeEnvelopeSchema, input);
}
