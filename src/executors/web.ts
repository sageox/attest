// The Stagehand import must stay type-only, so importing this module never
// loads the Stagehand runtime or its native dependencies.
import { createHash, randomUUID } from "node:crypto";
import type { ActResult } from "@browserbasehq/stagehand";
import { z } from "zod";
import { AttestError, offense } from "../app/errors.js";
import { defineSurface } from "../app/surface.js";
import type { SurfaceDefinition } from "../app/surface.js";
import {
  type DeviceProfileName,
  deviceLimitSchema,
  deviceProfileNameSchema,
  deviceRunOnSchema,
} from "../contracts/device-profile.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { EvidenceRef } from "../contracts/diagnostic.js";
import { type ControlCapture, type ViewName, viewNameSchema } from "../contracts/inventory.js";
import { type JsonObject, type JsonValue, toJsonOnly } from "../contracts/json.js";
import type { LlmUsage, SubActionPage } from "../contracts/runtime-envelope.js";
import type { SessionFilePath } from "../contracts/session-fixture.js";
import { defineExecutor } from "../executor/define-executor.js";
import type { InteractionExecutorFactory } from "../executor/define-executor.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutor,
  RawOf,
  SubActionDetail,
} from "../executor/types.js";
import type { BrowserEvidenceWriter, BrowserSessionResource } from "../runtime/resources.js";
import {
  ANIMATION_SETTLE_CAP_MS,
  BUSY_SETTLE_CAP_MS,
  LOAD_SETTLE_CAP_MS,
  NAVIGATION_QUIET_WINDOW_MS,
  NETWORK_QUIET_WINDOW_MS,
  REMOVE_HIGHLIGHT_EXPRESSION,
  RESTORE_OVERLAYS_EXPRESSION,
  type ResolvedCaptureConfig,
  SETTLE_POLL_INTERVAL_MS,
  type SettleCondition,
  type SettleState,
  WEB_CAPTURE_RESTORE_FAILED,
  WEB_CAPTURE_UNSETTLED,
  WEB_GOTO_UNSETTLED,
  hideOverlaysExpression,
  highlightCountsFrom,
  highlightExpression,
  highlightSchema,
  resolveCaptureConfig,
  settleExpression,
  settleStateFrom,
  webCaptureConfigSchema,
} from "./web-capture.js";
import {
  CONTROLS_EXPRESSION,
  type RawActivity,
  activityFrom,
  captureOf,
  offeredFrom,
} from "./web-controls.js";
import {
  fileSelectionPayloadSchema,
  inspectPage,
  inspectionPayloadSchema,
  selectSessionFile,
} from "./web-dom.js";
import { extractResultSchema } from "./web-extract-schema.js";
import {
  ACT_CLAIM_ATTRIBUTE,
  ACT_SNAPSHOT_EXPRESSION,
  type ActPlan,
  type FastActOutcome,
  actClaimExpression,
  actPlanSchema,
  runFastAct,
} from "./web-fast-act.js";
import { EXTRACT_TEXT_EXPRESSION, runFastExtract } from "./web-fast-extract.js";
import {
  PRESS_REFUSAL,
  WebInteractionError,
  parseInteraction,
  parsePress,
} from "./web-interaction.js";
import { PAGE_FACTS_EXPRESSION, pageFactsFrom } from "./web-page-facts.js";
import {
  VIEW_EMULATE_TIMEOUT_MS,
  VIEW_PASS_BUDGET_MS,
  VIEW_READY_EXPRESSION,
  VIEW_REFLOW_MS,
  VIEW_SETTLE_CAP_MS,
  WEB_VIEW_BUDGET,
  WEB_VIEW_CAPTURE_FAILED,
  WEB_VIEW_RESTORE_DRIFT,
  restoreDrifted,
  viewKey,
} from "./web-views.js";

/**
 * The web executor leases the session's shared browser through
 * `resources.require("browser")` only and never launches one (ADR-002), so
 * redaction, teardown and the dry-run seam stay inside the supervised resource.
 */

/**
 * The prefix before the first `/` selects the provider and the API-key
 * environment variable Stagehand reads. An unprefixed id fails in the guest
 * with a message about the key, not the model string. The prefix is lowercase
 * because Stagehand's provider table is keyed lowercase; the model name after
 * the slash keeps its case.
 */
const MODEL_ID_PATTERN = /^[a-z0-9_.-]+\/\S+$/;

export const webConfigSchema = z.strictObject({
  cache: z
    .strictObject({
      // Stagehand act/extract plan cache. Has no effect on a real run: the
      // guest's cache directory is a temp dir that is gone with the VM, so this
      // host-relative root has nothing to point at.
      root: z.string().min(1).default(".attest/cache/web"),
    })
    .default({ root: ".attest/cache/web" }),
  // Per-action fallback timeout. The daemon's per-invocation timeout
  // (ctx.signal) is the outer bound.
  timeoutMs: z.number().int().positive().default(30_000),
  /**
   * The LLM that drives `act`/`extract` under a real browser. Optional: suites
   * using only deterministic actions (`goto`, `click`, `fill`, `press`,
   * `waitFor`, `waitForURL`, `setInputFiles`, `inspect`) run against a real
   * browser with no model. No default on purpose (ADR-001).
   */
  model: z
    .string()
    .regex(
      MODEL_ID_PATTERN,
      "must be a provider-prefixed Stagehand model id with a LOWERCASE prefix (`anthropic/claude-sonnet-5`, `openai/gpt-5`): the prefix before the first `/` selects the provider and the API-key environment variable Stagehand reads, and its lookup table is keyed lowercase",
    )
    .optional(),
  /**
   * Named options only, no raw Chromium `args` passthrough (ADR-004 D8): a
   * user-supplied `--ignore-certificate-errors` would let pages use bound
   * secrets, which the guest launch prevents by leaving certificate checks on.
   */
  browser: z
    .strictObject({
      headless: z.boolean().optional(),
      /**
       * The device every persona's browser presents as. Absent leaves the
       * browser as it launches, so an existing suite is unchanged.
       */
      device: deviceProfileNameSchema.optional(),
      /**
       * A device per persona key, over `device`. Personas are the unit because
       * each gets its own session and browser, and a journey that hands off
       * between devices is two personas.
       */
      devices: z.record(z.string().min(1), deviceProfileNameSchema).optional(),
      /**
       * Every web scenario runs once on each listed device. A persona pinned in
       * `devices` keeps its device. Exclusive with `device`, which pins all.
       */
      runOn: deviceRunOnSchema.optional(),
      /** Scenario tag to the devices its scenarios may run on, with the reason. */
      limits: z.record(z.string().min(1), deviceLimitSchema).optional(),
      /**
       * Extra screenshots of each distinct screen in another view (ADR-009 D8).
       * Needs a profile to restore to, so it requires `runOn`, `device` or
       * `devices`.
       */
      views: z
        .array(viewNameSchema)
        .min(1, "views must name at least one view")
        .refine((names) => new Set(names).size === names.length, {
          error: "views must not repeat a view",
        })
        .optional(),
    })
    .check((ctx) => {
      if (
        ctx.value.views !== undefined &&
        ctx.value.runOn === undefined &&
        ctx.value.device === undefined &&
        ctx.value.devices === undefined
      ) {
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          path: ["views"],
          message:
            "browser.views needs a device profile to restore to afterwards: set browser.runOn, browser.device or browser.devices.",
        });
      }
      if (ctx.value.runOn !== undefined && ctx.value.device !== undefined) {
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          path: ["device"],
          message:
            "browser.runOn and browser.device cannot both be set: runOn runs every web scenario on each listed device, device pins every persona to one. To pin one persona, use browser.devices.",
        });
      }
    })
    .optional(),
  /**
   * `dom` is off by default: a DOM snapshot captures whatever the product
   * under test renders, the widest PII surface Attest can commit to a repo
   * (ADR-005). When off, the real path emits no `dom` EvidenceRefs.
   */
  evidence: z.strictObject({ dom: z.boolean().optional() }).optional(),
  /**
   * Overlays to hide and busy markers to wait out before each evidence
   * screenshot. Optional, with defaults resolved later, so a config that
   * omits it keeps the manifest's default config byte-identical.
   */
  capture: webCaptureConfigSchema.optional(),
  /**
   * How `act` finds its control. Omitted, or `resolver: "stagehand"`, is
   * Stagehand's `act` exactly as before. `"compact"` lists the page's visible
   * controls and asks the model for an index, replays a recorded plan with no
   * model call while the control it was recorded on is still there, and hands
   * anything else (frames, shadow roots, dropdown options) to Stagehand.
   *
   * `plans` are steps recorded by an earlier run (the `attest.web.act-plan`
   * diagnostic). They reach the guest inside this config, so a run never
   * writes a cache: the guest stays unable to write to the host.
   */
  act: z
    .strictObject({
      resolver: z.enum(["stagehand", "compact"]).default("stagehand"),
      plans: z.array(actPlanSchema).default([]),
    })
    .optional(),
});

export type WebConfig = z.infer<typeof webConfigSchema>;

interface ResolvedWebConfig {
  cacheRoot: string;
  defaultTimeoutMs: number;
  domEvidence: boolean;
  capture: ResolvedCaptureConfig;
  /** Carried into every usage record. Undefined under `--dry-run`. */
  model: string | undefined;
  /**
   * The suite runs per device, so each web action also reports the controls
   * its page offered (ADR-009 D5). False leaves every output as it was.
   */
  inventory?: true;
  /** Extra views to capture of each distinct screen (ADR-009 D8); empty means none. */
  views?: readonly ViewName[];
  /** Present only under `act.resolver: "compact"`: the recorded plans to replay. */
  fastActPlans?: readonly ActPlan[];
}

export function resolveWebConfig(raw: unknown): ResolvedWebConfig {
  const parsed = webConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        "attest.web.invalid-config",
        `web executor config is invalid: ${z.prettifyError(parsed.error)}`,
        "web",
      ),
    );
  }
  return {
    cacheRoot: parsed.data.cache.root,
    defaultTimeoutMs: parsed.data.timeoutMs,
    domEvidence: parsed.data.evidence?.dom === true,
    capture: resolveCaptureConfig(parsed.data.capture),
    model: parsed.data.model,
    // Omitted rather than false/empty, so a config without them resolves exactly as before.
    ...(parsed.data.browser?.runOn !== undefined ? { inventory: true as const } : {}),
    ...(parsed.data.browser?.views !== undefined ? { views: parsed.data.browser.views } : {}),
    ...(parsed.data.act?.resolver === "compact" ? { fastActPlans: parsed.data.act.plans } : {}),
  };
}

/** Put runtime values in `variables`, not `instruction`: the instruction is
 *  the Stagehand cache key and must stay stable across data. */
export interface WebActInput {
  instruction: string;
  variables?: Record<string, string>;
  timeoutMs?: number;
  /** Description for the report's sub-action row. Falls back to the instruction. */
  label?: string;
}

export interface WebActionOptions {
  timeoutMs?: number;
  /** Description for the report's sub-action row. */
  label?: string;
}

/** Portable regex over the full canonical live URL. Flags: i, m, s, u only;
 * use ^/$ and include the origin when the destination must match precisely. */
export type WebURLPattern = { source: string; flags?: string };
type WebWaitForURLPayload = {
  url: string | null;
  pattern: { source: string; flags: string } | null;
  timeoutMs: number | null;
  label: string | null;
};
/** Display URL omits credentials, query and fragment; satisfied records the full match. */
export type WebWaitForURLRaw = { satisfied: boolean; url: string; waitedMs: number };
/** Stable terminal error codes for URL waits. Other errors must stop the driver;
 * only url-unmatched permits an authored fallback after an observed nonmatch. */
export type WebWaitForURLTerminalCode = "attest.web.url-unmatched" | "attest.web.aborted";
/** Reads the main frame's URL immediately, then every 100ms within the action
 * budget. Does not navigate or promise hydration, quietness or redirect completion.
 * See docs/guides/web-actions.md#wait-for-a-live-url for wire examples. */
export type WebWaitForURLAction = InteractionAction<
  "web",
  "waitForURL",
  WebWaitForURLPayload,
  WebWaitForURLRaw
>;

// Larger Node timers overflow into an immediate deadline instead of a longer wait.
const urlWaitTimeoutSchema = z.number().int().positive().max(2_147_483_647);
const urlWaitOptionsSchema = z.strictObject({
  timeoutMs: urlWaitTimeoutSchema.optional(),
  label: z.string().optional(),
});
const waitForURLPayloadSchema = z.strictObject({
  url: z.string().nullable().default(null),
  pattern: z
    .strictObject({ source: z.string().min(1), flags: z.string().default("") })
    .nullable()
    .default(null),
  timeoutMs: urlWaitTimeoutSchema.nullable().default(null),
  label: z.string().nullable().default(null),
});

function parseWaitForURL(given: unknown): {
  payload: WebWaitForURLPayload;
  matches: (url: string) => boolean;
} {
  try {
    const patternInput = (given as { pattern?: unknown } | null)?.pattern;
    if (
      patternInput !== undefined &&
      patternInput !== null &&
      (typeof patternInput !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(patternInput)))
    )
      throw new Error();
    const payload = waitForURLPayloadSchema.parse(given);
    if ((payload.url === null) === (payload.pattern === null)) throw new Error();
    if (payload.url !== null) {
      // Require an authored scheme before URL parsing: WHATWG accepts surprising
      // slash/backslash authority spellings when a base or special scheme is used.
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(payload.url) || payload.url.includes("\\"))
        throw new Error();
      payload.url = new URL(payload.url).href;
      return { payload, matches: (url) => url === payload.url };
    }
    const pattern = payload.pattern;
    if (pattern === null) throw new Error();
    // Stateless flags only: `g` and `y` would carry lastIndex between polls.
    if (!/^[imsu]*$/.test(pattern.flags)) throw new Error();
    const regex = new RegExp(pattern.source, pattern.flags);
    return { payload, matches: (url) => regex.test(url) };
  } catch {
    // URL/regex parser exceptions can quote credentials from the supplied input.
    throw new Error(
      "web.waitForURL requires exactly one absolute URL or valid pattern (flags i, m, s, u), and valid options",
    );
  }
}

/** Structured extraction uses JSON Schema on the wire, e.g. z.toJSONSchema(schema).
 * Supports objects, arrays, primitives, string enums, bounds and anyOf for nulls.
 * Unsupported keywords (including defaults) are rejected, never ignored. */
export interface WebExtractOptions extends WebActionOptions {
  schema?: z.core.JSONSchema.JSONSchema;
}

/** Authored JavaScript function source, executed in the page with one Element.
 * This has page authority: it is neither read-only nor sandboxed. */
export interface WebInspectOptions extends WebActionOptions {
  project: string;
  schema: z.core.JSONSchema.JSONSchema;
  /** Also return `raw.dialogs`: every dialog since a goto asked for
   *  `recordDialogs`. Fails when none did, so an empty list always means
   *  dialogs were being watched and none opened. */
  readDialogs?: true;
  /** Also return `raw.browserLog`. Fails when the log cannot be read, so an empty list
   *  means the log was on and the page's own target logged nothing: a cross-origin
   *  frame or a worker logs elsewhere. The first read starts it. */
  readBrowserLog?: true;
  /** CSS selector(s) outlined in this action's screenshot only, so the frame
   *  shows what the step checked; the first match is scrolled to the middle
   *  of the viewport. A selector that matches nothing still takes the
   *  screenshot and records `matched: 0` (see `SubActionRecord.highlight`). */
  highlight?: string | string[];
}
/** `recordDialogs` starts, before this navigation, recording the session's
 *  JavaScript dialogs and closing them (confirm and prompt answer "no",
 *  beforeunload lets the navigation go). It stays on for the session, and a
 *  later goto does not clear the record. No script is added to the page. */
export interface WebGotoOptions extends WebActionOptions {
  recordDialogs?: true;
  /** Also return `raw.document`: the status of the document the main frame settled on
   *  (never a redirect hop or an iframe's) and these response headers, lowercase. Null
   *  when no main-frame response arrived, as from the back-forward cache. */
  documentHeaders?: string[];
}
/** `response` is present exactly when the click asked for one (`awaitResponse`)
 *  and a matching response arrived: its status, or `failed` with status 0 when
 *  the request got no response at all. */
export type WebClickRaw = {
  clicked: boolean;
  response?: {
    status: number;
    method: string;
    urlPath: string;
    failed: boolean;
    requestFields?: Record<string, string | number | boolean | null>;
  };
};
/** `awaitResponse` on a click: wait, after the press, for the
 *  response to the first request with this method and exact URL path (query
 *  ignored) the page issues once the press began; fail when none arrives
 *  within `timeoutMs`. Status only: no headers or bodies are read. */
// A type alias, not an interface: payloads must satisfy JsonObject's index signature.
export type WebAwaitResponse = {
  method: string;
  urlPath: string;
  timeoutMs: number;
  /** Top-level JSON fields of the body that request sent, returned as
   *  `raw.response.requestFields`. Each value lands in the run record, so name only
   *  fields that are safe there. A field that is absent, not a scalar or over 1 KiB,
   *  or a body that is not a JSON object, leaves the field out rather than failing. */
  requestFields?: string[];
};
export interface WebClickOptions extends WebActionOptions {
  awaitResponse?: WebAwaitResponse;
}
export type WebFillRaw = { filled: boolean };
export interface WebFillOptions extends WebActionOptions {
  /** Defaults to true. False skips only post-fill target and exact-value confirmation. */
  verifyValue?: boolean;
}
type WebInteractionPayload = { selector: string; timeoutMs: number | null; label: string | null };
type WebClickPayload = WebInteractionPayload & { awaitResponse?: WebAwaitResponse };
type WebFillPayload = WebInteractionPayload & { value: string; verifyValue?: boolean };
export type WebClickAction = InteractionAction<"web", "click", WebClickPayload, WebClickRaw>;
export type WebPressRaw = { pressed: boolean };
type WebPressPayload = { key: string; timeoutMs: number | null; label: string | null };
/** One real key press on whatever the page has focused: no selector, no model.
 *  Keys: "a"-"z", "0"-"9", " ", and named keys (Enter, Tab, Escape, Backspace,
 *  Delete, the arrows, Home, End, PageUp, PageDown). */
export type WebPressAction = InteractionAction<"web", "press", WebPressPayload, WebPressRaw>;
export type WebFillAction = InteractionAction<"web", "fill", WebFillPayload, WebFillRaw>;
export type WebSetInputFilesRaw = { selected: boolean };
/** One JavaScript dialog the page opened. The type only: its message is page text. */
// A type alias, not an interface: raws must satisfy JsonObject's index signature.
export type WebDialog = { type: "alert" | "confirm" | "prompt" | "beforeunload" | "other" };
/** The browser's own log, which holds what the page's console never sees, such as a
 *  Content Security Policy refusal. URLs in `text` are redacted. `truncated` means the
 *  session outran the record, so a clean read proves nothing. */
export type WebBrowserLog = {
  entries: { source: string; level: string; text: string }[];
  truncated: boolean;
};
export type WebInspectRaw = {
  data: JsonObject | null;
  dialogs?: WebDialog[];
  browserLog?: WebBrowserLog;
};
type WebSetInputFilesPayload = {
  selector: string;
  file: SessionFilePath;
  timeoutMs: number | null;
  label: string | null;
};
type WebInspectPayload = {
  selector: string;
  project: string;
  schema: JsonObject;
  timeoutMs: number | null;
  label: string | null;
  readDialogs?: true;
  readBrowserLog?: true;
  highlight?: string | string[];
};
export type WebSetInputFilesAction = InteractionAction<
  "web",
  "setInputFiles",
  WebSetInputFilesPayload,
  WebSetInputFilesRaw
>;
export type WebInspectAction = InteractionAction<
  "web",
  "inspect",
  WebInspectPayload,
  WebInspectRaw
>;
type SubActionHighlight = NonNullable<SubActionDetail["highlight"]>[number];

/**
 * A deterministic readiness wait with no LLM. At least one of `selector`,
 * `textContains`, `hydrated`, `gone` is required; when several are given, all
 * must hold within the one timeout. `textContains` matches the serialized DOM.
 *
 * `hydrated` waits until React has bound its handlers to the element (the
 * `__reactProps$<hash>` expando). Before hydration a submit button is a working
 * native button: a click performs the default form submission, the SPA never
 * sees the event, and the failure surfaces steps later. A navigation mid-wait
 * does not satisfy it; the wait asks the new document again.
 *
 * `gone` holds until nothing matching the selector is visible: removed,
 * `display: none`, an empty box or `visibility: hidden`.
 */
export interface WebWaitForInput {
  selector?: string;
  textContains?: string;
  /** Selector of a React-owned element; the wait holds until its handlers are bound. */
  hydrated?: string;
  /** Selector whose every match must have left the screen (removed or invisible). */
  gone?: string;
  timeoutMs?: number;
  label?: string;
}

// Payloads use `null`, never `undefined`, for "unset" so they stay wire-clean.
// Type literals, not interfaces, to satisfy JsonObject's index signature.
type WebGotoPayload = {
  path: string;
  timeoutMs: number | null;
  label: string | null;
  recordDialogs?: true;
  documentHeaders?: string[];
};
type WebActPayload = {
  instruction: string;
  variables: Record<string, string> | null;
  timeoutMs: number | null;
  label: string | null;
};
type WebExtractPayload = {
  query: string;
  timeoutMs: number | null;
  label: string | null;
  schema?: JsonObject;
};
type WebWaitForPayload = {
  selector: string | null;
  textContains: string | null;
  hydrated: string | null;
  gone: string | null;
  timeoutMs: number | null;
  label: string | null;
};

/**
 * A hand-built wire payload can omit a condition key, and `undefined` would
 * slip past the "no condition" guard and reach `waitForSelector(undefined)`,
 * a wait that can never be satisfied.
 */
function normalizeWaitForPayload(given: WebWaitForPayload): WebWaitForPayload {
  return {
    ...given,
    selector: given.selector ?? null,
    textContains: given.textContains ?? null,
    hydrated: given.hydrated ?? null,
    gone: given.gone ?? null,
  };
}

/** Hit or miss on the Stagehand plan cache; `bypass` marks an action with no
 *  plan to cache, such as a `goto`. */
export type WebCacheStatus = "hit" | "miss" | "bypass";

/** The response of the document the main frame settled on. `headers` has exactly the
 *  names the goto asked for, null where the response did not carry one. */
export type WebSettledDocument = {
  status: number;
  url: string;
  headers: Record<string, string | null>;
};
export type WebGotoRaw = { url: string; settled: boolean; document?: WebSettledDocument | null };
/** An act that could not perform its action is executor-`failed`, and a RunSpec
 *  assertion on `.data.success` can still inspect it. `cacheStatus` is here
 *  because a stale warm-cache replay is a prime suspect for a silent no-op. */
export type WebActRaw = {
  success: boolean;
  action: string;
  cacheStatus: WebCacheStatus;
  message: string;
};
export type WebExtractRaw = { query: string; data: JsonValue };
/** An unmet wait is executor-`timeout`, and a RunSpec assertion on
 *  `satisfied` can still inspect it. */
export type WebWaitForRaw = {
  satisfied: boolean;
  waitedMs: number;
  selector: string | null;
  textContains: string | null;
  hydrated: string | null;
  gone: string | null;
};

export type WebGotoAction = InteractionAction<"web", "goto", WebGotoPayload, WebGotoRaw>;
export type WebActAction = InteractionAction<"web", "act", WebActPayload, WebActRaw>;
export type WebExtractAction = InteractionAction<
  "web",
  "extract",
  WebExtractPayload,
  WebExtractRaw
>;
export type WebWaitForAction = InteractionAction<
  "web",
  "waitFor",
  WebWaitForPayload,
  WebWaitForRaw
>;
export type WebAction =
  | WebWaitForURLAction
  | WebClickAction
  | WebPressAction
  | WebFillAction
  | WebGotoAction
  | WebActAction
  | WebExtractAction
  | WebWaitForAction
  | WebSetInputFilesAction
  | WebInspectAction;

// HTTP token characters, lowercase, since the lookup is lowercase. A header that can
// hold a credential is refused by the shape of its name, or for carrying a URL that can
// (a redirect's `code=`), because nothing downstream masks a value it has never seen.
const CREDENTIAL_HEADER = /auth|cookie|credential|key|secret|session|signature|token/;
const URL_HEADERS = new Set([
  "content-location",
  "link",
  "location",
  "refresh",
  "report-to",
  "reporting-endpoints",
]);
const DOCUMENT_HEADERS_REFUSAL =
  "web.goto documentHeaders requires 1 to 16 lowercase header names, none that can hold a credential or a URL";
function isDocumentHeaderList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 16 &&
    value.every(
      (name) =>
        typeof name === "string" &&
        /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name) &&
        !CREDENTIAL_HEADER.test(name) &&
        !URL_HEADERS.has(name),
    )
  );
}

function normalizeAct(input: string | WebActInput): WebActPayload {
  if (typeof input === "string") {
    return { instruction: input, variables: null, timeoutMs: null, label: null };
  }
  return {
    instruction: input.instruction,
    variables: input.variables ?? null,
    timeoutMs: input.timeoutMs ?? null,
    label: input.label ?? null,
  };
}

/**
 * Puts `%name%` placeholders back in place of variable values before the
 * resolved plan's arguments enter any record: the values may be credentials.
 */
export function redactActArguments(
  args: readonly string[],
  variables: Record<string, string> | null,
): string[] {
  if (variables === null) return [...args];
  const entries = Object.entries(variables).filter(([, value]) => value.length > 0);
  if (entries.length === 0) return [...args];
  return args.map((arg) => {
    // Spans are located in the original argument, never by sequential
    // replacement: each pass would see the previous pass's output, so with
    // overlapping values (`abc` and `bcd` over `abcd`) a fragment of a real
    // credential (`%a%d`) would reach the record.
    const spans: { start: number; end: number; name: string }[] = [];
    for (const [name, value] of entries) {
      // `from = at + 1`, not `at + value.length`: overlapping occurrences of
      // the same value ("aa" within "aaa") must each be found.
      for (let from = 0; ; ) {
        const at = arg.indexOf(value, from);
        if (at === -1) break;
        spans.push({ start: at, end: at + value.length, name });
        from = at + 1;
      }
    }
    if (spans.length === 0) return arg;
    // Leftmost first; on a tie the longest wins and names the redacted region.
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      if (span.end <= cursor) continue;
      if (span.start < cursor) {
        // Overlaps the region just redacted: absorb its tail into that region,
        // since emitting the tail would leak the rest of this secret.
        cursor = span.end;
        continue;
      }
      out += `${arg.slice(cursor, span.start)}%${span.name}%`;
      cursor = span.end;
    }
    return out + arg.slice(cursor);
  });
}

// Reserved path/instruction/query values that make a dry-run action fail or
// time out.
export const WEB_DRYRUN_FAIL = "web:fail";
export const WEB_DRYRUN_TIMEOUT = "web:timeout";

const EVIDENCE_EXT: Record<string, string> = { screenshot: "png", dom: "html", console: "log" };

function pad3(seq: number): string {
  return String(seq).padStart(3, "0");
}

/** `path` is relative to the session's evidence root. On the real path the
 *  bytes are written to it before the ref enters the envelope; under dry-run
 *  the refs are stubs with no bytes behind them. */
function evidenceRef(kind: string, seq: number, action: string, label: string): EvidenceRef {
  return { kind, path: `web/${pad3(seq)}-${action}.${EVIDENCE_EXT[kind] ?? "bin"}`, label };
}

/** Spreads into a sub-action only when there is something to say (byte identity without `runOn`). */
function withControls(controls: ControlCapture | undefined): { controls?: ControlCapture } {
  return controls === undefined ? {} : { controls };
}

function successEvidence(seq: number, action: string): EvidenceRef[] {
  return [evidenceRef("screenshot", seq, action, `${action} after-screenshot`)];
}

/** The dry-run failure set is unconditional; the real path's refs follow
 *  actual capture instead (DOM only under the ADR-005 toggle). */
function failureEvidence(seq: number, action: string): EvidenceRef[] {
  return [
    evidenceRef("screenshot", seq, action, `${action} failure-screenshot`),
    evidenceRef("dom", seq, action, `${action} failure-dom`),
    evidenceRef("console", seq, action, `${action} failure-console`),
  ];
}

/**
 * A session-scoped cache decision, not a cache engine: the first completed
 * `act`/`extract` for a slug is a miss that promotes it, and an identical
 * repeat within the session is a hit. Nothing persists across sessions.
 */
export type WebCacheDecision = {
  action: WebAction["kind"];
  slug: string;
  status: WebCacheStatus;
  cacheRoot: string;
  promoted: boolean;
};

/** The normalized form alone is not injective ("click Save" and "click-Save"
 *  collapse to one string, a false cache hit), so a digest of the raw key is
 *  appended. */
function cacheSlug(action: string, key: string): string {
  const digest = createHash("sha256").update(`${action}\0${key}`).digest("hex").slice(0, 8);
  const normalized = `web-${action}-${key}`.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `${normalized}-${digest}`;
}

/**
 * Removing the claim mark is one attribute write. Two seconds is far more than
 * a live renderer needs and short enough that a stalled one costs the step
 * little; a mark left behind is a random attribute nothing else reads.
 */
const ACT_RELEASE_TIMEOUT_MS = 2_000;

/**
 * How the compact resolver took an `act`, and the plan to keep when the step
 * is replayable. The plan holds digests, a CSS selector and offsets only (see
 * `actPlanSchema`), so it is safe to write to a committed plans file.
 */
function actPlanDiagnostic(outcome: FastActOutcome): Diagnostic {
  const via = outcome.kind === "done" ? outcome.via : outcome.kind;
  return {
    severity: "info",
    code: "attest.web.act-plan",
    message: `web act resolved by the compact resolver: ${via}`,
    detail: {
      via,
      ...(outcome.kind === "done" && outcome.plan !== undefined ? { plan: outcome.plan } : {}),
    } as JsonObject,
  };
}

function dispatchDiagnostic(action: string, kind: string, effectiveTimeoutMs: number): Diagnostic {
  return {
    severity: "info",
    code: "attest.web.dispatch",
    message: `web ${kind} → ${action} (timeout ${effectiveTimeoutMs}ms)`,
    detail: { action: kind, effectiveTimeoutMs } as JsonObject,
  };
}

function cacheDiagnostic(decision: WebCacheDecision): Diagnostic {
  return {
    severity: "info",
    code: "attest.web.cache-decision",
    message: `web cache ${decision.status} for ${decision.slug}${decision.promoted ? " (promoted)" : ""}`,
    detail: decision as unknown as JsonObject,
  };
}

/**
 * The shapes of the two misconfigurations no host preflight can catch
 * (ADR-004 D6): a provider host missing from the session's allowlist fails at
 * DNS (`EAI_AGAIN`), and a secret binding whose hosts omit the provider host
 * leaves the guest placeholder unsubstituted, so the provider answers 401
 * (ADR-005). The hint rides only the session's first LLM failure: one on
 * every failed verb would bury it.
 */
const DNS_SHAPED_FAILURE = /\bEAI_AGAIN\b|\bENOTFOUND\b|getaddrinfo/i;
const AUTH_SHAPED_FAILURE =
  /\b401\b|unauthorized|authentication[_ ]?error|invalid (api[- _]?key|x-api-key)/i;

/** Gates the hint on a non-thrown act failure, where a generic "model couldn't
 *  act" must not earn a misleading allowlist hint. */
function isProviderShapedFailure(message: string): boolean {
  return DNS_SHAPED_FAILURE.test(message) || AUTH_SHAPED_FAILURE.test(message);
}

function llmFirstFailureHint(kind: string, message: string): Diagnostic {
  const dnsShaped = DNS_SHAPED_FAILURE.test(message);
  const authShaped = AUTH_SHAPED_FAILURE.test(message);
  const suspect = dnsShaped
    ? "the failure is DNS-shaped, which is exactly how a host missing from the session's network declaration fails inside the VM (deny-all is enforced at DNS resolution). Check that `session.allowHosts` names the model provider's API host, or that `session.allowAllHosts` is set."
    : authShaped
      ? "a 401 from the provider under placeholder substitution usually means the substitution never happened: the backend adapter's secret binding does not list the host this request went to, so the provider received the worthless guest placeholder instead of the real key. Check that the binding's `hosts` include the model provider's API host."
      : "the two first suspects are the session's network declaration (`session.allowHosts` must name the model provider's API host, unless `allowAllHosts` is set) and the backend adapter's secret binding (its `hosts` must include that same host, or the provider receives the unsubstituted guest placeholder).";
  return {
    severity: "warning",
    code: "attest.web.llm-failure-hint",
    message: `this session's first LLM-driven ${kind} failed: ${suspect}`,
    detail: { kind, dnsShaped, authShaped } as JsonObject,
  };
}

interface WebSessionState {
  nextSeq(): number;
  /** When the action before this one began, on the network recorder's clock. */
  readonly actionClock: { previous: number | undefined };
  /** Cache slugs seen this session. */
  readonly seen: Set<string>;
  /** Compact-resolver plans by key: the configured ones, then this session's own. */
  readonly actPlans: Map<string, ActPlan>;
  /** Screens already captured in each view this session, by {@link viewKey}. */
  readonly viewsDone: Set<string>;
  /** Whether this session already spent its one {@link llmFirstFailureHint}. */
  readonly llmHint: { issued: boolean };
  /**
   * Tail of the session's serialized network-log flushes. The log is the one
   * evidence file written to a single path more than once, and two flushes can
   * overlap (an abort landing mid-flush). The atomic writes still race to be
   * last, and a stale snapshot published over a newer one silently loses the
   * session's final requests. Chaining flushes on this tail orders them.
   */
  readonly networkFlush: { tail: Promise<void> };
  /**
   * Tail of the session's serialized LLM-metered calls. `meterLlm` bills a
   * call by differencing counters that are cumulative for the whole Stagehand
   * session, and dispatches can overlap, so two open windows would each bill
   * the union. Every metered call takes this tail before its `before` snapshot
   * and releases it after its `after` read.
   *
   * The window also closes on the invocation's abort, not only when the call
   * settles: Stagehand calls cannot be cancelled, and a release that waited
   * only for the call would park every later metered verb behind one timed-out
   * act. An abandoned call keeps spending into the counters, so `abandoned`
   * counts those still outstanding, and a window opened while it is non-zero
   * records nothing rather than a number holding another call's spend.
   */
  readonly llmMeter: { tail: Promise<void>; abandoned: number };
}

function decide(
  action: WebAction["kind"],
  key: string,
  cacheRoot: string,
  completed: boolean,
  state: WebSessionState,
): WebCacheDecision {
  // Only act and extract have an LLM plan to cache. For the rest the slug
  // names the action only: deriving it from the key would write a target or
  // selector into the record, transformed past value masking, or as a digest
  // a short code can be brute-forced back out of.
  if (action !== "act" && action !== "extract") {
    return { action, slug: `web-${action}`, status: "bypass", cacheRoot, promoted: false };
  }
  const slug = cacheSlug(action, key);
  const hit = state.seen.has(slug);
  // A failed or timed-out action wrote no plan worth caching, so a repeat misses again.
  const promoted = !hit && completed;
  if (promoted) state.seen.add(slug);
  return { action, slug, status: hit ? "hit" : "miss", cacheRoot, promoted };
}

/**
 * Whether a query value or fragment reads as a token rather than a word: it
 * holds a digit, or is long. A word (`#password`, `?tab=members`) is left
 * alone: masking it would rewrite ordinary text and could hide the key of a
 * credential shape (`password: …`) from the redactor that masks its value.
 */
function tokenLike(part: string): boolean {
  return /\d/.test(part) || part.length >= 20;
}

/**
 * A goto outcome with its target's query and fragment out of every string. A
 * capability link parks its token there (`/keep#t=…`), and the text scrubber
 * cannot be trusted to find a relative URL in prose, so the goto cuts its own
 * target at the first `?` or `#`, wherever it went.
 */
export function withoutGotoTarget<T>(outcome: T, path: string): T {
  const cut = path.search(/[?#]/);
  // A bare `?` or `#` carries nothing, and replacing it would rewrite every one.
  if (cut === -1 || path.length - cut < 2) return outcome;
  const tail = path.slice(cut);
  const marker = `${tail[0]}<redacted>`;
  // The browser may echo the target percent-encoded (`'` as `%27`).
  let encoded = tail;
  try {
    encoded = encodeURI(tail);
  } catch {
    // A lone surrogate cannot be percent-encoded, so no browser echoes it so.
  }
  // `encodeURI` keeps `'`, which a browser writes as `%27`. `serialized` is the
  // WHATWG URL spelling: `%20` for a space, existing escapes kept.
  let serialized = tail;
  try {
    const url = new URL(path, "http://goto.invalid/");
    serialized = `${url.search}${url.hash}`;
  } catch {
    // Not a URL a browser could open; the literal spellings stand.
  }
  const spellings = [...new Set([tail, encoded, encoded.replace(/'/g, "%27"), serialized])].sort(
    (a, b) => b.length - a.length,
  );
  // A browser may echo only part of the target, or normalize it (`%20` for a
  // space): each query value and the fragment of 4+ characters is masked on its
  // own too, in every spelling the value redactor knows.
  const values = tail
    .split(/[?&#]/)
    .map((part) => part.slice(part.indexOf("=") + 1))
    .flatMap((part) => {
      try {
        return [part, decodeURIComponent(part.replace(/\+/g, " "))];
      } catch {
        return [part];
      }
    })
    // Only this goto's own outcome is scrubbed, so a short value costs little.
    .filter((part) => part.length >= 4 && tokenLike(part));
  // Only where a value stands as a URL value (after `=` or `#`, up to a
  // delimiter): a substring pass would cut into a registered secret that holds
  // the same text (`/proof/public-prefix-abc…`), leaving the rest of it for no
  // later pass to recognize.
  const spelled = [
    ...new Set(
      values.flatMap((value) => {
        try {
          return [value, encodeURIComponent(value)];
        } catch {
          return [value];
        }
      }),
    ),
  ].sort((a, b) => b.length - a.length);
  // The fragment is one token, not pairs (`#YWJj…==`), and an error may quote
  // it with no `#` before it: 8+ characters of it are masked wherever they
  // stand as a whole token, never inside a longer one (a registered secret
  // that starts with the same text must stay whole for its own masking).
  const TOKEN_CHAR = /[A-Za-z0-9._~+/=%-]/;
  const hash = tail.indexOf("#");
  const fragment = hash === -1 ? "" : tail.slice(hash + 1);
  const fragments = [
    ...new Set(
      [fragment].flatMap((part) => {
        try {
          return [part, decodeURIComponent(part)];
        } catch {
          return [part];
        }
      }),
    ),
  ].filter((part) => part.length >= 8 && tokenLike(part));
  // Every candidate span is found in the text as given, then the overlapping
  // ones are merged and replaced once: one candidate's marker never stops
  // another (a value that starts with the fragment) from being found whole.
  const maskValues = (text: string): string => {
    const spans: [number, number][] = [];
    const findAll = (part: string, fits: (at: number) => boolean) => {
      for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1))
        if (fits(at)) spans.push([at, at + part.length]);
    };
    for (const part of fragments)
      findAll(part, (at) => {
        const before = text[at - 1];
        const after = text[at + part.length];
        return (
          (before === undefined || before === "#" || !TOKEN_CHAR.test(before)) &&
          (after === undefined || !TOKEN_CHAR.test(after))
        );
      });
    for (const value of spelled)
      findAll(value, (at) => {
        const before = text[at - 1];
        const after = text[at + value.length];
        return (
          (before === "=" || before === "#") && (after === undefined || !/[\w.~-]/.test(after))
        );
      });
    if (spans.length === 0) return text;
    spans.sort((x, y) => x[0] - y[0]);
    let out = "";
    let written = 0;
    for (const [start, end] of spans) {
      if (end <= written) continue;
      if (start >= written) out += `${text.slice(written, start)}<redacted>`;
      written = Math.max(written, end);
    }
    return out + text.slice(written);
  };
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string")
      return maskValues(
        spellings.reduce((text, spelling) => text.split(spelling).join(marker), value),
      );
    if (Array.isArray(value)) return value.map(scrub);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
  };
  // `status` is the lifecycle value dispatch reads, never text from the target.
  const { status, ...rest } = outcome as T & { status?: unknown };
  return (status === undefined ? scrub(rest) : { ...(scrub(rest) as object), status }) as T;
}

/** Names the dispatch diagnostic, keys the cache decision, selects the dry-run
 *  failure cell and is the sub-action label fallback. */
function actionKeyOf(action: WebAction): string {
  switch (action.kind) {
    case "waitForURL":
      return "Wait for URL";
    case "click":
      return `Click ${action.payload.selector}`;
    case "press":
      // A letter or digit stays out of the record, as a fill's value does: a code
      // typed key by key is rebuilt from separate records no redactor can match.
      // A driver that knows its key is a shortcut names it in its own label.
      return action.payload.key === " "
        ? "Press Space"
        : action.payload.key.length === 1
          ? "Press a character key"
          : `Press ${action.payload.key}`;
    case "fill":
      return `Fill ${action.payload.selector}`;
    case "setInputFiles":
      return `Select file on ${action.payload.selector}`;
    case "inspect":
      return `Inspect ${action.payload.selector}`;
    case "goto":
      return (action.payload as WebGotoPayload).path;
    case "act":
      return (action.payload as WebActPayload).instruction;
    case "extract":
      return (action.payload as WebExtractPayload).query;
    default: {
      const wp = action.payload as WebWaitForPayload;
      return wp.selector ?? wp.textContains ?? wp.hydrated ?? wp.gone ?? "";
    }
  }
}

/** Cache identity is separate from the verbatim prompt used by diagnostics,
 * labels and dry-run fault selection. Never include schema text in the prompt. */
function cacheKeyOf(action: WebAction): string {
  const key = actionKeyOf(action);
  const schema =
    action.kind === "extract" ? (action.payload as WebExtractPayload).schema : undefined;
  return schema === undefined ? key : JSON.stringify([key, schema]);
}

function dryRunExecute<A extends WebAction>(
  action: A,
  resolved: ResolvedWebConfig,
  ctx: ExecutorContext,
  state: WebSessionState,
): ExecutorOutcome<RawOf<A>> {
  if (
    action.kind === "waitForURL" ||
    action.kind === "setInputFiles" ||
    action.kind === "inspect" ||
    action.kind === "click" ||
    action.kind === "press" ||
    action.kind === "fill"
  ) {
    return {
      status: ctx.signal.aborted ? "timeout" : "failed",
      raw: emptyRawFor<A>(action.kind, "real browser required"),
      evidence: [],
      diagnostics: [
        {
          severity: "error",
          code:
            action.kind === "waitForURL" && ctx.signal.aborted
              ? "attest.web.timeout"
              : "attest.web.unsupported-browser",
          message:
            action.kind === "waitForURL" && ctx.signal.aborted
              ? "web.waitForURL invocation was already aborted"
              : `web.${action.kind} requires a real browser; simulated mode provides no live browser coverage`,
        },
      ],
      subAction: {
        label: action.payload.label ?? actionKeyOf(action),
        cacheStatus: "bypass",
        failureMessage: "real browser required",
      },
    };
  }
  const seq = state.nextSeq();
  const p = action.payload;
  const effectiveTimeoutMs = (p.timeoutMs as number | null) ?? resolved.defaultTimeoutMs;

  const key = actionKeyOf(action);

  // An invocation already being torn down reports `timeout`, as cli and rest do.
  const timedOut = key === WEB_DRYRUN_TIMEOUT || ctx.signal.aborted;
  // A simulated extraction must not claim a structured success with a stub
  // that fails the requested schema.
  const ep = action.kind === "extract" ? (action.payload as WebExtractPayload) : undefined;
  const invalidStub =
    ep?.schema !== undefined &&
    !extractResultSchema(ep.schema).safeParse({ stub: true, query: key }).success;
  const failed = key === WEB_DRYRUN_FAIL || invalidStub;
  const completed = !timedOut && !failed;
  const status: ExecutorOutcome<RawOf<A>>["status"] = timedOut
    ? "timeout"
    : failed
      ? "failed"
      : "completed";

  const decision = decide(action.kind, cacheKeyOf(action), resolved.cacheRoot, completed, state);
  const diagnostics: Diagnostic[] = [
    dispatchDiagnostic(key, action.kind, effectiveTimeoutMs),
    cacheDiagnostic(decision),
  ];
  if (timedOut) {
    diagnostics.push(
      offense(
        "attest.web.timeout",
        `web ${action.kind} did not finish before its ${effectiveTimeoutMs}ms timeout`,
        "web",
      ),
    );
  } else if (failed) {
    diagnostics.push(
      offense(
        "attest.web.action-failed",
        invalidStub
          ? "web.extract simulated result does not match the requested schema"
          : `web ${action.kind} could not perform its action`,
        "web",
      ),
    );
  }

  const evidence = completed
    ? successEvidence(seq, action.kind)
    : failureEvidence(seq, action.kind);

  let raw: WebGotoRaw | WebActRaw | WebExtractRaw | WebWaitForRaw;
  switch (action.kind) {
    case "goto":
      raw = { url: (action.payload as WebGotoPayload).path, settled: completed };
      break;
    case "act":
      raw = {
        success: completed,
        action: (action.payload as WebActPayload).instruction,
        cacheStatus: decision.status,
        message: completed ? "acted" : timedOut ? "timed out" : "action not performed",
      };
      break;
    case "waitFor": {
      const wp = normalizeWaitForPayload(action.payload as WebWaitForPayload);
      raw = {
        satisfied: completed,
        waitedMs: 0,
        selector: wp.selector,
        textContains: wp.textContains,
        hydrated: wp.hydrated,
        gone: wp.gone,
      };
      break;
    }
    default:
      raw = {
        query: (action.payload as WebExtractPayload).query,
        data: completed ? ({ stub: true, query: key } as JsonValue) : null,
      };
  }

  const subAction: SubActionDetail = {
    label: ((p as { label?: string | null }).label ?? null) || key,
    cacheStatus: decision.status,
    ...(completed ? {} : { failureMessage: timedOut ? "timed out" : "action not performed" }),
    ...(action.kind === "act" || action.kind === "extract" ? { llm: { prompt: key } } : {}),
  };

  return { status, raw: raw as RawOf<A>, diagnostics, evidence, subAction };
}

interface ClickResponseCursor {
  wait(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<
    | {
        matched: true;
        status: number;
        failed: boolean;
        requestFields?: Record<string, string | number | boolean | null>;
      }
    | {
        matched: false;
        started: boolean;
        seen: { method: string; url: string; status: number | null }[];
      }
  >;
  close(): void;
}

/**
 * The part of the leased browser the real path calls. No `signal` option on
 * goto/act/extract: Stagehand 3.3 cannot cancel them, so abort is handled
 * outside the call ({@link raceAbort}) and teardown's browser close reclaims
 * the orphaned operation.
 */
interface StagehandDriver {
  page: {
    /** Aborts when this leased target has crashed. */
    crashSignal?: AbortSignal;
    interact?(
      kind: "click" | "fill",
      selector: string,
      value: string | undefined,
      signal: AbortSignal,
      verifyValue?: boolean,
    ): Promise<void>;
    setInputFiles?(selector: string, file: string, signal: AbortSignal): Promise<void>;
    /** Starts recording and closing dialogs; settles once events are known to flow. */
    recordDialogs?(): Promise<void>;
    /** Every dialog since recording began; undefined when it never began. */
    readDialogs?(): WebDialog[] | undefined;
    press?(key: string, signal: AbortSignal): Promise<void>;
    /** Absent where no network events can arrive. */
    watchDocument?(headers: readonly string[]): {
      read(): WebSettledDocument | null;
      close(): void;
    };
    /** The browser's log so far; the first call starts it, and rejects if it cannot. */
    readBrowserLog?(): Promise<WebBrowserLog>;
    goto(url: string, opts?: { timeout?: number }): Promise<unknown>;
    /** Absent where no network events can arrive. */
    watchResponses?(match: {
      method: string;
      urlPath: string;
      requestFields?: readonly string[];
    }): ClickResponseCursor;
    /** Settles once the session's network events are known to flow; rejects
     *  when they cannot. */
    networkReady?: Promise<void>;
    url(): string;
    screenshot(opts: { type: "png" }): Promise<Buffer>;
    content(): Promise<string>;
    /** A handle without it skips {@link stableGoto}'s quiesce. */
    waitForLoadState?(state: "load" | "networkidle", timeoutMs?: number): Promise<void>;
    /** Throws when the timeout elapses first. */
    waitForSelector?(
      selector: string,
      options?: { state?: "attached" | "visible"; timeout?: number },
    ): Promise<unknown>;
    /**
     * Evaluates a self-contained expression in the main frame. Rejects when
     * the page navigates mid-call (see {@link isDocumentReplacementMessage}).
     */
    evaluate?(expression: string): Promise<unknown>;
    /**
     * The session's use and request rings (ADR-009 D5); absent unless the
     * guest was launched for a per-device suite. `device` is the browser's
     * real profile, which can differ from the instance's for a pinned persona.
     */
    controls?: {
      device: DeviceProfileName;
      mark(): { use: number; request: number };
      since(mark: { use: number; request: number }): RawActivity;
    };
    /** Puts the page in a view, or back to its profile for `null`. Absent without a profile. */
    emulateView?(view: ViewName | null): Promise<void>;
  };
  act(
    instruction: string,
    opts: { variables?: Record<string, string>; timeout?: number },
  ): Promise<ActResult>;
  extract(instruction: string, opts: { timeout?: number; schema?: z.ZodType }): Promise<unknown>;
  /**
   * One closed-choice model request for the compact `act` resolver. Its tokens
   * must land in {@link metrics}, which is how every model call is billed.
   * Absent where no model is configured.
   */
  choose?(
    messages: { role: "system" | "user"; content: string }[],
    /** The shape to answer in; the `act` choice when omitted. */
    schema?: z.ZodType,
  ): Promise<unknown>;
  /**
   * Snapshot of the session's console ring buffer, uncaught page exceptions
   * included. Like the readers below it never calls into the browser, so it is
   * safe on every path including post-abort.
   */
  consoleLines?(): readonly string[];
  /**
   * How many lines in the console ring came from an uncaught page exception.
   * A separate reader, not a scan of {@link consoleLines}: an exception renders
   * `error` in the same slot `console.error` does, so a scan would fire on
   * every page that merely logged one.
   */
  pageExceptionCount?(): number;
  /**
   * JSONL snapshot of the session's ambient network capture. An empty string
   * means nothing to say; see {@link SESSION_NETWORK_LOG_PATH}.
   */
  networkLog?(): string;
  /**
   * How long no request has awaited its response, in ms (0 while one does).
   * With `since` (a `Date.now()` value), a request that started before it does
   * not count as awaited.
   */
  networkQuietMs?(since?: number): number;
  /** Tells the session's network clock an action is starting; it counts repeats per action. */
  networkActionBegan?(): void;
  /**
   * The session's Stagehand token counters, cumulative and not per-call: one
   * call's spend is the difference between two reads ({@link llmUsageDelta}).
   */
  metrics?(): StagehandTotalsSnapshot | undefined;
}

/**
 * Stagehand's `StagehandMetrics` narrowed to its `total*` fields. Structural,
 * not the library type, so this module keeps no runtime Stagehand dependency.
 */
export interface StagehandTotalsSnapshot {
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalReasoningTokens: number;
  totalCachedInputTokens: number;
  totalInferenceTimeMs: number;
}

/**
 * Always returns a record: an all-zero one says the call ran without reaching
 * the model (a plan-cache hit). Fields are clamped at zero because a negative
 * delta is a wrong measurement that would corrupt every rollup that sums it.
 */
export function llmUsageDelta(
  before: StagehandTotalsSnapshot,
  after: StagehandTotalsSnapshot,
  model: string,
): LlmUsage {
  // Rounded because the envelope contract types tokens as integers: a
  // fractional count would fail the envelope's parse and the invocation with it.
  const tokens = (from: number, to: number) => Math.max(0, Math.round(to - from));
  return {
    promptTokens: tokens(before.totalPromptTokens, after.totalPromptTokens),
    completionTokens: tokens(before.totalCompletionTokens, after.totalCompletionTokens),
    reasoningTokens: tokens(before.totalReasoningTokens, after.totalReasoningTokens),
    cachedInputTokens: tokens(before.totalCachedInputTokens, after.totalCachedInputTokens),
    inferenceTimeMs: Math.max(0, after.totalInferenceTimeMs - before.totalInferenceTimeMs),
    model,
  };
}

function isTimeoutMessage(msg: string): boolean {
  return /timed?\s*out|timeout/i.test(msg);
}

/** Cap on the post-goto `networkidle` wait: always-live apps (websockets,
 *  polling) never reach idle. */
const NETWORK_IDLE_QUIESCE_MS = 5_000;

/**
 * Bound on one evidence capture. Capture runs after a verb failed, against a
 * browser that may be wedged: an unbounded `page.screenshot()` on a stuck main
 * frame burns the whole invocation budget and returns no evidence. A healthy
 * screenshot takes tens of milliseconds, so this fires only on a stuck browser.
 */
const EVIDENCE_CAPTURE_TIMEOUT_MS = 10_000;

/**
 * Bound on the page-facts read (one in-page DOM walk, tens of ms on a healthy
 * page). It runs around every screenshot, so this is what an unresponsive page
 * can add to each action; a miss costs only that screenshot's place on the map.
 */
const PAGE_FACTS_TIMEOUT_MS = 1_500;

/** Bound on adopting or removing the overlay stylesheet; matters only on a wedged page. */
const OVERLAY_TOGGLE_TIMEOUT_MS = 1_500;

/**
 * Enforces the per-action deadline the library does not: Stagehand 3.3 applies
 * a goto's timeout only to the lifecycle wait, and awaits the `Page.navigate`
 * round trip unbounded, so a destination that black-holes packets hangs past it.
 *
 * The abandoned operation is not cancelled and runs until teardown closes the
 * browser; its rejection is swallowed. {@link isTimeoutMessage} must match the
 * message so an over-deadline action reports `timeout`.
 */
export function withDeadline<T>(op: Promise<T>, ms: number, what: string): Promise<T> {
  op.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${what} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
    op.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error as Error);
      },
    );
  });
}

/**
 * One step's time, shared by everything the compact path does in it. Nothing
 * below it has a limit of its own: a model that never stops generating would
 * otherwise hold the step until the whole invocation is killed. A part that
 * runs out rejects, so a late model answer is dropped before it can click.
 */
function stepBudget(timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs;
  // At least 1: a zero timeout means "no limit" to some callees.
  const left = () => Math.max(1, deadline - Date.now());
  return {
    left,
    expired: () => Date.now() >= deadline,
    timedOut: () => new Error(`${what} timed out after ${timeoutMs}ms`),
    within: async <T>(op: Promise<T>): Promise<T> => {
      try {
        return await withDeadline(op, left(), what);
      } catch (error) {
        // An interaction cut off by its own signal at the deadline says
        // "aborted"; the step ran out of time and must say so.
        if (Date.now() >= deadline) throw new Error(`${what} timed out after ${timeoutMs}ms`);
        throw error;
      }
    },
  };
}

/**
 * One browser call of the compact path, guarded as a direct click is: it does
 * not start once the invocation has aborted or the browser was retired, and a
 * call still in flight when the step gives up retires the browser, so a later
 * step never runs beside it.
 */
function supervisedCall<T>(
  budget: ReturnType<typeof stepBudget>,
  invocation: AbortSignal,
  operations: NonNullable<BrowserSessionResource["operations"]>,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (invocation.aborted) return Promise.reject(new Error("web invocation aborted"));
  if (operations.invalid)
    return Promise.reject(
      new Error("web browser resource is invalid after an abandoned operation"),
    );
  const signal = AbortSignal.any([invocation, AbortSignal.timeout(budget.left())]);
  let settled = false;
  const operation = operations.track(
    start(signal).finally(() => {
      settled = true;
    }),
  );
  // Async, so the throw rejects the race instead of escaping the abort event.
  return raceAbort(signal, operation, async () => {
    if (!settled) operations.invalidate();
    throw invocation.aborted ? new Error("web invocation aborted") : budget.timedOut();
  }).catch((error: unknown) => {
    // A call cut off by its own signal at the deadline says "aborted"; the
    // step ran out of time and must say so.
    throw budget.expired() && !invocation.aborted ? budget.timedOut() : error;
  });
}

function looksLikeNetworkChanged(error: unknown): boolean {
  return (
    error instanceof Error &&
    /ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|network change/i.test(error.message)
  );
}

/** The read only words a failure that is already decided, so it must not hold the action open. */
const ERROR_PAGE_CODE_READ_MS = 2_000;

/**
 * The `ERR_*` code Chromium printed on its error page. A failed navigation
 * lands on `chrome-error://` without throwing, so the page's text is the only
 * place the reason survives.
 */
async function errorPageCode(page: StagehandDriver["page"], left: number): Promise<string | null> {
  if (page.evaluate === undefined || left <= 0) return null;
  const budget = Math.min(ERROR_PAGE_CODE_READ_MS, left);
  const text = await withDeadline(
    page.evaluate(
      // The element both of Chromium's error pages print the code in, before
      // the visible text: inline script text is never searched.
      "(() => { const el = document.querySelector('#error-code, .error-code'); const m = /ERR_[A-Z0-9_]{3,60}/.exec((el && el.textContent) || (document.body && document.body.innerText) || ''); return m ? m[0] : ''; })()",
    ),
    budget,
    "error page read",
  ).catch(() => "");
  // Re-checked here: the value crossed from the page, and it goes into a diagnostic.
  return typeof text === "string" && /^ERR_[A-Z0-9_]{3,60}$/.test(text) ? text : null;
}

/**
 * A bare `page.goto` returns on the load event, which for an SPA fires before
 * the framework mounts. This adds one retry when goto throws a network-changed
 * error, one retry when it lands on `chrome-error://`, and a capped wait for
 * the page to go quiet whose timeout is swallowed.
 *
 * `settle` is that wait when the caller has one. Without it the wait is the
 * browser's own `networkidle`, which Chromium signals at most once per
 * document and never for a page that fetches after load or holds a stream
 * open: such a page then costs the whole cap on every navigation.
 */
export async function stableGoto(
  page: StagehandDriver["page"],
  url: string,
  timeout: number,
  settle?: () => Promise<unknown>,
): Promise<GotoQuiesce> {
  // One deadline for the whole settle, so the retries cannot multiply the
  // caller's budget: every await is bounded by what is left of it.
  const deadline = Date.now() + timeout;
  const navigate = async (): Promise<void> => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`navigation to ${url} timed out after ${timeout}ms`);
    await withDeadline(page.goto(url, { timeout: left }), left, `navigation to ${url}`);
  };
  try {
    await navigate();
  } catch (e) {
    if (!looksLikeNetworkChanged(e)) throw e;
    await navigate();
  }
  if (page.url().startsWith("chrome-error://")) {
    await navigate();
    if (page.url().startsWith("chrome-error://")) {
      const code = await errorPageCode(page, deadline - Date.now());
      const why =
        code === null
          ? "the residual net::ERR_NETWORK_CHANGED shape"
          : code.startsWith("ERR_CERT_")
            ? `net::${code}; the browser refused the host's certificate, which is also what a page gets from a host a secret is bound to, because the browser refuses the connection that would carry a bound secret`
            : `net::${code}`;
      throw new Error(
        `navigation to ${url} landed on ${page.url()}: Chromium rendered its synthetic error page twice (${why})`,
      );
    }
  }
  const wait =
    settle !== undefined
      ? settle
      : page.waitForLoadState !== undefined
        ? (left: number) => page.waitForLoadState?.("networkidle", left)
        : undefined;
  // The caller's settle carries its own caps and reports which one ran out;
  // cutting it off here as well would leave it running behind the screenshot.
  const left =
    settle !== undefined
      ? deadline - Date.now()
      : Math.min(NETWORK_IDLE_QUIESCE_MS, deadline - Date.now());
  if (wait === undefined || left <= 0) return { capped: false, waitedMs: 0, capMs: left };
  const started = Date.now();
  // The timeout is swallowed (the navigation itself succeeded) but reported.
  const capped = await withDeadline(Promise.resolve(wait(left)), left, "page quiesce").then(
    () => false,
    () => true,
  );
  return { capped, waitedMs: Date.now() - started, capMs: left };
}

/** How {@link stableGoto}'s wait for a quiet page ended. */
export interface GotoQuiesce {
  /** The wait ran out its cap (or failed): the page may still be loading. */
  capped: boolean;
  waitedMs: number;
  capMs: number;
}

/**
 * Strips query, fragment and userinfo from a settled URL before it enters
 * envelope data: apps park tokens, invite codes and session state there. A URL
 * that does not parse gets a textual strip, so it cannot keep its query.
 */
export function sanitizeSettledUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    const cut = raw.search(/[?#]/);
    return cut === -1 ? raw : raw.slice(0, cut);
  }
}

/**
 * Settles `op` against the invocation signal. Stagehand calls cannot be
 * cancelled, so on abort the in-flight operation is abandoned and teardown's
 * browser close reclaims it.
 *
 * `onAbort` may be async: the verb settles only once it is done, which lets
 * the session network log be flushed before the invocation returns. It must
 * never call into the browser.
 */
function raceAbort<T>(
  signal: AbortSignal,
  op: Promise<T>,
  onAbort: () => T | Promise<T>,
): Promise<T> {
  // The abandoned operation's rejection must not surface as unhandled.
  op.catch(() => undefined);
  if (signal.aborted) return Promise.resolve(onAbort());
  return new Promise<T>((resolve, reject) => {
    const onAbortEvent = (): void => resolve(onAbort());
    signal.addEventListener("abort", onAbortEvent, { once: true });
    op.then(
      (value) => {
        signal.removeEventListener("abort", onAbortEvent);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbortEvent);
        reject(error as Error);
      },
    );
  });
}

function emptyRawFor<A extends WebAction>(kind: A["kind"], message: string): RawOf<A> {
  if (kind === "waitForURL") return { satisfied: false, url: "", waitedMs: 0 } as RawOf<A>;
  if (kind === "click") return { clicked: false } as RawOf<A>;
  if (kind === "press") return { pressed: false } as RawOf<A>;
  if (kind === "fill") return { filled: false } as RawOf<A>;
  if (kind === "setInputFiles") return { selected: false } as RawOf<A>;
  if (kind === "inspect") return { data: null } as RawOf<A>;
  return (
    kind === "goto"
      ? ({ url: "", settled: false } as RawOf<A>)
      : kind === "act"
        ? ({ success: false, action: "", cacheStatus: "bypass", message } as RawOf<A>)
        : kind === "waitFor"
          ? ({
              satisfied: false,
              waitedMs: 0,
              selector: null,
              textContains: null,
              hydrated: null,
              gone: null,
            } as RawOf<A>)
          : ({ query: "", data: null } as RawOf<A>)
  ) as RawOf<A>;
}

/** Carries the cache decision so raw.cacheStatus cannot contradict the
 *  cache-decision diagnostic emitted beside it. */
function failedRawFor<A extends WebAction>(
  kind: A["kind"],
  key: string,
  cacheStatus: WebCacheStatus,
  message: string,
): RawOf<A> {
  if (kind === "waitForURL") return { satisfied: false, url: "", waitedMs: 0 } as RawOf<A>;
  if (kind === "click") return { clicked: false } as RawOf<A>;
  if (kind === "press") return { pressed: false } as RawOf<A>;
  if (kind === "fill") return { filled: false } as RawOf<A>;
  if (kind === "setInputFiles") return { selected: false } as RawOf<A>;
  if (kind === "inspect") return { data: null } as RawOf<A>;
  return (
    kind === "goto"
      ? ({ url: "", settled: false } as RawOf<A>)
      : kind === "act"
        ? ({ success: false, action: key, cacheStatus, message } as RawOf<A>)
        : kind === "waitFor"
          ? ({
              satisfied: false,
              waitedMs: 0,
              selector: null,
              textContains: null,
              hydrated: null,
              gone: null,
            } as RawOf<A>)
          : ({ query: key, data: null } as RawOf<A>)
  ) as RawOf<A>;
}

/** A capture or write that failed emits this warning instead of a dangling ref. */
export const WEB_EVIDENCE_WRITE_FAILED = "attest.web.evidence-write-failed";

/**
 * The session's ambient network capture, relative to the session's evidence
 * root. Session-scoped, so no EvidenceRef names it; the dashboard's Network
 * panel resolves it by this path.
 *
 * An empty log is never written: the sink treats a zero-byte artifact as a
 * failed pull. A capture that could not attach writes an
 * `{"kind":"unavailable",…}` record, so that never looks like a quiet page.
 */
export const SESSION_NETWORK_LOG_PATH = "web/network.jsonl";

const WAIT_POLL_INTERVAL_MS = 250;

/** For `hydrated` and `gone`. Finer than the textContains poll because each
 *  poll is one cheap in-page predicate, not a whole-DOM serialization. */
const IN_PAGE_POLL_INTERVAL_MS = 100;

/** How long a URL read still in flight at its deadline may take to settle
 *  before the page counts as wedged and its browser is discarded. About 50×
 *  the slowest healthy read seen on a saturated 2-vCPU Linux runner (~10 ms),
 *  so only a read that is truly stuck reaches it; that costs a wedged page's
 *  timeout this much extra, and nothing on a healthy one. */
export const URL_READ_DRAIN_MS = 500;

/** Whether the element carries React's `__reactProps$<hash>` expando, the key
 *  that holds its bound handlers. */
function hydratedExpression(selector: string): string {
  return `(function () {
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    return Object.keys(el).some(function (k) { return k.indexOf("__reactProps$") === 0; });
  })()`;
}

/** Every match must be off screen: an exit animation that clones the card is
 *  still there while any copy shows. */
function goneExpression(selector: string): string {
  return `(function () {
    var nodes = document.querySelectorAll(${JSON.stringify(selector)});
    for (var i = 0; i < nodes.length; i++) {
      var r = nodes[i].getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      var s = window.getComputedStyle(nodes[i]);
      if (s.visibility !== "hidden" && s.display !== "none") return false;
    }
    return true;
  })()`;
}

/** How long one in-page wait runs before the host asks again. A wedged renderer is noticed within it. */
const IN_PAGE_WAIT_SLICE_MS = 1_000;

/**
 * Waits inside the page for `condition` (an expression that is `true` once
 * met) and resolves `true` on the DOM mutation that meets it, or `false` when
 * the slice ends. One round trip per slice, where a host poll costs one per
 * look and still answers up to a full interval late.
 *
 * A look costs what the condition costs, and serializing a large document can
 * take many milliseconds of the page's own thread. So after each look the next
 * one waits at least four times as long as it took: a page that never stops
 * mutating keeps four fifths of its thread. The interval catches what no
 * mutation reports (a stylesheet or a finished animation changing what is
 * visible).
 *
 * The first look throws what the condition throws, so a malformed selector
 * fails the step at once. A later throw is the page's doing and reads as unmet.
 *
 * The wait dies with its document. The caller re-asks through
 * {@link pollInPage}, which is how it survives a navigation mid-wait.
 */
function waitInPageExpression(condition: string, sliceMs: number): string {
  return `(function () {
  var restUntil = 0;
  function met() {
    var started = performance.now();
    try { return (${condition}) === true; }
    finally { var ended = performance.now(); restUntil = ended + 4 * (ended - started); }
  }
  if (met()) return true;
  return new Promise(function (resolve) {
    var done = false, queued = false, observer = null;
    function finish(value) {
      if (done) return;
      done = true;
      if (observer) observer.disconnect();
      clearInterval(ticker);
      clearTimeout(end);
      resolve(value);
    }
    function look() {
      queued = false;
      if (done) return;
      try { if (met()) finish(true); } catch (e) {}
    }
    function queueLook() {
      if (queued || done) return;
      queued = true;
      setTimeout(look, Math.max(0, restUntil - performance.now()));
    }
    try {
      observer = new MutationObserver(queueLook);
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch (e) {}
    var ticker = setInterval(queueLook, ${IN_PAGE_POLL_INTERVAL_MS});
    var end = setTimeout(function () { finish(false); }, ${JSON.stringify(sliceMs)});
  });
})()`;
}

/**
 * The errors a poll may re-ask through while a navigation replaces the
 * document. `Inspected target navigated or closed` is ambiguous but safe to
 * re-ask: a real close answers the next call with a specific closed-target
 * error. Matched on message, not the `-32000` code, which also accompanies
 * malformed-selector and protocol faults that must stay failures.
 */
function isDocumentReplacementMessage(msg: string): boolean {
  return (
    msg.includes("Execution context was destroyed") ||
    msg.includes("Cannot find context with specified id") ||
    msg.includes("Cannot find context specified id") ||
    msg.includes("main world not ready") ||
    msg.includes("Inspected target navigated or closed")
  );
}

class WebURLWaitError extends Error {
  constructor(
    message: string,
    readonly timedOut = false,
    readonly unmatched = false,
  ) {
    super(message);
  }
}

/**
 * Runs `fire` once `performance.now()` has reached `at`; returns a cancel. A
 * Node timer can fire a few milliseconds early on the monotonic clock (libuv
 * measures from the loop time cached at the start of the iteration), and the
 * URL wait compares deadlines against `performance.now()`, so the timer
 * re-arms until that clock agrees.
 */
function atMonotonic(at: number, fire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  // Always through a timer, even when `at` has passed: callers rely on `fire`
  // never running before they finish wiring their other listeners.
  const arm = (delay: number) => {
    timer = setTimeout(() => {
      const left = at - performance.now();
      if (left > 0) arm(Math.ceil(left));
      else fire();
    }, delay);
  };
  arm(Math.max(0, Math.ceil(at - performance.now())));
  return () => clearTimeout(timer);
}

/** Tracks the read's real settlement separately from the caller's deadline:
 * a read still in flight when the caller gives up invalidates the browser. */
function supervisedURLRead<T>(
  read: () => Promise<T>,
  deadline: number,
  signal: AbortSignal,
  operations: NonNullable<BrowserSessionResource["operations"]>,
  crashSignal?: AbortSignal,
): Promise<T> {
  const crashed = () => new WebURLWaitError("web.waitForURL leased browser page is unavailable");
  if (crashSignal?.aborted) {
    operations.invalidate();
    return Promise.reject(crashed());
  }
  let settled = false;
  const operation = operations.track(
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw new WebURLWaitError("web.waitForURL invocation aborted", true);
        if (crashSignal?.aborted) throw crashed();
        if (performance.now() >= deadline)
          throw new WebURLWaitError("web.waitForURL browser read exceeded its deadline", true);
        return read();
      })
      .finally(() => {
        settled = true;
      }),
  );
  return new Promise<T>((resolve, reject) => {
    const cancel = (message: string) => {
      cleanup();
      if (!settled) operations.invalidate();
      reject(new WebURLWaitError(message, true));
    };
    const abort = () => cancel("web.waitForURL invocation aborted");
    // A read the deadline catches in flight is not yet proof of a wedged page.
    // Its late answer never counts; it only gets a bounded chance to settle
    // before the browser is discarded.
    let overdueFired = false;
    const overdue = () => {
      overdueFired = true;
      cleanup();
      const message = "web.waitForURL browser read exceeded its deadline";
      if (settled) return reject(new WebURLWaitError(message, true));
      let drained = false;
      const giveUp = () => {
        if (drained) return;
        drained = true;
        stopDrain();
        signal.removeEventListener("abort", giveUp);
        crashSignal?.removeEventListener("abort", giveUp);
        if (!settled) operations.invalidate();
        reject(crashSignal?.aborted ? crashed() : new WebURLWaitError(message, true));
      };
      const stopDrain = atMonotonic(performance.now() + URL_READ_DRAIN_MS, giveUp);
      signal.addEventListener("abort", giveUp, { once: true });
      crashSignal?.addEventListener("abort", giveUp, { once: true });
      operation.then(giveUp, giveUp);
    };
    const crash = () => {
      cleanup();
      // Stagehand can leave evaluate pending after Inspector.targetCrashed.
      operations.invalidate();
      reject(crashed());
    };
    const cleanup = () => {
      stopTimer();
      signal.removeEventListener("abort", abort);
      crashSignal?.removeEventListener("abort", crash);
    };
    const stopTimer = atMonotonic(deadline, overdue);
    signal.addEventListener("abort", abort, { once: true });
    crashSignal?.addEventListener("abort", crash, { once: true });
    operation.then(
      (answer) => {
        cleanup();
        // A busy event loop can deliver this result before the overdue timer fires.
        if (signal.aborted)
          return reject(new WebURLWaitError("web.waitForURL invocation aborted", true));
        if (crashSignal?.aborted) return crash();
        if (performance.now() >= deadline)
          return reject(
            new WebURLWaitError("web.waitForURL browser read exceeded its deadline", true),
          );
        resolve(answer);
      },
      (error: unknown) => {
        cleanup();
        // Past the deadline the wait timed out, whatever the late read did.
        if (overdueFired)
          return reject(
            new WebURLWaitError("web.waitForURL browser read exceeded its deadline", true),
          );
        reject(error);
      },
    );
    if (signal.aborted) abort();
    else if (crashSignal?.aborted) crash();
  });
}

async function observeURL(
  page: StagehandDriver["page"],
  condition: ReturnType<typeof parseWaitForURL>,
  deadline: number,
  signal: AbortSignal,
  operations: NonNullable<BrowserSessionResource["operations"]>,
  raw: WebWaitForURLRaw,
): Promise<void> {
  const evaluate = page.evaluate?.bind(page);
  if (!evaluate) throw new WebURLWaitError("web.waitForURL requires live main-frame evaluation");
  const started = performance.now();
  const check = (unmatched = false) => {
    if (signal.aborted) throw new WebURLWaitError("web.waitForURL invocation aborted", true);
    if (page.crashSignal?.aborted) {
      operations.invalidate();
      throw new WebURLWaitError("web.waitForURL leased browser page is unavailable");
    }
    if (performance.now() >= deadline)
      throw new WebURLWaitError(
        unmatched
          ? "web.waitForURL did not observe a matching URL before its deadline"
          : "web.waitForURL live URL observation timed out",
        true,
        unmatched,
      );
  };
  // Observes current state, not every transient URL or a final redirect target.
  try {
    let lastReadUnmatched = false;
    for (;;) {
      // Only expiry after a completed nonmatching read is an ordinary nonmatch.
      // A replaced context or a wedged read must not authorize a fallback.
      check(lastReadUnmatched);
      lastReadUnmatched = false;
      let value: unknown;
      let observed = false;
      try {
        // Not page.url(): Stagehand 3.3 caches goto's request there, even on a closed page.
        value = await supervisedURLRead(
          () => evaluate("location.href"),
          deadline,
          signal,
          operations,
          page.crashSignal,
        );
        observed = true;
      } catch (error) {
        if (signal.aborted) throw new WebURLWaitError("web.waitForURL invocation aborted", true);
        if (error instanceof WebURLWaitError) throw error;
        const message = error instanceof Error ? error.message : "";
        // "navigated or closed" is ambiguous: retrying it can hide a terminal
        // close forever, so here it fails.
        if (message.includes("Inspected target navigated or closed"))
          throw new WebURLWaitError("web.waitForURL live URL observation failed");
        if (!isDocumentReplacementMessage(message)) {
          if (
            error instanceof Error &&
            (error.name === "TimeoutError" || isTimeoutMessage(message))
          )
            throw new WebURLWaitError("web.waitForURL live URL observation timed out", true);
          throw new WebURLWaitError("web.waitForURL live URL observation failed");
        }
      }
      check();
      if (observed) {
        let canonical: string;
        try {
          if (typeof value !== "string") throw new Error();
          canonical = new URL(value).href;
        } catch {
          throw new WebURLWaitError("web.waitForURL received a malformed live URL observation");
        }
        raw.url = sanitizeSettledUrl(canonical);
        const matches = condition.matches(canonical);
        check();
        if (matches) {
          raw.satisfied = true;
          return;
        }
        lastReadUnmatched = true;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          stopTimer();
          signal.removeEventListener("abort", done);
          resolve();
        };
        // The final sleep ends at the deadline itself, so it cannot launch a
        // fresh CDP read with a sub-millisecond budget.
        const stopTimer = atMonotonic(
          Math.min(performance.now() + IN_PAGE_POLL_INTERVAL_MS, deadline),
          done,
        );
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    }
  } finally {
    raw.waitedMs = Math.max(0, performance.now() - started);
  }
}

/**
 * The host loop behind the `hydrated`, `gone` and selector waits. It polls
 * from the host, not through one long-lived page promise, because a navigation
 * would kill that promise. A navigation mid-poll is not an answer: the new
 * document is asked again within the remaining budget, so the wait never
 * reports a condition it did not observe. Running out the deadline is an unmet
 * wait (false), not a fault.
 */
async function pollInPage<T>(
  poll: {
    attempt: (remainingMs: number) => Promise<T>;
    satisfied: (answer: T) => boolean;
    /** Names the poll in the deadline message. */
    what: string;
    intervalMs: number;
  },
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  for (;;) {
    if (signal.aborted) return false;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let answer: { value: T } | undefined;
    try {
      answer = { value: await withDeadline(poll.attempt(left), left, poll.what) };
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      if (isDocumentReplacementMessage(e.message)) {
        // Checked before the timeout shape on purpose: a replacement whose
        // message also reads as a timeout must still be re-asked.
        answer = undefined;
      } else if (isTimeoutMessage(e.message)) {
        return false;
      } else {
        throw e;
      }
    }
    // This loop is abandoned on abort and can still receive a late browser
    // success, which must not enter the next wait half.
    if (signal.aborted) return false;
    if (answer !== undefined && poll.satisfied(answer.value)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(poll.intervalMs, remaining)));
  }
}

/**
 * `false` means the deadline elapsed (the timeout outcome); any other throw
 * propagates as a failure. All given halves must hold within the one deadline.
 */
async function waitUntilSatisfied(
  driver: StagehandDriver,
  wp: WebWaitForPayload,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  if (wp.selector !== null) {
    if (driver.page.waitForSelector === undefined) {
      throw new Error(
        "this driver cannot wait on selectors (the browser handle exposes no waitForSelector); wait on textContains instead",
      );
    }
    const selector = wp.selector;
    const waitForSelector = driver.page.waitForSelector.bind(driver.page);
    const selected = await pollInPage(
      {
        // Passing the remaining budget on every re-ask keeps a navigation
        // from extending the caller's deadline.
        attempt: (remainingMs) => waitForSelector(selector, { timeout: remainingMs }),
        satisfied: () => true,
        what: `wait for selector ${wp.selector}`,
        // Used only after a replaced document; 250ms avoids a tight retry
        // loop while the new one commits.
        intervalMs: WAIT_POLL_INTERVAL_MS,
      },
      deadline,
      signal,
    );
    if (!selected) return false;
  }
  const evaluateInPage = driver.page.evaluate?.bind(driver.page);
  // Resolved by the mutation that meets the condition; `pollInPage` re-asks
  // after each slice and after a navigation replaced the document.
  const waitInPage = (condition: string, what: string): Promise<boolean> =>
    pollInPage(
      {
        attempt: (remainingMs) =>
          (evaluateInPage as NonNullable<typeof evaluateInPage>)(
            waitInPageExpression(condition, Math.min(IN_PAGE_WAIT_SLICE_MS, remainingMs)),
          ),
        satisfied: (answer) => answer === true,
        what,
        // The attempt itself waits, so this only spaces re-asks while a new
        // document commits.
        intervalMs: SETTLE_POLL_INTERVAL_MS,
      },
      deadline,
      signal,
    );
  if (wp.textContains !== null && evaluateInPage !== undefined) {
    // The same serialization `content()` reads, searched where it lives: a
    // host poll would ship the whole document across on every look.
    const found = await waitInPage(
      `document.documentElement.outerHTML.includes(${JSON.stringify(wp.textContains)})`,
      "wait for text",
    );
    if (!found) return false;
  } else if (wp.textContains !== null) {
    const needle = wp.textContains;
    for (;;) {
      if (signal.aborted) return false;
      // `content()` evaluates in the page, so a wedged renderer would hold an
      // unbounded read open past the caller's deadline.
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let html: string;
      try {
        html = await withDeadline(driver.page.content(), left, "page content read");
      } catch (e) {
        if (e instanceof Error && isTimeoutMessage(e.message)) return false;
        throw e;
      }
      // `break`, never `return true`: the conditions AND together, so a
      // satisfied text must fall through to the hydrated/gone halves below.
      if (html.includes(needle)) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(WAIT_POLL_INTERVAL_MS, remaining)),
      );
    }
  }
  if (wp.hydrated !== null) {
    if (driver.page.evaluate === undefined) {
      throw new Error(
        "this driver cannot wait on hydration (the browser handle exposes no evaluate); wait on a selector or textContains instead",
      );
    }
    const hydrated = wp.hydrated;
    const evaluate = driver.page.evaluate.bind(driver.page);
    const bound = await pollInPage(
      {
        attempt: () => evaluate(hydratedExpression(hydrated)),
        satisfied: (answer) => answer === true,
        what: `hydration poll for ${wp.hydrated}`,
        intervalMs: IN_PAGE_POLL_INTERVAL_MS,
      },
      deadline,
      signal,
    );
    if (!bound) return false;
  }
  if (wp.gone !== null) {
    if (driver.page.evaluate === undefined) {
      throw new Error(
        "this driver cannot wait on an element leaving (the browser handle exposes no evaluate); wait on the next screen's selector or textContains instead",
      );
    }
    const left = await waitInPage(goneExpression(wp.gone), `gone wait for ${wp.gone}`);
    if (!left) return false;
  }
  return true;
}

/** `capped` lists the conditions still pending when the settle wait stopped. */
interface SettleOutcome {
  capped: SettleCondition[];
  waitedMs: number;
}

const SETTLE_READ_TIMEOUT_MS = Math.max(LOAD_SETTLE_CAP_MS, BUSY_SETTLE_CAP_MS);
const SCREENSHOT_SETTLE = { quietWindowMs: NETWORK_QUIET_WINDOW_MS, loadCapMs: LOAD_SETTLE_CAP_MS };
/**
 * After a navigation: a first load with a genuine multi-second fetch keeps the
 * allowance the old `networkidle` wait gave it. It is only ever spent on a
 * document still loading or a request still awaited; streams, polls and
 * requests from before the action never hold it.
 */
const NAVIGATION_SETTLE = {
  quietWindowMs: NAVIGATION_QUIET_WINDOW_MS,
  loadCapMs: NETWORK_IDLE_QUIESCE_MS,
};

/**
 * A bounded, best-effort wait before an evidence screenshot: document loaded,
 * network quiet, no busy marker, then no finite animation running. Animations
 * get their own cap after the load wait because a fade-in begins only once its
 * content is in. Caps and their tradeoffs are in web-capture.ts.
 *
 * `since` is when the action began: a request already in flight then is not
 * waited for (a long poll, a stream), see `networkQuietMs`.
 *
 * Never a verdict: an unmet condition is reported and the screenshot is taken
 * anyway. `undefined` means the page could not answer at all.
 */
async function settleBeforeCapture(
  driver: StagehandDriver,
  busySelectors: readonly string[],
  signal: AbortSignal,
  since?: number,
  // A navigation gets the longer window and load cap a `goto` has always had.
  { quietWindowMs, loadCapMs }: { quietWindowMs: number; loadCapMs: number } = SCREENSHOT_SETTLE,
): Promise<SettleOutcome | undefined> {
  const evaluate = driver.page.evaluate;
  if (evaluate === undefined || signal.aborted) return undefined;
  const expression = settleExpression(busySelectors);
  const started = Date.now();
  const quiet = () =>
    driver.networkQuietMs === undefined || driver.networkQuietMs(since) >= quietWindowMs;
  // A document being replaced reads as "not ready" and the wait goes on. Any
  // other failure ends it: a read that hangs or errors once will do so again.
  const read = async (until: number): Promise<SettleState | undefined> => {
    try {
      const answer = await withDeadline(
        evaluate.call(driver.page, expression),
        // One read answers in milliseconds. The longer navigation cap is for a
        // page that is loading, not for a renderer that has stopped answering.
        Math.max(1, Math.min(until - Date.now(), SETTLE_READ_TIMEOUT_MS)),
        "capture settle read",
      );
      return settleStateFrom(answer);
    } catch (e) {
      return e instanceof Error && isDocumentReplacementMessage(e.message)
        ? { ready: false, busy: 0, animating: 0 }
        : undefined;
    }
  };
  const pause = (until: number) =>
    new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Math.min(SETTLE_POLL_INTERVAL_MS, until - Date.now()))),
    );
  const outcome = (state: SettleState): SettleOutcome | undefined => {
    if (signal.aborted) return undefined;
    const capped: SettleCondition[] = [];
    if (!state.ready) capped.push("ready-state");
    if (!quiet()) capped.push("network");
    if (state.busy > 0) capped.push("busy");
    if (state.animating > 0) capped.push("animations");
    if ((state.long ?? 0) > 0) capped.push("long-animations");
    return { capped, waitedMs: Date.now() - started };
  };

  const loadUntil = started + Math.max(loadCapMs, BUSY_SETTLE_CAP_MS);
  let state = await read(loadUntil);
  if (state === undefined) return undefined;
  for (;;) {
    if (signal.aborted) return undefined;
    const elapsed = Date.now() - started;
    const loading = (!state.ready || !quiet()) && elapsed < loadCapMs;
    const busy = state.busy > 0 && elapsed < BUSY_SETTLE_CAP_MS;
    if (!loading && !busy) break;
    await pause(loadUntil);
    const next = await read(loadUntil);
    if (next === undefined) return outcome(state);
    state = next;
  }
  const animationsUntil = Date.now() + ANIMATION_SETTLE_CAP_MS;
  while (state.animating > 0 && Date.now() < animationsUntil) {
    if (signal.aborted) return undefined;
    await pause(animationsUntil);
    const next = await read(animationsUntil);
    if (next === undefined) break;
    state = next;
  }
  return outcome(state);
}

function realExecute<A extends WebAction>(
  driver: StagehandDriver,
  action: A,
  resolved: ResolvedWebConfig,
  ctx: ExecutorContext,
  state: WebSessionState,
  evidence: BrowserEvidenceWriter | undefined,
  filesystem: "shared" | undefined,
  operations?: BrowserSessionResource["operations"],
  urlObservation?: { condition: ReturnType<typeof parseWaitForURL>; deadline: number },
): Promise<ExecutorOutcome<RawOf<A>>> {
  const seq = state.nextSeq();
  // On the clock the session's network recorder stamps requests with.
  const began = Date.now();
  // A request the previous action started still holds this action's
  // screenshot: a save slower than its own step would otherwise be
  // photographed half done here, with nothing said. One older than that has
  // already outlived a whole step's wait, and that step reported it, so it
  // is not waited for a third time. A navigation owes the old page nothing.
  const heldSince = action.kind === "goto" ? began : (state.actionClock.previous ?? began);
  state.actionClock.previous = began;
  driver.networkActionBegan?.();
  // What a goto's own wait left pending; its screenshot reports it too.
  let navigated: SettleOutcome | undefined;
  const p = action.payload;
  const timeout = (p.timeoutMs as number | null) ?? resolved.defaultTimeoutMs;
  const key = actionKeyOf(action);
  const urlRaw: WebWaitForURLRaw = { satisfied: false, url: "", waitedMs: 0 };
  let urlStarted: number | undefined;
  let urlFinished = false;
  // A capture error can quote page or control text, so for these kinds its
  // message is replaced: fill input must never reach a diagnostic.
  const captureError = (error: unknown) =>
    action.kind === "click" ||
    action.kind === "press" ||
    action.kind === "fill" ||
    action.kind === "waitForURL"
      ? "browser capture or evidence write failed"
      : error instanceof Error
        ? error.message
        : String(error);

  const label = ((p as { label?: string | null }).label ?? null) || key;

  // The rings are marked now, before the verb runs, so `since` is exactly what
  // this action's driver did. Absent unless the suite runs per device.
  const controlsApi = resolved.inventory === true ? driver.page.controls : undefined;
  const controlsMark = controlsApi?.mark();
  /**
   * The action's `controls`. `offered` is the only part that needs the page;
   * the rest comes from memory, so it is also what a failed or aborted action
   * can still report. A failure to assemble it is silent absence: the inventory
   * annotates evidence and never decides a verdict.
   */
  const controlsRecord = (offered?: ReturnType<typeof offeredFrom>): ControlCapture | undefined => {
    if (controlsApi === undefined || controlsMark === undefined) return undefined;
    try {
      let pageUrl: string | undefined;
      try {
        pageUrl = driver.page.url();
      } catch {
        pageUrl = undefined;
      }
      return captureOf(
        controlsApi.device,
        activityFrom(controlsApi.since(controlsMark), pageUrl),
        offered,
      );
    } catch {
      return undefined;
    }
  };
  const actVariables = action.kind === "act" ? (action.payload as WebActPayload).variables : null;
  const llmDetail = (r?: ActResult): NonNullable<SubActionDetail["llm"]> | undefined => {
    if (action.kind !== "act" && action.kind !== "extract") return undefined;
    if (r === undefined) return { prompt: key };
    return {
      prompt: key,
      ...(r.actionDescription ? { actionDescription: r.actionDescription } : {}),
      actions: (r.actions ?? []).map((a) => ({
        method: a.method ?? "act",
        arguments: redactActArguments(a.arguments ?? [], actVariables),
        ...(a.selector ? { selector: a.selector } : {}),
        ...(a.description ? { description: a.description } : {}),
      })),
    };
  };
  const subDetail = (opts: {
    cacheStatus?: WebCacheStatus;
    failureMessage?: string;
    r?: ActResult;
  }): SubActionDetail => {
    const llm = llmDetail(opts.r);
    return {
      label,
      ...(opts.cacheStatus !== undefined ? { cacheStatus: opts.cacheStatus } : {}),
      ...(opts.failureMessage !== undefined ? { failureMessage: opts.failureMessage } : {}),
      ...(llm !== undefined ? { llm } : {}),
    };
  };

  /**
   * Captures one channel, writes the bytes, and only then emits the ref, so a
   * ref never names bytes that did not land. A capture or write that throws
   * becomes a warning. A `"suppressed"` write emits neither ref nor warning.
   *
   * Zero bytes are never referenced: the runner's sink treats an empty file as
   * a failed pull. `emptyIsSilence` marks a channel that can legitimately have
   * nothing to say; elsewhere zero bytes are a broken capture and warn. The
   * writer decides "empty", not this function, so suppression keeps precedence
   * over the empty warning.
   */
  const captureAndRef = async (
    refs: EvidenceRef[],
    downgrades: Diagnostic[],
    kind: string,
    label: string,
    capture: () => Promise<Uint8Array | string>,
    opts: { emptyIsSilence?: boolean; afterCapture?: () => Promise<void> } = {},
  ): Promise<void> => {
    if (ctx.signal.aborted || operations?.invalid) return;
    const ref = evidenceRef(kind, seq, action.kind, label);
    try {
      // Bounded: the browser may already be wedged (see EVIDENCE_CAPTURE_TIMEOUT_MS).
      const payload = await (action.kind === "waitForURL" &&
      operations &&
      (kind === "screenshot" || kind === "dom")
        ? supervisedURLRead(
            capture,
            performance.now() + EVIDENCE_CAPTURE_TIMEOUT_MS,
            ctx.signal,
            operations,
            driver.page.crashSignal,
          )
        : withDeadline(capture(), EVIDENCE_CAPTURE_TIMEOUT_MS, `${action.kind} ${kind} capture`));
      if (ctx.signal.aborted) return;
      // Runs outside the capture's deadline, so slow metadata cannot discard
      // pixels that already arrived.
      await opts.afterCapture?.();
      if (ctx.signal.aborted) return;
      if (evidence === undefined) return;
      const outcome = await evidence.write(ref.path, payload);
      if (outcome === "written") refs.push(ref);
      if (outcome === "empty" && opts.emptyIsSilence !== true) {
        downgrades.push({
          severity: "warning",
          code: WEB_EVIDENCE_WRITE_FAILED,
          message: `web ${action.kind} ${kind} evidence could not be captured: the capture returned zero bytes`,
          detail: { kind, path: ref.path } as JsonObject,
        });
      }
    } catch (e) {
      downgrades.push({
        severity: "warning",
        code: WEB_EVIDENCE_WRITE_FAILED,
        message: `web ${action.kind} ${kind} evidence could not be captured: ${captureError(e)}`,
        detail: { kind, path: ref.path } as JsonObject,
      });
    }
  };

  /**
   * Refreshes the session's network log. It runs on every action, pass or
   * fail: the runner pulls evidence before teardown, so a flush at close would
   * arrive too late. It never calls into the browser, so it also runs on the
   * abort path, where the traffic is often the diagnosis (a goto hung on a
   * pending XHR). A failed write is reported on every path. Flushes are
   * serialized through {@link WebSessionState.networkFlush}.
   */
  const flushNetworkLog = async (downgrades: Diagnostic[]): Promise<void> => {
    if (evidence === undefined || driver.networkLog === undefined) return;
    const writer = evidence;
    const readLog = (): string => driver.networkLog?.() ?? "";
    // The snapshot is taken inside the queued turn, so a flush that waited
    // writes the newer cumulative log, not a stale one over a newer file.
    const mine = state.networkFlush.tail.then(async () => {
      const jsonl = readLog();
      // A zero-byte artifact would be reported by the sink as a pull gap.
      if (jsonl === "") return;
      // Declared JSONL so redaction is applied per decoded string leaf. The
      // free-text rules run past a JSON string's closing quote and would emit
      // a line the dashboard cannot parse. See `redactJsonlText`.
      await writer.write(SESSION_NETWORK_LOG_PATH, jsonl, "jsonl");
    });
    // The tail must survive a failed write: a rejected tail would reject
    // every later flush of the session before it reached the disk.
    state.networkFlush.tail = mine.catch(() => undefined);
    try {
      await mine;
    } catch (e) {
      downgrades.push({
        severity: "warning",
        code: WEB_EVIDENCE_WRITE_FAILED,
        message: `the session network log could not be written: ${captureError(e)}`,
        detail: { kind: "network", path: SESSION_NETWORK_LOG_PATH } as JsonObject,
      });
    }
  };

  /**
   * The page facts the run map places this screenshot by. Every failure is the
   * same silent absence: the facts annotate evidence and must never become a
   * verdict or a warning.
   *
   * Never for `waitForURL`: every browser read on that path is supervised, and
   * an unsupervised extra read would break that accounting.
   */
  const readPageFacts = async (): Promise<{ page: SubActionPage; answer: string } | undefined> => {
    const evaluate = driver.page.evaluate;
    if (action.kind === "waitForURL" || evaluate === undefined) return undefined;
    if (ctx.signal.aborted || operations?.invalid) return undefined;
    try {
      const answer = await withDeadline(
        evaluate.call(driver.page, PAGE_FACTS_EXPRESSION),
        PAGE_FACTS_TIMEOUT_MS,
        `${action.kind} page facts`,
      );
      const page = pageFactsFrom(answer);
      return page === undefined || typeof answer !== "string" ? undefined : { page, answer };
    } catch {
      return undefined;
    }
  };

  /**
   * The controls the page offers, under the same sheet and the same deadline as
   * the page facts. Same silent absence, and never for `waitForURL`.
   */
  const readControls = async (): Promise<ReturnType<typeof offeredFrom>> => {
    const evaluate = driver.page.evaluate;
    if (controlsApi === undefined || action.kind === "waitForURL" || evaluate === undefined)
      return undefined;
    if (ctx.signal.aborted || operations?.invalid) return undefined;
    try {
      return offeredFrom(
        await withDeadline(
          evaluate.call(driver.page, CONTROLS_EXPRESSION),
          PAGE_FACTS_TIMEOUT_MS,
          `${action.kind} controls`,
        ),
      );
    } catch {
      return undefined;
    }
  };

  /** Not for `waitForURL`, for the reason {@link readPageFacts} gives. */
  const preparesScreenshot = (): boolean =>
    action.kind !== "waitForURL" &&
    driver.page.evaluate !== undefined &&
    !ctx.signal.aborted &&
    operations?.invalid !== true;

  /**
   * Returns whether the page may now hold the overlay stylesheet, which
   * decides the restore: a confirmed adoption, or a timed-out one that may
   * still land.
   */
  const hideOverlays = async (): Promise<boolean> => {
    const selectors = resolved.capture.hideSelectors;
    const evaluate = driver.page.evaluate;
    if (selectors.length === 0 || evaluate === undefined || !preparesScreenshot()) return false;
    try {
      const answer = await withDeadline(
        evaluate.call(driver.page, hideOverlaysExpression(selectors)),
        OVERLAY_TOGGLE_TIMEOUT_MS,
        `${action.kind} overlay hide`,
      );
      return answer === "hidden";
    } catch (e) {
      return e instanceof Error && isTimeoutMessage(e.message);
    }
  };

  /**
   * Runs on every path including abort: a timed-out invocation can leave its
   * session in use, and the scenario must get the page back as it was. A
   * replaced document never had the sheet, so that failure is no warning.
   */
  const restoreOverlays = async (downgrades: Diagnostic[]): Promise<void> => {
    const evaluate = driver.page.evaluate;
    if (evaluate === undefined) return;
    try {
      await withDeadline(
        evaluate.call(driver.page, RESTORE_OVERLAYS_EXPRESSION),
        OVERLAY_TOGGLE_TIMEOUT_MS,
        `${action.kind} overlay restore`,
      );
    } catch (e) {
      if (ctx.signal.aborted) return;
      if (e instanceof Error && isDocumentReplacementMessage(e.message)) return;
      downgrades.push({
        severity: "warning",
        code: WEB_CAPTURE_RESTORE_FAILED,
        message: `web ${action.kind}: the stylesheet hiding capture overlays could not be removed after the screenshot (${captureError(e)}); the configured hideSelectors may stay hidden on this page`,
        detail: { selectors: [...resolved.capture.hideSelectors] },
      });
    }
  };

  /** Parsed here too, because a hand-built payload the verb refused still
   *  reaches its failure screenshot. */
  const highlightSelectors = (): readonly string[] => {
    if (action.kind !== "inspect") return [];
    const parsed = highlightSchema.safeParse((action.payload as WebInspectPayload).highlight);
    if (!parsed.success) return [];
    return typeof parsed.data === "string" ? [parsed.data] : parsed.data;
  };

  /**
   * `applied` says whether the page may now hold the outline sheet, which
   * decides the removal, as for {@link hideOverlays}. `record` is absent when
   * the page gave no counts; that costs only the outline, never the verb.
   */
  const applyHighlight = async (
    selectors: readonly string[],
  ): Promise<{ applied: boolean; record?: SubActionHighlight[] }> => {
    const evaluate = driver.page.evaluate;
    if (selectors.length === 0 || evaluate === undefined || !preparesScreenshot())
      return { applied: false };
    try {
      const answer = await withDeadline(
        evaluate.call(driver.page, highlightExpression(selectors)),
        OVERLAY_TOGGLE_TIMEOUT_MS,
        `${action.kind} highlight`,
      );
      const counts = highlightCountsFrom(answer, selectors.length);
      if (counts === undefined) return { applied: true };
      return {
        applied: true,
        record: selectors.map((selector, i) => ({ selector, matched: counts[i] ?? 0 })),
      };
    } catch (e) {
      return { applied: e instanceof Error && isTimeoutMessage(e.message) };
    }
  };

  /**
   * Same rules as {@link restoreOverlays}. Returns whether the sheet was still
   * on the page: a sheet that is gone means the screenshot may show another
   * document than the one counted. No selector goes into the warning, since a
   * diagnostic is a second place a selector-borne value could leak from.
   */
  const removeHighlight = async (downgrades: Diagnostic[]): Promise<boolean> => {
    const evaluate = driver.page.evaluate;
    if (evaluate === undefined) return false;
    try {
      const answer = await withDeadline(
        evaluate.call(driver.page, REMOVE_HIGHLIGHT_EXPRESSION),
        OVERLAY_TOGGLE_TIMEOUT_MS,
        `${action.kind} highlight removal`,
      );
      return answer === "removed";
    } catch (e) {
      if (ctx.signal.aborted) return false;
      if (e instanceof Error && isDocumentReplacementMessage(e.message)) return false;
      downgrades.push({
        severity: "warning",
        code: WEB_CAPTURE_RESTORE_FAILED,
        message: `web ${action.kind}: the stylesheet outlining the highlighted elements could not be removed after the screenshot (${captureError(e)}); they may stay outlined on this page`,
      });
      return false;
    }
  };

  const prepareScreenshot = (): Promise<SettleOutcome | undefined> => {
    if (!preparesScreenshot()) return Promise.resolve(undefined);
    // The goto already waited out its caps on this page; waiting again here
    // would pay them twice for the same pending work.
    if (navigated !== undefined && navigated.capped.length > 0) return Promise.resolve(navigated);
    // After a goto that settled this is one read: the overlays are hidden
    // now, and the pixels must be taken from a page still at rest.
    return settleBeforeCapture(driver, resolved.capture.busySelectors, ctx.signal, heldSince);
  };

  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Waits, bounded, for a restyled or resized page to be drawable. Never throws. */
  const settleView = async (evaluate: NonNullable<StagehandDriver["page"]["evaluate"]>) => {
    const until = Date.now() + VIEW_SETTLE_CAP_MS;
    await pause(VIEW_REFLOW_MS);
    while (Date.now() < until && !ctx.signal.aborted) {
      try {
        const ready = await withDeadline(
          evaluate.call(driver.page, VIEW_READY_EXPRESSION),
          Math.max(1, until - Date.now()),
          `${action.kind} view settle`,
        );
        const quiet =
          driver.networkQuietMs === undefined || driver.networkQuietMs() >= NETWORK_QUIET_WINDOW_MS;
        if (ready === true && quiet) return;
      } catch {
        return;
      }
      await pause(SETTLE_POLL_INTERVAL_MS);
    }
  };

  /**
   * One extra screenshot of the screen just captured, per configured view, once
   * per distinct screen per session (ADR-009 D8). Every view that touched the
   * page is undone before this returns, on every path; a view failure is a
   * warning and never a verdict.
   */
  const captureViews = async (
    refs: EvidenceRef[],
    downgrades: Diagnostic[],
    baseline: SubActionPage,
  ): Promise<void> => {
    const emulate = driver.page.emulateView;
    const evaluate = driver.page.evaluate;
    if (evidence === undefined || emulate === undefined || evaluate === undefined) return;
    const due = (resolved.views ?? []).filter(
      (view) => !state.viewsDone.has(viewKey(view, baseline)),
    );
    if (due.length === 0) return;
    const deadline = Date.now() + VIEW_PASS_BUDGET_MS;
    const skipped: ViewName[] = [];
    for (const view of due) {
      if (ctx.signal.aborted || operations?.invalid) break;
      if (Date.now() >= deadline) {
        skipped.push(view);
        continue;
      }
      // Spent even if this view fails: a screen that cannot be drawn this
      // way once will not be retried at every later step.
      state.viewsDone.add(viewKey(view, baseline));
      const ref: EvidenceRef = {
        kind: "view-screenshot",
        path: `web/${pad3(seq)}-${action.kind}.${view}.png`,
        label: `${view}: after: ${label}`,
        view,
      };
      try {
        await withDeadline(
          emulate.call(driver.page, view),
          VIEW_EMULATE_TIMEOUT_MS,
          `${action.kind} ${view} view`,
        );
        await settleView(evaluate);
        if (ctx.signal.aborted) break;
        const bytes = await withDeadline(
          driver.page.screenshot({ type: "png" }),
          EVIDENCE_CAPTURE_TIMEOUT_MS,
          `${action.kind} ${view} view capture`,
        );
        if (ctx.signal.aborted) break;
        if ((await evidence.write(ref.path, bytes)) === "written") refs.push(ref);
      } catch (e) {
        downgrades.push({
          severity: "warning",
          code: WEB_VIEW_CAPTURE_FAILED,
          message: `web ${action.kind} ${view} view could not be captured: ${captureError(e)}`,
          detail: { view } as JsonObject,
        });
      } finally {
        // Per view, not once after the loop: the next view must start from the
        // profile or its image shows the earlier view's change too, and the
        // output would depend on the order of `views`. Also covers abort.
        await restoreView(emulate, baseline, downgrades);
      }
    }
    if (skipped.length > 0) {
      downgrades.push({
        severity: "info",
        code: WEB_VIEW_BUDGET,
        message: `web ${action.kind} skipped the ${skipped.join(", ")} view: the view pass hit its ${VIEW_PASS_BUDGET_MS}ms budget`,
        detail: { skipped } as JsonObject,
      });
    }
  };

  /**
   * Runs on every path including abort, like {@link restoreOverlays}: the next
   * step must get the page in its own profile. Then reads the page again, since
   * a resize handler can change the app (close a menu) in a way no restore
   * undoes, and a screenshot of a changed page is a different screen.
   */
  const restoreView = async (
    emulate: NonNullable<StagehandDriver["page"]["emulateView"]>,
    baseline: SubActionPage,
    downgrades: Diagnostic[],
  ): Promise<void> => {
    try {
      await withDeadline(
        emulate.call(driver.page, null),
        VIEW_EMULATE_TIMEOUT_MS,
        `${action.kind} view restore`,
      );
    } catch (e) {
      if (ctx.signal.aborted) return;
      downgrades.push({
        severity: "warning",
        code: WEB_VIEW_RESTORE_DRIFT,
        message: `web ${action.kind}: the page could not be put back in its device profile after a view (${captureError(e)}); later steps may run in the wrong view`,
      });
      return;
    }
    if (ctx.signal.aborted) return;
    await pause(VIEW_REFLOW_MS);
    const after = await readPageFacts();
    if (after !== undefined && restoreDrifted(baseline, after.page)) {
      downgrades.push({
        severity: "warning",
        code: WEB_VIEW_RESTORE_DRIFT,
        message: `web ${action.kind}: the page differs after a view was restored (structure or viewport changed); a resize or color-scheme handler may have changed the app`,
      });
    }
  };

  /**
   * The verb's capture set: the session network log and a screenshot always;
   * DOM only on failure and only under the ADR-005 toggle; console on failure
   * or whenever the ring holds an uncaught page exception. A screenshot
   * carries whatever the product renders, so runs should use synthetic data.
   */
  const collectEvidence = async (
    failed: boolean,
  ): Promise<{
    refs: EvidenceRef[];
    downgrades: Diagnostic[];
    page?: SubActionPage;
    highlight?: SubActionHighlight[];
    offered?: NonNullable<ReturnType<typeof offeredFrom>>;
  }> => {
    const refs: EvidenceRef[] = [];
    const downgrades: Diagnostic[] = [];
    if (evidence === undefined) return { refs, downgrades };
    await flushNetworkLog(downgrades);
    if (ctx.signal.aborted) return { refs, downgrades };
    const phase = failed ? "failure" : "after";
    // Overlays are hidden before the settle so a development badge's entrance
    // animation never holds the screenshot, and the page facts are read under
    // the same stylesheet the pixels are taken with.
    const hidden = await hideOverlays();
    const outlined = highlightSelectors();
    // Outlined before the settle as well: scrolling the first match into view
    // can start lazy loads and entrance animations the settle then waits out.
    let highlight: { applied: boolean; record?: SubActionHighlight[] } = { applied: false };
    let outlineSurvived = false;
    let settled: SettleOutcome | undefined;
    let capturedPage: SubActionPage | undefined;
    let offered: ReturnType<typeof offeredFrom>;
    try {
      highlight = await applyHighlight(outlined);
      settled = await prepareScreenshot();
      const before = await readPageFacts();
      // Not on a failed action: its page may be an error screen, and a missing
      // `offered` already says "not read".
      if (!failed) offered = await readControls();
      await captureAndRef(
        refs,
        downgrades,
        "screenshot",
        `${phase}: ${label}`,
        () => driver.page.screenshot({ type: "png" }),
        {
          afterCapture: async () => {
            const after = before === undefined ? undefined : await readPageFacts();
            // A redirect during capture must not label old pixels with the
            // new document's facts.
            if (before !== undefined && before.answer === after?.answer) capturedPage = before.page;
          },
        },
      );
    } finally {
      if (highlight.applied) outlineSurvived = await removeHighlight(downgrades);
      // Under the overlay sheet still, so a view shows what the main shot did.
      if (
        !failed &&
        capturedPage !== undefined &&
        (resolved.views?.length ?? 0) > 0 &&
        action.kind !== "waitForURL" &&
        !ctx.signal.aborted &&
        refs.some((ref) => ref.kind === "screenshot")
      ) {
        await captureViews(refs, downgrades, capturedPage);
      }
      if (hidden) await restoreOverlays(downgrades);
    }
    if (settled !== undefined && settled.capped.length > 0) {
      downgrades.push({
        severity: "info",
        code: WEB_CAPTURE_UNSETTLED,
        // A long animation is never waited for, so "pending after 0ms" would
        // misread as a wait that gave up; name it as running instead.
        message:
          settled.capped.length === 1 && settled.capped[0] === "long-animations"
            ? `web ${action.kind} screenshot was taken while animations too long to wait for were still running`
            : `web ${action.kind} screenshot was taken before the page settled: ${settled.capped.join(", ")} still pending after ${settled.waitedMs}ms`,
        detail: { capped: settled.capped, waitedMs: settled.waitedMs },
      });
    }
    // Only beside a screenshot that landed. The outline counts also need the
    // sheet to have lasted through the screenshot (same document).
    const landed = refs.some((ref) => ref.kind === "screenshot");
    const page = landed ? capturedPage : undefined;
    const outline = landed && outlineSurvived ? highlight.record : undefined;
    const done = () => ({
      refs,
      downgrades,
      ...(page === undefined ? {} : { page }),
      ...(outline === undefined ? {} : { highlight: outline }),
      ...(offered === undefined ? {} : { offered }),
    });
    // Re-checked between channels: after an abort this continuation is
    // abandoned, and its next browser call would race session teardown.
    if (ctx.signal.aborted) return done();
    if (failed && resolved.domEvidence) {
      await captureAndRef(refs, downgrades, "dom", `failure DOM: ${label}`, () =>
        driver.page.content(),
      );
      if (ctx.signal.aborted) return done();
    }
    // A passing verb still writes its console log while the ring holds an
    // uncaught exception: the ring is rolling, so the exception would otherwise
    // be dropped and the run report green. Writing console on every verb would
    // re-serialize the whole session tail per step.
    const heldExceptions = driver.pageExceptionCount?.() ?? 0;
    if ((failed || heldExceptions > 0) && driver.consoleLines !== undefined) {
      await captureAndRef(
        refs,
        downgrades,
        "console",
        `${failed ? "failure" : "exception"} console: ${label}`,
        () => {
          const lines = driver.consoleLines?.() ?? [];
          return Promise.resolve(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
        },
        // A failing page that logged nothing is common (an element-not-found
        // act); an empty ring is not a capture failure.
        { emptyIsSilence: true },
      );
    }
    return done();
  };

  // What this dispatch spent on the model. Attached to failed outcomes too: a
  // call that threw after the model answered still burned those tokens.
  const spent: LlmUsage[] = [];

  /**
   * Runs one act/extract call between two reads of the session's cumulative
   * counters and records the difference, under the session's meter lock
   * ({@link WebSessionState.llmMeter}). Recorded only when the driver exposes
   * counters and a model is configured; otherwise no record is written, so the
   * call cannot be mistaken for a cache hit, and no lock is taken.
   */
  const meterLlm = async <T>(call: () => Promise<T>): Promise<T> => {
    const model = resolved.model;
    if (driver.metrics === undefined || model === undefined || model.length === 0) return call();
    const waitedFor = state.llmMeter.tail;
    let release: () => void = () => undefined;
    // The tail never rejects, so a call that threw cannot strand later metered
    // calls. Registered on `waitedFor` before the await below, so `release` is
    // assigned by the time this turn resumes.
    state.llmMeter.tail = waitedFor.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await waitedFor;

    if (ctx.signal.aborted) {
      // Abandoned while queued: the verb already settled aborted, so starting
      // now would spend a model call on a result nobody reads.
      release();
      throw new Error(
        `web ${action.kind} was abandoned before it reached the model: the invocation aborted while it waited for the session LLM meter`,
      );
    }

    // Decided before the call starts: an abandoned earlier call is still
    // spending into the same counters, so this delta would hold its spend too.
    const exclusive = state.llmMeter.abandoned === 0;
    // A throwing counter read counts as "not measured". Both reads run while
    // this turn holds the meter lock, so a throw escaping either would skip
    // `release()` and strand every later metered call of the session.
    const readMetrics = (): ReturnType<NonNullable<StagehandDriver["metrics"]>> => {
      try {
        return driver.metrics?.();
      } catch {
        return undefined;
      }
    };
    const before = readMetrics();
    let closed = false;
    const close = (bill: boolean): void => {
      if (closed) return;
      closed = true;
      const after = bill && exclusive ? readMetrics() : undefined;
      if (after !== undefined && before !== undefined) {
        spent.push(llmUsageDelta(before, after, model));
      }
      release();
    };

    // The call may never settle after an abort, so the abort closes the
    // window too, without billing, and counts the call as abandoned.
    const abandon = (): void => {
      if (closed) return;
      state.llmMeter.abandoned += 1;
      close(false);
    };
    ctx.signal.addEventListener("abort", abandon, { once: true });
    try {
      return await call();
    } finally {
      ctx.signal.removeEventListener("abort", abandon);
      // `closed` here means `abandon` ran and the abandoned call has now settled.
      if (closed) state.llmMeter.abandoned -= 1;
      else close(true);
    }
  };

  /**
   * A model request held to the step's budget. The deadline does not stop the
   * request: its reply can arrive during a later step and move the shared
   * token counters there. Until it settles it is counted as abandoned, which
   * is what tells the meter that a later delta is not that step's alone.
   */
  const withinBudget = <T>(budget: ReturnType<typeof stepBudget>, request: Promise<T>) => {
    let settled = false;
    const settle = (): void => {
      settled = true;
    };
    void request.then(settle, settle);
    return budget.within(request).catch((error: unknown) => {
      if (!settled) {
        state.llmMeter.abandoned += 1;
        const done = (): void => {
          state.llmMeter.abandoned -= 1;
        };
        void request.then(done, done);
      }
      throw error;
    });
  };

  const fail = (
    raw: RawOf<A>,
    message: string,
    isTimeout: boolean,
    decision?: WebCacheDecision,
    r?: ActResult,
    code?: WebWaitForURLTerminalCode,
  ): ExecutorOutcome<RawOf<A>> => ({
    status: isTimeout ? "timeout" : "failed",
    raw,
    diagnostics: [
      dispatchDiagnostic(key, action.kind, timeout),
      ...(decision !== undefined ? [cacheDiagnostic(decision)] : []),
      offense(
        code ?? (isTimeout ? "attest.web.timeout" : "attest.web.action-failed"),
        message,
        "web",
      ),
    ],
    evidence: [],
    // A failed act still carries whatever the model resolved before it failed.
    subAction: subDetail({
      failureMessage: message,
      ...(decision !== undefined ? { cacheStatus: decision.status } : {}),
      ...(r !== undefined ? { r } : {}),
    }),
  });

  /**
   * The aborted outcome. The browser may still be executing the abandoned
   * operation, so nothing here calls into it: no capture, no EvidenceRefs.
   * `downgrades` carries the network-log flush's write failures.
   */
  const aborted = (
    message: string,
    rawMessage: string,
    downgrades: Diagnostic[] = [],
  ): ExecutorOutcome<RawOf<A>> => ({
    status: "timeout",
    raw:
      action.kind === "waitForURL"
        ? ({
            ...urlRaw,
            satisfied: false,
            // An abort during a later screenshot must not count its duration
            // as time spent observing the URL.
            waitedMs:
              urlStarted === undefined
                ? 0
                : urlFinished
                  ? urlRaw.waitedMs
                  : Math.max(0, performance.now() - urlStarted),
          } as RawOf<A>)
        : emptyRawFor<A>(action.kind, rawMessage),
    diagnostics: [
      dispatchDiagnostic(key, action.kind, timeout),
      offense("attest.web.timeout", message, "web"),
      ...downgrades,
    ],
    evidence: [],
    subAction: {
      ...subDetail({
        failureMessage: message,
        ...(action.kind === "waitForURL" ? { cacheStatus: "bypass" as const } : {}),
      }),
      ...withControls(controlsRecord()),
    },
    // What the invocation had already spent before the abort. The in-flight
    // call itself is unmeasurable.
    llm: [...spent],
  });

  // An invocation already aborted settles as `timeout` without touching the
  // browser. The network log is still flushed: it may explain the abort.
  if (ctx.signal.aborted) {
    const downgrades: Diagnostic[] = [];
    return flushNetworkLog(downgrades).then(() =>
      aborted(
        `web ${action.kind} did not run: the invocation was already aborted`,
        `web ${action.kind} aborted before dispatch`,
        downgrades,
      ),
    );
  }

  // Every path returns an evidence-less outcome; `run` attaches the refs.
  const dispatch = async (): Promise<ExecutorOutcome<RawOf<A>>> => {
    let extractionDriverFailed = false;
    try {
      if (action.kind === "waitForURL") {
        if (!urlObservation || !operations || typeof driver.page.evaluate !== "function")
          throw new WebURLWaitError(
            "web.waitForURL requires a supervised browser with live main-frame evaluation",
          );
        const page = driver.page;
        urlStarted = performance.now();
        try {
          await observeURL(
            page,
            urlObservation.condition,
            urlObservation.deadline,
            ctx.signal,
            operations,
            urlRaw,
          );
        } finally {
          urlFinished = true;
        }
        return {
          status: "completed",
          raw: { ...urlRaw } as RawOf<A>,
          evidence: [],
          diagnostics: [
            dispatchDiagnostic(key, action.kind, timeout),
            cacheDiagnostic(decide("waitForURL", key, resolved.cacheRoot, true, state)),
          ],
          subAction: subDetail({ cacheStatus: "bypass" }),
        };
      }
      if (action.kind === "press") {
        const { key: pressedKey } = parsePress(action.payload);
        const press = driver.page.press;
        if (!operations || press === undefined)
          throw new WebInteractionError(
            "web.press requires a supervised browser that can send key events",
          );
        const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)]);
        signal.throwIfAborted();
        let settled = false;
        const operation = operations.track(
          press.call(driver.page, pressedKey, signal).finally(() => {
            settled = true;
          }),
        );
        await raceAbort(signal, operation, async () => {
          // A press still in flight could land on a later step's page.
          if (!settled) operations.invalidate();
          throw new WebInteractionError(
            ctx.signal.aborted
              ? "web interaction invocation aborted"
              : "web interaction action deadline timed out",
          );
        });
        return {
          status: "completed",
          raw: { pressed: true } as RawOf<A>,
          evidence: [],
          diagnostics: [dispatchDiagnostic(key, action.kind, timeout)],
          subAction: subDetail({ cacheStatus: "bypass" }),
        };
      }
      if (action.kind === "click" || action.kind === "fill") {
        const payload = parseInteraction(action.kind, action.payload);
        if (!operations || !driver.page.interact)
          throw new WebInteractionError(
            `web.${action.kind} requires a supervised browser with native interaction capability`,
          );
        const awaited = "awaitResponse" in payload ? payload.awaitResponse : undefined;
        if (awaited !== undefined && driver.page.watchResponses === undefined)
          throw new WebInteractionError(
            "web.click awaitResponse requires a browser session that observes network responses",
          );
        const deadline = AbortSignal.timeout(timeout);
        const signal = AbortSignal.any([ctx.signal, deadline]);
        signal.throwIfAborted();
        if (awaited !== undefined && driver.page.networkReady !== undefined) {
          // Never press into a session whose responses cannot arrive: the wait
          // would run out for a reason that is not the product's.
          try {
            await withDeadline(driver.page.networkReady, timeout, "network observation");
          } catch (e) {
            throw new WebInteractionError(
              `web.click awaitResponse cannot observe network responses in this session (${e instanceof Error ? e.message : String(e)}); nothing was pressed`,
            );
          }
        }
        // Opened before the press, so an earlier request answering during the
        // press is never taken for the click's own.
        const responses =
          awaited !== undefined
            ? driver.page.watchResponses?.({
                method: awaited.method,
                urlPath: awaited.urlPath,
                ...(awaited.requestFields !== undefined
                  ? { requestFields: awaited.requestFields }
                  : {}),
              })
            : undefined;
        try {
          let settled = false;
          const operation = operations.track(
            driver.page
              .interact(
                action.kind,
                payload.selector,
                "value" in payload && typeof payload.value === "string" ? payload.value : undefined,
                signal,
                "verifyValue" in payload && typeof payload.verifyValue === "boolean"
                  ? payload.verifyValue
                  : undefined,
              )
              .finally(() => {
                settled = true;
              }),
          );
          await raceAbort(signal, operation, async () => {
            if (!settled) operations.invalidate();
            throw new WebInteractionError(
              ctx.signal.aborted
                ? "web interaction invocation aborted"
                : "web interaction action deadline timed out",
            );
          });
          signal.throwIfAborted();
          if (awaited !== undefined && responses !== undefined) {
            // The response wait has its own budget; the invocation signal still ends it.
            const answer = await responses.wait(awaited.timeoutMs, ctx.signal);
            if (!answer.matched && answer.started)
              throw new WebInteractionError(
                `the ${awaited.method.toUpperCase()} ${awaited.urlPath} request the press caused got no response within ${awaited.timeoutMs} ms`,
              );
            if (!answer.matched) {
              const seen = answer.seen
                .map((r) => `${r.method} ${r.url} (${r.status ?? "no response yet"})`)
                .join(", ");
              throw new WebInteractionError(
                `no ${awaited.method.toUpperCase()} ${awaited.urlPath} response within ${awaited.timeoutMs} ms after the press; requests seen: ${seen || "none"}`,
              );
            }
            return {
              status: "completed",
              raw: {
                clicked: true,
                response: {
                  status: answer.status,
                  method: awaited.method.toUpperCase(),
                  urlPath: awaited.urlPath,
                  failed: answer.failed,
                  ...(answer.requestFields !== undefined
                    ? { requestFields: answer.requestFields }
                    : {}),
                },
              } as RawOf<A>,
              evidence: [],
              diagnostics: [dispatchDiagnostic(key, action.kind, timeout)],
              subAction: subDetail({ cacheStatus: "bypass" }),
            };
          }
          return {
            status: "completed",
            raw: (action.kind === "click" ? { clicked: true } : { filled: true }) as RawOf<A>,
            evidence: [],
            diagnostics: [dispatchDiagnostic(key, action.kind, timeout)],
            subAction: subDetail({ cacheStatus: "bypass" }),
          };
        } finally {
          responses?.close();
        }
      }
      if (action.kind === "setInputFiles" || action.kind === "inspect") {
        // A timed-out lookup must never select a file after its outcome settled.
        const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)]);
        const wantsLog = action.kind === "inspect" && action.payload.readBrowserLog === true;
        if (wantsLog && driver.page.readBrowserLog === undefined)
          throw new Error("web.inspect readBrowserLog requires a browser session with a CDP log");
        const actionStarted = Date.now();
        const read = await withDeadline<WebInspectRaw | WebSetInputFilesRaw>(
          action.kind === "inspect"
            ? inspectPage(driver.page, action.payload, signal)
            : selectSessionFile(driver.page, filesystem, action.payload, signal),
          timeout,
          `web.${action.kind}`,
        );
        let raw = read;
        if (action.kind === "inspect" && action.payload.readDialogs === true) {
          // Read after the inspection, so a dialog opened before it is in the list.
          const dialogs = driver.page.readDialogs?.();
          if (dialogs === undefined)
            throw new Error(
              "web.inspect readDialogs needs an earlier web.goto with recordDialogs in this session",
            );
          raw = { ...raw, dialogs };
        }
        // Read after the inspection, so what that read saw on the page is covered.
        if (wantsLog) {
          raw = {
            ...raw,
            browserLog: await withDeadline(
              (driver.page.readBrowserLog as () => Promise<WebBrowserLog>)(),
              // One budget for the whole action, not a second one for the log.
              Math.max(1, timeout - (Date.now() - actionStarted)),
              "web.inspect browser log",
            ),
          };
        }
        return {
          status: "completed",
          raw: raw as RawOf<A>,
          evidence: [],
          diagnostics: [dispatchDiagnostic(key, action.kind, timeout)],
          subAction: subDetail({ cacheStatus: "bypass" }),
        };
      }

      if (action.kind === "goto") {
        if ((action.payload as WebGotoPayload).recordDialogs === true) {
          if (driver.page.recordDialogs === undefined)
            throw new Error(
              "web.goto recordDialogs requires a browser session that observes dialogs; nothing was opened",
            );
          // Confirmed before navigating: a dialog raised by the page's first
          // script must already be recorded and closed.
          await withDeadline(driver.page.recordDialogs(), timeout, "dialog recording");
        }
        const asked = (action.payload as WebGotoPayload).documentHeaders;
        if (asked !== undefined && !isDocumentHeaderList(asked))
          throw new Error(DOCUMENT_HEADERS_REFUSAL);
        if (asked !== undefined && driver.page.watchDocument === undefined)
          throw new Error(
            "web.goto documentHeaders requires a browser session that observes network responses; nothing was opened",
          );
        // Never navigate into a session whose responses cannot arrive: the record
        // would then be empty for a reason that is not the page's.
        if (asked !== undefined && driver.page.networkReady !== undefined) {
          try {
            await withDeadline(driver.page.networkReady, timeout, "network observation");
          } catch (e) {
            throw new Error(
              `web.goto documentHeaders cannot observe network responses in this session (${e instanceof Error ? e.message : String(e)}); nothing was opened`,
            );
          }
        }
        const documents = asked !== undefined ? driver.page.watchDocument?.(asked) : undefined;
        let settledDocument: WebSettledDocument | null = null;
        let quiesce: GotoQuiesce | undefined;
        try {
          quiesce = await stableGoto(
            driver.page,
            key,
            timeout,
            // Only with both halves: without the session's own network clock
            // the settle could not tell a loading page from a loaded one.
            driver.page.evaluate === undefined || driver.networkQuietMs === undefined
              ? undefined
              : // Always before the URL below is read: an app that redirects a
                // beat after load (an auth guard) must be reported where it
                // landed, whether or not a screenshot follows.
                async () => {
                  navigated = await settleBeforeCapture(
                    driver,
                    resolved.capture.busySelectors,
                    ctx.signal,
                    began,
                    NAVIGATION_SETTLE,
                  );
                },
          );
          // Read when the goto settles: a later client-side navigation or reload
          // is not this navigation's document.
          settledDocument = documents?.read() ?? null;
        } finally {
          documents?.close();
        }
        return {
          status: "completed",
          raw: {
            url: sanitizeSettledUrl(driver.page.url()),
            settled: true,
            ...(asked !== undefined
              ? {
                  document:
                    settledDocument === null
                      ? null
                      : { ...settledDocument, url: sanitizeSettledUrl(settledDocument.url) },
                }
              : {}),
          } as RawOf<A>,
          diagnostics: [
            dispatchDiagnostic(key, "goto", timeout),
            cacheDiagnostic(decide("goto", key, resolved.cacheRoot, true, state)),
            ...(quiesce?.capped === true || (navigated?.capped.length ?? 0) > 0
              ? [
                  {
                    severity: "info" as const,
                    code: WEB_GOTO_UNSETTLED,
                    message: `web goto stopped waiting for the page to go quiet after ${quiesce?.waitedMs ?? 0}ms (cap ${quiesce?.capMs ?? 0}ms${navigated !== undefined && navigated.capped.length > 0 ? `; still pending: ${navigated.capped.join(", ")}` : ""}); the next step starts on a page that may still be loading`,
                    detail: {
                      waitedMs: quiesce?.waitedMs ?? 0,
                      capMs: quiesce?.capMs ?? 0,
                      capped: [...(navigated?.capped ?? [])],
                    },
                  },
                ]
              : []),
          ],
          evidence: [],
          subAction: subDetail({ cacheStatus: "bypass" }),
        };
      }

      if (action.kind === "waitFor") {
        const wp = normalizeWaitForPayload(action.payload as WebWaitForPayload);
        // Unreachable through the constructor, but a hand-built payload must
        // fail, not wait on nothing.
        if (
          wp.selector === null &&
          wp.textContains === null &&
          wp.hydrated === null &&
          wp.gone === null
        ) {
          const decision = decide("waitFor", key, resolved.cacheRoot, false, state);
          return fail(
            failedRawFor<A>(action.kind, key, decision.status, "waitFor needs a condition"),
            "web waitFor was dispatched with no condition (selector, textContains, hydrated, or gone) — nothing to wait for",
            false,
            decision,
          );
        }
        const startedWait = Date.now();
        const satisfied = await waitUntilSatisfied(driver, wp, timeout, ctx.signal);
        const waitedMs = Math.max(0, Date.now() - startedWait);
        const decision = decide("waitFor", key, resolved.cacheRoot, satisfied, state);
        const raw: WebWaitForRaw = {
          satisfied,
          waitedMs,
          selector: wp.selector,
          textContains: wp.textContains,
          hydrated: wp.hydrated,
          gone: wp.gone,
        };
        if (!satisfied) {
          return fail(
            raw as RawOf<A>,
            `web waitFor did not observe ${[
              wp.selector !== null ? `selector ${wp.selector}` : undefined,
              wp.textContains !== null ? `text ${JSON.stringify(wp.textContains)}` : undefined,
              wp.hydrated !== null ? `hydrated ${wp.hydrated} (React handlers bound)` : undefined,
              wp.gone !== null ? `gone ${wp.gone} (a match was still visible)` : undefined,
            ]
              .filter((part) => part !== undefined)
              .join(" and ")} within ${timeout}ms${
              wp.hydrated !== null
                ? " — an element without React props is still a native control (a click would fall through to a default form submission); either the client chunk never loaded (check the console channel) or the selector matches no React-owned element"
                : ""
            }`,
            true,
            decision,
          );
        }
        return {
          status: "completed",
          raw: raw as RawOf<A>,
          diagnostics: [dispatchDiagnostic(key, "waitFor", timeout), cacheDiagnostic(decision)],
          evidence: [],
          subAction: subDetail({ cacheStatus: decision.status }),
        };
      }

      if (action.kind === "act") {
        const ap = action.payload as WebActPayload;
        let fast: FastActOutcome | undefined;
        const r = await meterLlm(async (): Promise<ActResult> => {
          const budget = stepBudget(timeout, "web act");
          const viaStagehand = (left = timeout) =>
            driver.act(ap.instruction, {
              ...(ap.variables !== null ? { variables: ap.variables } : {}),
              timeout: left,
            });
          const { evaluate, interact } = driver.page;
          const choose = driver.choose;
          if (
            resolved.fastActPlans === undefined ||
            evaluate === undefined ||
            interact === undefined ||
            choose === undefined ||
            // Without the operation guard a timed-out click could not retire
            // the browser, and a later step would run beside it.
            operations === undefined
          ) {
            return viaStagehand();
          }
          const browserCall = <T>(start: (signal: AbortSignal) => Promise<T>) =>
            supervisedCall(budget, ctx.signal, operations, start);
          for (const plan of resolved.fastActPlans) {
            if (!state.actPlans.has(plan.key)) state.actPlans.set(plan.key, plan);
          }
          let pathname = "";
          try {
            pathname = new URL(driver.page.url()).pathname;
          } catch {
            // about:blank and friends: the instruction alone keys the plan.
          }
          fast = await runFastAct(
            {
              snapshot: () =>
                browserCall(() => evaluate.call(driver.page, ACT_SNAPSHOT_EXPRESSION)),
              choose: (messages) => withinBudget(budget, choose.call(driver, messages)),
              claim: async (expected, unique) => {
                const nonce = randomUUID();
                const selector = `[${ACT_CLAIM_ATTRIBUTE}="${nonce}"]`;
                const held = await browserCall(() =>
                  evaluate.call(driver.page, actClaimExpression(expected, unique, nonce)),
                );
                if (held !== true) return null;
                return {
                  selector,
                  // Best effort: the click may have navigated the element away.
                  // On its own short clock, not the step's: a renderer that
                  // stalls after the click would otherwise hold a finished
                  // step until the whole invocation is killed.
                  // Tracked but never a reason to retire the browser: late,
                  // it can only remove this step's own mark.
                  release: async () => {
                    if (ctx.signal.aborted || operations.invalid) return;
                    await withDeadline(
                      operations.track(
                        evaluate.call(
                          driver.page,
                          `document.querySelector(${JSON.stringify(selector)})?.removeAttribute(${JSON.stringify(ACT_CLAIM_ATTRIBUTE)})`,
                        ),
                      ),
                      ACT_RELEASE_TIMEOUT_MS,
                      "web act cleanup",
                    ).catch(() => undefined);
                  },
                };
              },
              interact: (kind, selector, value) =>
                browserCall((signal) =>
                  interact.call(driver.page, kind, selector, value, signal).catch(() => {
                    // A driver's error may quote the typed value or page text.
                    throw new WebInteractionError("web browser interaction failed");
                  }),
                ),
            },
            {
              instruction: ap.instruction,
              pathname,
              ...(ap.variables !== null ? { variables: ap.variables } : {}),
              plans: state.actPlans,
            },
          );
          if (fast.kind === "handoff") {
            // Decided on a late answer, after the invocation gave up: a
            // Stagehand call started now would act on a page in teardown.
            if (ctx.signal.aborted) throw new Error("web invocation aborted");
            return viaStagehand(budget.left());
          }
          if (fast.kind === "refused") {
            return {
              success: false,
              message: `Failed to perform act: ${fast.message}`,
              actionDescription: ap.instruction,
              actions: [],
            };
          }
          if (fast.plan !== undefined) state.actPlans.set(fast.plan.key, fast.plan);
          return {
            success: true,
            // The selector only: a typed value never enters a message.
            message:
              fast.via === "already"
                ? `Nothing to do, the control already holds the requested state: ${fast.selector}`
                : `Action performed on selector: ${fast.selector}`,
            actionDescription: ap.instruction,
            // What was done and to which control, as Stagehand's record has
            // it. No arguments: they would be the typed value.
            actions:
              fast.via === "already"
                ? []
                : [
                    {
                      method: fast.action,
                      arguments: [],
                      selector: fast.selector,
                      description: `chosen by the compact resolver (${fast.via})`,
                    },
                  ],
          };
        });
        // A replayed step reached no model, so it reports as the cache hit it is
        // even on its first use this session.
        if (fast?.kind === "done" && (fast.via === "replay" || fast.via === "relocated")) {
          state.seen.add(cacheSlug("act", ap.instruction));
        }
        // raw.cacheStatus comes from the session-local decision, not Stagehand's
        // r.cacheStatus, so it cannot contradict the cache diagnostic.
        const decision = decide("act", ap.instruction, resolved.cacheRoot, r.success, state);
        const raw: WebActRaw = {
          success: r.success,
          action: ap.instruction,
          cacheStatus: decision.status,
          message: r.message,
        };
        // Stagehand can report success:false without throwing (a fill that
        // did not populate the field); that is a `failed` outcome.
        if (!r.success) {
          const outcome = fail(
            raw as RawOf<A>,
            r.message,
            isTimeoutMessage(r.message),
            decision,
            r,
          );
          // Stagehand's act self-heal converts provider throws (401,
          // EAI_AGAIN) into success:false results, so the hint must be issued
          // here too. Shape-gated, unlike the catch below: on this path "model
          // couldn't act" is the common meaning.
          if (!state.llmHint.issued && isProviderShapedFailure(r.message)) {
            state.llmHint.issued = true;
            outcome.diagnostics = [
              ...(outcome.diagnostics ?? []),
              llmFirstFailureHint("act", r.message),
            ];
          }
          return outcome;
        }
        return {
          status: "completed",
          raw: raw as RawOf<A>,
          diagnostics: [
            dispatchDiagnostic(ap.instruction, "act", timeout),
            cacheDiagnostic(decision),
            ...(fast !== undefined ? [actPlanDiagnostic(fast)] : []),
          ],
          evidence: [],
          subAction: subDetail({ cacheStatus: decision.status, r }),
        };
      }

      const ep = action.payload as WebExtractPayload;
      const schema = ep.schema === undefined ? undefined : extractResultSchema(ep.schema);
      // Set by the one-request path; thrown after metering so the request
      // that produced an unusable answer is still billed.
      let fastExtractFailure: string | undefined;
      const extracted = await meterLlm(async () => {
        try {
          const budget = stepBudget(timeout, "web extract");
          const viaStagehand = (left = timeout) =>
            driver.extract(ep.query, {
              timeout: left,
              ...(schema === undefined ? {} : { schema }),
            });
          const { evaluate } = driver.page;
          const choose = driver.choose;
          // Same opt-in as the compact `act` resolver. Without a schema the
          // result shape is Stagehand's own, so Stagehand keeps that case.
          if (
            resolved.fastActPlans === undefined ||
            schema === undefined ||
            evaluate === undefined ||
            choose === undefined ||
            operations === undefined
          ) {
            return await viaStagehand();
          }
          const fast = await runFastExtract(
            {
              pageText: () =>
                supervisedCall(budget, ctx.signal, operations, () =>
                  evaluate.call(driver.page, EXTRACT_TEXT_EXPRESSION),
                ),
              ask: (messages, replySchema) =>
                withinBudget(budget, choose.call(driver, messages, replySchema)),
            },
            { query: ep.query, schema },
          );
          // A model request that outran the step comes back as a handoff
          // like any other failed request. It is a timeout: starting
          // Stagehand then would spend a model call nobody waits for.
          if (fast.kind === "handoff") {
            if (ctx.signal.aborted) throw new Error("web invocation aborted");
            if (budget.expired()) throw budget.timedOut();
            return await viaStagehand(budget.left());
          }
          if (fast.kind === "done") return fast.data;
          if (fast.kind === "failed") fastExtractFailure = fast.message;
          // A schema that allows null gets null for a missing value; any
          // other schema must fail rather than be handed a stand-in.
          else if (!schema.safeParse(null).success) {
            fastExtractFailure = "the page does not contain the requested value";
          }
          return null;
        } catch (error) {
          extractionDriverFailed = true;
          throw error;
        }
      });
      if (fastExtractFailure !== undefined) throw new Error(`web.extract: ${fastExtractFailure}`);
      // Stagehand 3.3 returns the model output without a final schema parse.
      // Validate after metering so a malformed response still reports its cost.
      if (schema !== undefined) {
        const parsed = schema.safeParse(toJsonOnly("web.extract result", extracted));
        if (!parsed.success)
          throw new Error("web.extract result does not match the requested schema");
      }
      const data = extracted as JsonValue;
      const extractDecision = decide(
        "extract",
        cacheKeyOf(action),
        resolved.cacheRoot,
        true,
        state,
      );
      return {
        status: "completed",
        raw: { query: ep.query, data } as RawOf<A>,
        diagnostics: [
          dispatchDiagnostic(ep.query, "extract", timeout),
          cacheDiagnostic(extractDecision),
        ],
        evidence: [],
        subAction: subDetail({ cacheStatus: extractDecision.status }),
      };
    } catch (e) {
      const msg =
        action.kind === "waitForURL"
          ? e instanceof WebURLWaitError
            ? e.message
            : "web.waitForURL live URL observation failed"
          : (action.kind === "click" || action.kind === "press" || action.kind === "fill") &&
              !(e instanceof WebInteractionError)
            ? "web browser interaction failed"
            : e instanceof Error
              ? e.message
              : String(e);
      // A rejection that races in after the signal aborted counts as the abort.
      const isTimeout =
        ctx.signal.aborted ||
        (action.kind === "waitForURL"
          ? e instanceof WebURLWaitError && e.timedOut
          : isTimeoutMessage(msg));
      const decision = decide(action.kind, cacheKeyOf(action), resolved.cacheRoot, false, state);
      const outcome = fail(
        action.kind === "waitForURL"
          ? ({ ...urlRaw } as RawOf<A>)
          : failedRawFor<A>(action.kind, key, decision.status, msg),
        msg,
        isTimeout,
        decision,
        undefined,
        e instanceof WebURLWaitError && e.unmatched ? "attest.web.url-unmatched" : undefined,
      );
      // Only an LLM-driven failure spends the hint: not an aborted invocation,
      // not an unconfigured-model refusal (which already names the remedy),
      // and not local schema validation of an extract result.
      if (
        (action.kind === "act" || extractionDriverFailed) &&
        !ctx.signal.aborted &&
        !state.llmHint.issued &&
        !msg.includes("requires a configured `model`")
      ) {
        state.llmHint.issued = true;
        outcome.diagnostics = [
          ...(outcome.diagnostics ?? []),
          llmFirstFailureHint(action.kind, msg),
        ];
      }
      return outcome;
    }
  };

  const run = async (): Promise<ExecutorOutcome<RawOf<A>>> => {
    const outcome = await dispatch();
    // After an abort the race below has already settled and this continuation
    // is abandoned: it must not call into the browser or write evidence. The
    // abort handler below flushes the network log.
    if (ctx.signal.aborted) return outcome;
    if (operations?.invalid) {
      const downgrades: Diagnostic[] = [];
      await flushNetworkLog(downgrades);
      const held = controlsRecord();
      return {
        ...outcome,
        ...(held === undefined
          ? {}
          : { subAction: { ...outcome.subAction, ...withControls(held) } }),
        diagnostics: [
          ...(outcome.diagnostics ?? []),
          ...downgrades,
          {
            severity: "warning",
            code: "attest.web.capture-unavailable",
            message:
              "Browser capture unavailable: resource invalidated after an abandoned operation",
          },
        ],
        llm: [...spent],
      };
    }
    const { refs, downgrades, page, highlight, offered } = await collectEvidence(
      outcome.status !== "completed",
    );
    const controls = controlsRecord(offered);
    return {
      ...outcome,
      ...(page === undefined && highlight === undefined && controls === undefined
        ? {}
        : {
            subAction: {
              ...outcome.subAction,
              ...(page === undefined ? {} : { page }),
              ...(highlight === undefined ? {} : { highlight }),
              ...withControls(controls),
            },
          }),
      evidence: refs,
      diagnostics: [...(outcome.diagnostics ?? []), ...downgrades],
      // Attached here, not per branch, so no settlement can forget to bill.
      llm: [...spent],
    };
  };

  return raceAbort(ctx.signal, run(), async () => {
    // Flushed before the verb settles aborted, so the bytes are on disk when
    // the runner pulls evidence. Nothing here may touch the browser.
    const downgrades: Diagnostic[] = [];
    await flushNetworkLog(downgrades);
    return aborted(
      `web ${action.kind} was aborted while in flight: the invocation signal fired before the browser operation settled; the orphaned operation is reclaimed by session teardown`,
      `web ${action.kind} aborted mid-flight`,
      downgrades,
    );
  });
}

const RENDER_ONLY_BROWSER_MESSAGE =
  "this session's browser is render-only; register a web step to get a real browser";

/**
 * The web session factory. It leases the session's shared browser, the only
 * sanctioned path to a page (ADR-002), and throws MissingSessionResourceError
 * when the session has none. The resource's `dryRun` flag selects the
 * deterministic stub path or the real Stagehand path.
 */
export const createWebExecutor: InteractionExecutorFactory<WebConfig, WebAction> = (
  config,
  resources,
) => {
  const resolved = resolveWebConfig(config);
  const browser = resources.require("browser") as BrowserSessionResource;

  let seq = 0;
  const state: WebSessionState = {
    nextSeq: () => ++seq,
    actionClock: { previous: undefined },
    seen: new Set<string>(),
    actPlans: new Map<string, ActPlan>(),
    viewsDone: new Set<string>(),
    llmHint: { issued: false },
    networkFlush: { tail: Promise.resolve() },
    llmMeter: { tail: Promise.resolve(), abandoned: 0 },
  };

  const instance: InteractionExecutor<WebAction> = {
    id: "web",
    async execute<A extends WebAction>(
      givenAction: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      // Before any parsing: no web action is valid against a browser launched
      // only to draw, and driving it would navigate without the checks a
      // real-browser session passes (ADR-004, 2026-12-03 amendment).
      if (browser.renderOnly === true) {
        return {
          status: "failed",
          raw: emptyRawFor<A>(givenAction.kind, RENDER_ONLY_BROWSER_MESSAGE),
          evidence: [],
          diagnostics: [
            offense("attest.web.render-only-browser", RENDER_ONLY_BROWSER_MESSAGE, "web"),
          ],
          subAction: {
            label: `web.${givenAction.kind}`,
            cacheStatus: "bypass",
            failureMessage: RENDER_ONLY_BROWSER_MESSAGE,
          },
        };
      }
      let action = givenAction;
      const interaction =
        action.kind === "click" || action.kind === "press" || action.kind === "fill";
      const urlWait = action.kind === "waitForURL";
      let urlCondition: ReturnType<typeof parseWaitForURL> | undefined;
      const refused = (message: string, timeout = false): ExecutorOutcome<RawOf<A>> => ({
        status: timeout ? "timeout" : "failed",
        raw: emptyRawFor<A>(action.kind, message),
        evidence: [],
        diagnostics: [
          {
            severity: "error",
            code: timeout ? "attest.web.timeout" : "attest.web.dispatch-failed",
            message,
          },
        ],
        subAction: {
          label: urlWait ? (urlCondition?.payload.label ?? "Wait for URL") : `web.${action.kind}`,
          cacheStatus: "bypass",
          failureMessage: message,
        },
      });
      if (interaction) {
        try {
          if (action.kind === "press") parsePress(action.payload);
          else parseInteraction(action.kind as "click" | "fill", action.payload);
        } catch {
          return refused(
            action.kind === "press"
              ? PRESS_REFUSAL
              : `web.${action.kind} requires a CSS selector and valid payload/options`,
            ctx.signal.aborted,
          );
        }
      }
      if (urlWait) {
        try {
          urlCondition = parseWaitForURL(action.payload);
          action = { ...action, payload: urlCondition.payload } as A;
        } catch {
          return refused(
            "web.waitForURL requires exactly one absolute URL or valid pattern (flags i, m, s, u), and valid options",
            ctx.signal.aborted,
          );
        }
      }
      if (browser.dryRun) return dryRunExecute(action, resolved, ctx, state);
      // Enforce the optional-model boundary in the shared real-browser executor
      // (not just Shuru's driver), so custom browser backends cannot make
      // unmetered model calls when `model` is omitted.
      if (
        (action.kind === "act" || action.kind === "extract") &&
        (resolved.model === undefined || resolved.model.length === 0)
      ) {
        return refused(
          [
            `web.${action.kind} requires a configured \`model\` on the \`web\` executor, but none was declared.`,
            "Attest ships no default model on purpose (ADR-001): naming the provider is the project's call.",
            'remedy: declare a provider-prefixed model — `app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" })` —',
            "with its API host in `session.allowHosts` and key name in `session.secretNames`,",
            "or use deterministic web actions (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `inspect`).",
          ].join(" "),
          ctx.signal.aborted,
        );
      }
      const now = urlWait ? () => performance.now() : () => Date.now();
      const started = now();
      const timeout = action.payload.timeoutMs ?? resolved.defaultTimeoutMs;
      if (urlWait && !urlWaitTimeoutSchema.safeParse(timeout).success)
        return refused(
          "web.waitForURL effective timeout must be a positive integer within Node's timer range",
          ctx.signal.aborted,
        );
      const queuedDeadline = new AbortController();
      const queueTimer = urlWait ? setTimeout(() => queuedDeadline.abort(), timeout) : undefined;
      const signal = interaction
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)])
        : urlWait
          ? AbortSignal.any([ctx.signal, queuedDeadline.signal])
          : ctx.signal;
      const run = () => {
        clearTimeout(queueTimer);
        const remaining = timeout - (now() - started);
        if ((interaction || urlWait) && remaining <= 0 && !ctx.signal.aborted)
          return Promise.resolve(
            refused(
              `web ${urlWait ? "waitForURL" : "interaction"} action deadline timed out while queued`,
              true,
            ),
          );
        return realExecute(
          browser.page as unknown as StagehandDriver,
          interaction || urlWait
            ? { ...action, payload: { ...action.payload, timeoutMs: remaining } }
            : action,
          resolved,
          ctx,
          state,
          browser.evidence,
          browser.filesystem,
          browser.operations,
          urlCondition ? { condition: urlCondition, deadline: started + timeout } : undefined,
        );
      };
      if (ctx.signal.aborted) return run();
      try {
        return await (browser.operations ? browser.operations.run(signal, run) : run());
      } catch {
        if (ctx.signal.aborted) return run();
        return refused(
          ctx.signal.aborted
            ? "web invocation aborted before dispatch"
            : signal.aborted
              ? `web ${urlWait ? "waitForURL" : "interaction"} action deadline timed out while queued`
              : "web browser resource is invalid after an abandoned operation",
          signal.aborted,
        );
      } finally {
        clearTimeout(queueTimer);
      }
    },
  };
  return {
    id: "web",
    async execute<A extends WebAction>(action: A, ctx: ExecutorContext) {
      // A goto runs on a copy of its payload taken now, so the target
      // navigated is the target scrubbed even if the caller mutates the original.
      const gotoTarget =
        action.kind === "goto" ? (action.payload as WebGotoPayload).path : undefined;
      const outcome = await instance.execute(
        gotoTarget === undefined ? action : ({ ...action, payload: { ...action.payload } } as A),
        ctx,
      );
      if (gotoTarget !== undefined) return withoutGotoTarget(outcome, gotoTarget);
      if (action.kind !== "waitForURL" || !ctx.signal.aborted) return outcome;
      // Several inner paths can win a race after abort, so normalize here: an
      // aborted wait must never report a finished observation.
      const message = "web.waitForURL invocation aborted before settlement";
      return {
        ...outcome,
        status: "timeout" as const,
        raw: { ...outcome.raw, satisfied: false } as RawOf<A>,
        evidence: [],
        diagnostics: [
          ...(outcome.diagnostics ?? []).filter((diagnostic) => diagnostic.severity !== "error"),
          offense("attest.web.aborted" satisfies WebWaitForURLTerminalCode, message, "web"),
        ],
        subAction: { ...outcome.subAction, failureMessage: message },
      };
    },
  };
};

export const webExecutor = defineExecutor({
  id: "web",
  // Derived from the schema so the manifest default cannot drift from what
  // resolveWebConfig applies.
  defaults: webConfigSchema.parse({}),
  configSchema: webConfigSchema,
  evidence: { after: ["screenshot"], onFailure: ["screenshot", "dom", "console"] },
  // The session daemon resolves this export name from its fixed table
  // (runtime-executors.ts).
  runtime: { module: "@sageox/attest", exportName: "createWebExecutor" },
  actions: {
    waitForURL: (
      expected: string | WebURLPattern,
      opts?: WebActionOptions,
    ): WebWaitForURLAction => {
      if (!urlWaitOptionsSchema.safeParse(opts === undefined ? {} : opts).success)
        throw new Error("web.waitForURL requires valid timeoutMs and label options");
      return {
        executor: "web",
        kind: "waitForURL",
        payload: parseWaitForURL({
          url: typeof expected === "string" ? expected : null,
          pattern: typeof expected === "string" ? null : expected,
          timeoutMs: opts?.timeoutMs ?? null,
          label: opts?.label ?? null,
        }).payload,
      };
    },
    click: (selector: string, opts?: WebClickOptions): WebClickAction => {
      const payload = {
        selector,
        timeoutMs: opts?.timeoutMs ?? null,
        label: opts?.label ?? null,
        ...(opts?.awaitResponse !== undefined ? { awaitResponse: opts.awaitResponse } : {}),
      };
      parseInteraction("click", payload);
      return { executor: "web", kind: "click", payload };
    },
    press: (key: string, opts?: WebActionOptions): WebPressAction => {
      const payload = { key, timeoutMs: opts?.timeoutMs ?? null, label: opts?.label ?? null };
      parsePress(payload);
      return { executor: "web", kind: "press", payload };
    },
    fill: (selector: string, value: string, opts?: WebFillOptions): WebFillAction => {
      const payload = {
        selector,
        value,
        ...(opts?.verifyValue !== undefined ? { verifyValue: opts.verifyValue } : {}),
        timeoutMs: opts?.timeoutMs ?? null,
        label: opts?.label ?? null,
      };
      parseInteraction("fill", payload);
      return { executor: "web", kind: "fill", payload };
    },
    setInputFiles: (
      selector: string,
      file: SessionFilePath,
      opts?: WebActionOptions,
    ): WebSetInputFilesAction => ({
      executor: "web",
      kind: "setInputFiles",
      payload: fileSelectionPayloadSchema.parse({
        selector,
        file,
        timeoutMs: opts?.timeoutMs ?? null,
        label: opts?.label ?? null,
      }),
    }),
    inspect: (selector: string, opts: WebInspectOptions): WebInspectAction => {
      extractResultSchema(opts.schema);
      const payload = {
        selector,
        project: opts.project,
        schema: toJsonOnly("web.inspect schema", opts.schema) as JsonObject,
        timeoutMs: opts.timeoutMs ?? null,
        label: opts.label ?? null,
        ...(opts.readDialogs === true ? { readDialogs: true as const } : {}),
        ...(opts.readBrowserLog === true ? { readBrowserLog: true as const } : {}),
        ...(opts.highlight === undefined
          ? {}
          : {
              highlight: typeof opts.highlight === "string" ? opts.highlight : [...opts.highlight],
            }),
      };
      inspectionPayloadSchema.parse(payload);
      return { executor: "web", kind: "inspect", payload };
    },
    goto: (path: string, opts?: WebGotoOptions): WebGotoAction => {
      if (opts?.documentHeaders !== undefined && !isDocumentHeaderList(opts.documentHeaders))
        throw new Error(DOCUMENT_HEADERS_REFUSAL);
      return {
        executor: "web",
        kind: "goto",
        payload: {
          path,
          timeoutMs: opts?.timeoutMs ?? null,
          label: opts?.label ?? null,
          ...(opts?.recordDialogs === true ? { recordDialogs: true as const } : {}),
          ...(opts?.documentHeaders !== undefined
            ? { documentHeaders: [...opts.documentHeaders] }
            : {}),
        },
      };
    },
    act: (input: string | WebActInput): WebActAction => ({
      executor: "web",
      kind: "act",
      payload: normalizeAct(input),
    }),
    extract: (query: string, opts?: WebExtractOptions): WebExtractAction => {
      if (opts?.schema !== undefined) extractResultSchema(opts.schema);
      return {
        executor: "web",
        kind: "extract",
        payload: {
          query,
          timeoutMs: opts?.timeoutMs ?? null,
          label: opts?.label ?? null,
          ...(opts?.schema === undefined
            ? {}
            : {
                schema: toJsonOnly("web.extract schema", opts.schema) as JsonObject,
              }),
        },
      };
    },
    waitFor: (condition: WebWaitForInput): WebWaitForAction => {
      if (
        condition.selector === undefined &&
        condition.textContains === undefined &&
        condition.hydrated === undefined &&
        condition.gone === undefined
      ) {
        throw AttestError.of(
          offense(
            "attest.web.invalid-wait",
            "web.waitFor needs at least one of selector, textContains, hydrated, or gone — a wait with no condition can only sleep, which is exactly what it exists to replace",
            "web",
          ),
        );
      }
      return {
        executor: "web",
        kind: "waitFor",
        payload: {
          selector: condition.selector ?? null,
          textContains: condition.textContains ?? null,
          hydrated: condition.hydrated ?? null,
          gone: condition.gone ?? null,
          timeoutMs: condition.timeoutMs ?? null,
          label: condition.label ?? null,
        },
      };
    },
  },
});

/** Separate from the executor type: routing is by executor id, so a driver on
 *  any surface may dispatch a web action. */
export const webSurface: SurfaceDefinition<"web"> = defineSurface({ id: "web" });
