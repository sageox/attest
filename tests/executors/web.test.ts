import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActResult } from "@browserbasehq/stagehand";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { AttestError } from "../../src/app/errors.js";
import { createNetworkRecorder } from "../../src/backends/shuru/guest/network-capture.js";
import {
  type ResponseWatch,
  createResponseWatch,
} from "../../src/backends/shuru/guest/response-watch.js";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { diagnosticSchema, evidenceRefSchema } from "../../src/contracts/diagnostic.js";
import { JsonSerializationError } from "../../src/contracts/json.js";
import {
  runtimeEnvelopeSchema,
  subActionPageSchema,
} from "../../src/contracts/runtime-envelope.js";
// The web factory leases the shared browser, so the daemon's own dry-run
// browser resource stands in here rather than a bespoke fake.
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { MissingSessionResourceError } from "../../src/executor/resources.js";
import type { ExecutorContext, RawOf } from "../../src/executor/types.js";
import {
  CAPTURE_EXPRESSION_MARKER,
  REMOVE_HIGHLIGHT_EXPRESSION,
  RESTORE_OVERLAYS_EXPRESSION,
  WEB_CAPTURE_RESTORE_FAILED,
  WEB_CAPTURE_UNSETTLED,
  WEB_GOTO_UNSETTLED,
} from "../../src/executors/web-capture.js";
import { PAGE_FACTS_EXPRESSION } from "../../src/executors/web-page-facts.js";
import {
  type StagehandTotalsSnapshot,
  URL_READ_DRAIN_MS,
  WEB_DRYRUN_FAIL,
  WEB_DRYRUN_TIMEOUT,
  WEB_EVIDENCE_WRITE_FAILED,
  type WebActRaw,
  type WebBrowserLog,
  type WebDialog,
  type WebExtractRaw,
  type WebGotoRaw,
  type WebPressAction,
  type WebSettledDocument,
  type WebWaitForAction,
  type WebWaitForRaw,
  type WebWaitForURLAction,
  type WebWaitForURLRaw,
  createWebExecutor,
  llmUsageDelta,
  redactActArguments,
  resolveWebConfig,
  sanitizeSettledUrl,
  webConfigSchema,
  webExecutor,
  webSurface,
  withoutGotoTarget,
} from "../../src/executors/web.js";
import { createDaemonSession } from "../../src/runtime/daemon.js";
import { createSecretRedactor } from "../../src/runtime/redaction.js";
import {
  type BrowserEvidenceWriter,
  type BrowserSessionResource,
  createBrowserResource,
} from "../../src/runtime/resources.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";
import {
  asFactory,
  deferred,
  flush,
  makeManifest,
  makeModules,
  manualScheduler,
} from "../runtime/harness.js";

// Neither block launches a real browser. The real-dispatch blocks inject a fake
// StagehandDriver through the `launch` seam of createBrowserResource: a launcher
// makes `dryRun` false, which is the only way to reach realExecute here.

function ctx(signal?: AbortSignal): ExecutorContext {
  return { signal: signal ?? new AbortController().signal };
}

async function build(config: Record<string, unknown> = {}) {
  const { resource } = await createBrowserResource();
  const resources = createFixedSessionResources({ browser: resource });
  return createWebExecutor(config as never, resources);
}

const dispatchDetail = z.object({ action: z.string(), effectiveTimeoutMs: z.number() }).strict();
const cacheDecisionDetail = z
  .object({
    action: z.enum(["goto", "act", "extract", "waitFor", "waitForURL", "click"]),
    slug: z.string(),
    status: z.enum(["hit", "miss", "bypass"]),
    cacheRoot: z.string(),
    promoted: z.boolean(),
  })
  .strict();
const webWaitForRawSchema = z
  .object({
    satisfied: z.boolean(),
    waitedMs: z.number(),
    selector: z.string().nullable(),
    textContains: z.string().nullable(),
    hydrated: z.string().nullable(),
    gone: z.string().nullable(),
  })
  .strict();

type Diag = { code: string; detail?: unknown };
function detailOf<T>(diags: Diag[] | undefined, code: string, schema: z.ZodType<T>): T {
  const d = (diags ?? []).find((x) => x.code === code);
  if (!d) throw new Error(`no ${code} diagnostic emitted`);
  return schema.parse(d.detail);
}

describe("web executor", () => {
  it("goto yields a completed outcome with the resolved url and a settled flag", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.goto("/dashboard"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.url).toBe("/dashboard");
    expect(outcome.raw.settled).toBe(true);
  });

  it("act yields a completed outcome carrying success + cacheStatus in the data", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.act("click the Save button"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.success).toBe(true);
    expect(outcome.raw.action).toBe("click the Save button");
    expect(outcome.raw.cacheStatus).toBe("miss");
  });

  it("act accepts a structured instruction with variables", async () => {
    const exec = await build();
    const outcome = await exec.execute(
      webExecutor.actions.act({ instruction: "fill the email", variables: { email: "a@b.co" } }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.action).toBe("fill the email");
  });

  it("extract yields a completed outcome with the query echoed and stub data", async () => {
    const exec = await build();
    const outcome = await exec.execute(
      webExecutor.actions.extract("the visible heading text"),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.query).toBe("the visible heading text");
    expect(outcome.raw.data).toEqual({ stub: true, query: "the visible heading text" });
  });

  it("attaches screenshot evidence parseable by the evidence schema on success", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
    expect(refs[0]?.path).toMatch(/^web\/\d{3}-goto\.png$/);
  });

  it("attachesFailureEvidenceOnFailedOutcome: a failed action carries screenshot+dom+console", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.act(WEB_DRYRUN_FAIL), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.success).toBe(false);
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "dom", "console"]);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.action-failed");
  });

  it("attachesFailureEvidenceOnTimeoutOutcome: a timed-out action still captures evidence", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.goto(WEB_DRYRUN_TIMEOUT), ctx());
    expect(outcome.status).toBe("timeout");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "dom", "console"]);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.timeout");
  });

  it("timeoutNormalizationUsesConfigDefaultWhenActionOmitsIt", async () => {
    const exec = await build({ timeoutMs: 12_345 });
    const outcome = await exec.execute(webExecutor.actions.act("do a thing"), ctx());
    const detail = detailOf(outcome.diagnostics, "attest.web.dispatch", dispatchDetail);
    expect(detail.effectiveTimeoutMs).toBe(12_345);
  });

  it("timeoutNormalizationPrefersPerActionOverrideOverConfigDefault", async () => {
    const exec = await build({ timeoutMs: 12_345 });
    const outcome = await exec.execute(
      webExecutor.actions.act({ instruction: "do a thing", timeoutMs: 777 }),
      ctx(),
    );
    const detail = detailOf(outcome.diagnostics, "attest.web.dispatch", dispatchDetail);
    expect(detail.effectiveTimeoutMs).toBe(777);
  });

  it("daemonAbortSurfacesAsTimeout: an already-aborted invocation signal yields a timeout outcome", async () => {
    const exec = await build();
    const controller = new AbortController();
    controller.abort();
    const outcome = await exec.execute(webExecutor.actions.goto("/ok"), ctx(controller.signal));
    expect(outcome.status).toBe("timeout");
  });

  it("recordsCacheMissThenHitForARepeatedActWithinTheSession", async () => {
    const exec = await build();
    const first = await exec.execute(webExecutor.actions.act("open the menu"), ctx());
    const second = await exec.execute(webExecutor.actions.act("open the menu"), ctx());
    const d1 = detailOf(first.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    const d2 = detailOf(second.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    expect(d1.status).toBe("miss");
    expect(d1.promoted).toBe(true);
    expect(d2.status).toBe("hit");
    expect(d2.promoted).toBe(false);
    expect(d2.slug).toBe(d1.slug);
  });

  it("distinctInstructionsThatNormalizeToTheSameSlugBothMiss: a slug collision does not report a false cache HIT", async () => {
    const exec = await build();
    // "click Save" and "click-Save" collapse to the same filename-normalized
    // slug; the digest must keep them distinct or the second reports a false hit.
    const first = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    const second = await exec.execute(webExecutor.actions.act("click-Save"), ctx());
    const d1 = detailOf(first.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    const d2 = detailOf(second.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    expect(d1.status).toBe("miss");
    expect(d2.status).toBe("miss");
    expect(d2.slug).not.toBe(d1.slug);
  });

  it("cacheDecisionRecordsUnderTheConfiguredCacheRoot", async () => {
    const exec = await build({ cache: { root: ".attest/cache/web-custom" } });
    const outcome = await exec.execute(webExecutor.actions.act("scroll down"), ctx());
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.cacheRoot).toBe(".attest/cache/web-custom");
  });

  it("gotoBypassesThePlanCache: a navigation records a bypass decision, never a hit/miss", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.goto("/settings"), ctx());
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe("bypass");
    expect(decision.promoted).toBe(false);
  });

  it("aFailedActDoesNotPromoteSoARepeatReMisses", async () => {
    const exec = await build();
    const first = await exec.execute(webExecutor.actions.act(WEB_DRYRUN_FAIL), ctx());
    const second = await exec.execute(webExecutor.actions.act(WEB_DRYRUN_FAIL), ctx());
    const d1 = detailOf(first.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    const d2 = detailOf(second.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    expect(d1.status).toBe("miss");
    expect(d1.promoted).toBe(false);
    expect(d2.status).toBe("miss");
  });

  it("leasesBrowserResource: a session without the browser fails the factory (ADR-002)", () => {
    const empty = createFixedSessionResources({});
    expect(() => createWebExecutor({} as never, empty)).toThrow(MissingSessionResourceError);
  });

  it("invalidConfigThrowsStructuredError: resolveWebConfig rejects a malformed timeout", () => {
    let caught: unknown;
    try {
      resolveWebConfig({ timeoutMs: -1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AttestError);
    expect((caught as AttestError).diagnostics[0]?.code).toBe("attest.web.invalid-config");
  });

  it("exposes the executor type + surface preset with static ids", () => {
    expect(webExecutor.id).toBe("web");
    expect(webExecutor.kind).toBe("attest.executorType");
    // A default model would smuggle a provider choice past ADR-001.
    expect(webExecutor.defaults).toEqual({
      cache: { root: ".attest/cache/web" },
      timeoutMs: 30_000,
    });
    expect(webSurface).toEqual({ kind: "attest.surface", id: "web" });
  });

  it("acceptsTheRealModeFields: a provider-prefixed model, headless, and the DOM toggle", () => {
    const parsed = webConfigSchema.parse({
      model: "anthropic/claude-sonnet-5",
      browser: { headless: false },
      evidence: { dom: true },
    });
    expect(parsed.model).toBe("anthropic/claude-sonnet-5");
    expect(parsed.browser).toEqual({ headless: false });
    expect(parsed.evidence).toEqual({ dom: true });
    // Absent stays absent, so the guest's launch gate can tell "not declared"
    // from "declared false".
    const bare = webConfigSchema.parse({});
    expect("model" in bare).toBe(false);
    expect("browser" in bare).toBe(false);
    expect("evidence" in bare).toBe(false);
  });

  it("rejectsAnUnprefixedModelId: the prefix is what selects the provider and its key env var", () => {
    // Unprefixed, Stagehand's splitModelName yields an empty provider and fails
    // inside the VM with a message about the key.
    const bad = webConfigSchema.safeParse({ model: "claude-sonnet-5" });
    expect(bad.success).toBe(false);
    expect(z.prettifyError((bad as { error: z.ZodError }).error)).toContain("provider-prefixed");
    expect(webConfigSchema.safeParse({ model: "anthropic/" }).success).toBe(false);
    expect(webConfigSchema.safeParse({ model: "/claude" }).success).toBe(false);
  });

  it("rejectsAnUppercasedProviderPrefix: Stagehand's lookup is case-sensitive over lowercase keys", () => {
    // Stagehand's `providerEnvVarMap` is keyed lowercase, so "Anthropic/…"
    // resolves to no provider in the guest, while the host preflight lowercases
    // before its own lookup and would pass it. The model name keeps its case.
    expect(webConfigSchema.safeParse({ model: "Anthropic/claude-sonnet-5" }).success).toBe(false);
    expect(webConfigSchema.safeParse({ model: "togetherai/meta-llama/Llama-3-70b" }).success).toBe(
      true,
    );
  });

  it("refusesARawChromiumArgsPassthrough: no config line may defeat the launch posture (ADR-004 D8)", () => {
    // A raw `args` list would let one config line pass a flag such as
    // --ignore-certificate-errors and expose secret-bound hosts to pages.
    const raw = webConfigSchema.safeParse({
      model: "anthropic/claude-sonnet-5",
      args: ["--ignore-certificate-errors"],
    });
    expect(raw.success).toBe(false);
    expect(webConfigSchema.safeParse({ browser: { args: ["--foo"] } }).success).toBe(false);
  });

  it("dryRunIgnoresTheRealModeFields: identical stub outcomes with and without them", async () => {
    const plain = await build();
    const declared = await build({
      model: "anthropic/claude-sonnet-5",
      browser: { headless: false },
      evidence: { dom: true },
    });
    const a = await plain.execute(webExecutor.actions.act("click Save"), ctx());
    const b = await declared.execute(webExecutor.actions.act("click Save"), ctx());
    expect(b.status).toBe(a.status);
    expect(b.raw).toEqual(a.raw);
    expect(b.evidence).toEqual(a.evidence);
    expect(b.diagnostics).toEqual(a.diagnostics);
    expect(
      resolveWebConfig({
        model: "anthropic/claude-sonnet-5",
        evidence: { dom: true },
        browser: { headless: false },
      }),
    ).toEqual({
      cacheRoot: ".attest/cache/web",
      defaultTimeoutMs: 30_000,
      domEvidence: true,
      capture: { hideSelectors: ["nextjs-portal"], busySelectors: ['[aria-busy="true"]'] },
      model: "anthropic/claude-sonnet-5",
    });
    expect(resolveWebConfig({}).model).toBeUndefined();
    expect(resolveWebConfig({}).domEvidence).toBe(false);
  });

  it("infers each action's result type at compile time", () => {
    const goto = webExecutor.actions.goto("/x");
    const act = webExecutor.actions.act("do");
    const extract = webExecutor.actions.extract("q");
    expectTypeOf(goto.executor).toEqualTypeOf<"web">();
    expectTypeOf(goto.kind).toEqualTypeOf<"goto">();
    expectTypeOf<RawOf<typeof goto>>().toEqualTypeOf<WebGotoRaw>();
    expectTypeOf<RawOf<typeof act>>().toEqualTypeOf<WebActRaw>();
    expectTypeOf<RawOf<typeof extract>>().toEqualTypeOf<WebExtractRaw>();
  });
});

/**
 * What `driverHandleFor` returns: the handle a real shuru session hands
 * realExecute. A member the seam fails to forward fails a cell here.
 */
type ShuruDriverHandle = ReturnType<typeof driverHandleFor>;

type FakeDriver = {
  page: {
    readBrowserLog?(): Promise<WebBrowserLog>;
    watchDocument?(headers: readonly string[]): {
      read(): WebSettledDocument | null;
      close(): void;
    };
    recordDialogs?(): Promise<void>;
    readDialogs?(): WebDialog[] | undefined;
    press?(key: string, signal: AbortSignal): Promise<void>;
    interact?(
      kind: "click" | "fill",
      selector: string,
      value: string | undefined,
      signal: AbortSignal,
      verifyValue?: boolean,
    ): Promise<void>;
    goto(url: string, opts?: { timeout?: number }): Promise<unknown>;
    watchResponses?(match: { method: string; urlPath: string }): ReturnType<ResponseWatch["begin"]>;
    networkReady?: Promise<void>;
    url(): string;
    screenshot(opts: { type: "png" }): Promise<Buffer>;
    content(): Promise<string>;
    waitForLoadState?(state: "load" | "networkidle", timeoutMs?: number): Promise<void>;
    waitForSelector?(
      selector: string,
      options?: { state?: "attached" | "visible"; timeout?: number },
    ): Promise<unknown>;
    evaluate?(expression: string): Promise<unknown>;
    emulateView?(view: string | null): Promise<void>;
  };
  act(
    instruction: string,
    opts: { variables?: Record<string, string>; timeout?: number },
  ): Promise<ActResult>;
  extract(instruction: string, opts: { timeout?: number; schema?: z.ZodType }): Promise<unknown>;
  consoleLines?(): readonly string[];
  pageExceptionCount?(): number;
  networkLog?(): string;
  networkQuietMs?(since?: number): number;
  networkActionBegan?(): void;
  metrics?(): StagehandTotalsSnapshot | undefined;
};

function okActResult(overrides: Partial<ActResult> = {}): ActResult {
  return {
    success: true,
    message: "acted",
    actionDescription: "acted",
    actions: [],
    cacheStatus: "MISS",
    ...overrides,
  };
}

const SCREENSHOT_BYTES = Buffer.from("png-bytes-for-test");
const DOM_HTML = "<html><body>captured</body></html>";
const CONSOLE_LINES = ["[t0] log: first line", "[t1] error: second line"] as const;

function fakeDriver(
  overrides: Partial<{
    interact: NonNullable<FakeDriver["page"]["interact"]>;
    recordDialogs: NonNullable<FakeDriver["page"]["recordDialogs"]>;
    readDialogs: NonNullable<FakeDriver["page"]["readDialogs"]>;
    press: NonNullable<FakeDriver["page"]["press"]>;
    watchResponses: NonNullable<FakeDriver["page"]["watchResponses"]>;
    readBrowserLog: NonNullable<FakeDriver["page"]["readBrowserLog"]>;
    watchDocument: NonNullable<FakeDriver["page"]["watchDocument"]>;
    networkReady: Promise<void>;
    act: FakeDriver["act"];
    extract: FakeDriver["extract"];
    goto: FakeDriver["page"]["goto"];
    screenshot: FakeDriver["page"]["screenshot"];
    content: FakeDriver["page"]["content"];
    consoleLines: () => readonly string[];
    pageExceptionCount: () => number;
    networkLog: () => string;
    metrics: () => StagehandTotalsSnapshot | undefined;
    url: string;
    urlOf: () => string;
    waitForLoadState: NonNullable<FakeDriver["page"]["waitForLoadState"]>;
    waitForSelector: NonNullable<FakeDriver["page"]["waitForSelector"]>;
    evaluate: NonNullable<FakeDriver["page"]["evaluate"]>;
    pageFacts: NonNullable<FakeDriver["page"]["evaluate"]>;
    capture: NonNullable<FakeDriver["page"]["evaluate"]>;
    networkQuietMs: (since?: number) => number;
    networkActionBegan: () => void;
    emulateView: NonNullable<FakeDriver["page"]["emulateView"]>;
  }> = {},
): FakeDriver {
  const { evaluate, pageFacts, capture } = overrides;
  return {
    page: {
      ...(overrides.interact ? { interact: overrides.interact } : {}),
      ...(overrides.recordDialogs ? { recordDialogs: overrides.recordDialogs } : {}),
      ...(overrides.readDialogs ? { readDialogs: overrides.readDialogs } : {}),
      ...(overrides.press ? { press: overrides.press } : {}),
      ...(overrides.watchResponses ? { watchResponses: overrides.watchResponses } : {}),
      ...(overrides.readBrowserLog ? { readBrowserLog: overrides.readBrowserLog } : {}),
      ...(overrides.watchDocument ? { watchDocument: overrides.watchDocument } : {}),
      ...(overrides.networkReady ? { networkReady: overrides.networkReady } : {}),
      ...(overrides.emulateView !== undefined ? { emulateView: overrides.emulateView } : {}),
      goto: overrides.goto ?? (async () => undefined),
      url: overrides.urlOf ?? (() => overrides.url ?? "https://app.example/landed"),
      screenshot: overrides.screenshot ?? (async () => SCREENSHOT_BYTES),
      content: overrides.content ?? (async () => DOM_HTML),
      ...(overrides.waitForLoadState !== undefined
        ? { waitForLoadState: overrides.waitForLoadState }
        : {}),
      ...(overrides.waitForSelector !== undefined
        ? { waitForSelector: overrides.waitForSelector }
        : {}),
      // The page-facts read and the screenshot-hygiene expressions (settle,
      // overlay hide/restore) are routed to their own answers, so cells that
      // script or count wait polls see only those polls.
      ...(evaluate !== undefined || pageFacts !== undefined || capture !== undefined
        ? {
            evaluate: async (expression: string) => {
              if (expression === PAGE_FACTS_EXPRESSION) return pageFacts?.(expression);
              if (expression.startsWith(CAPTURE_EXPRESSION_MARKER)) return capture?.(expression);
              if (evaluate === undefined) throw new Error("no in-page evaluation scripted");
              return evaluate(expression);
            },
          }
        : {}),
    },
    act: overrides.act ?? (async () => okActResult()),
    extract: overrides.extract ?? (async (query: string) => ({ query, data: { real: true } })),
    consoleLines: overrides.consoleLines ?? (() => [...CONSOLE_LINES]),
    ...(overrides.pageExceptionCount !== undefined
      ? { pageExceptionCount: overrides.pageExceptionCount }
      : {}),
    ...(overrides.networkLog !== undefined ? { networkLog: overrides.networkLog } : {}),
    ...(overrides.networkQuietMs !== undefined ? { networkQuietMs: overrides.networkQuietMs } : {}),
    ...(overrides.networkActionBegan !== undefined
      ? { networkActionBegan: overrides.networkActionBegan }
      : {}),
    ...(overrides.metrics !== undefined ? { metrics: overrides.metrics } : {}),
  };
}

const evidenceDirs: string[] = [];
afterEach(() => {
  for (const dir of evidenceDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function evidenceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-web-evidence-"));
  evidenceDirs.push(dir);
  return dir;
}

async function buildReal(
  driver: FakeDriver | ShuruDriverHandle,
  config: Record<string, unknown> = {},
  evidence?: {
    artifactsDir?: string;
    diagnosticsEnabled?: boolean;
    close?: () => Promise<void>;
    /** The redaction hop `daemon.ts` arms in production. Absent by default so
     *  byte-identity assertions describe the payload the executor handed the
     *  writer. */
    redactText?: (text: string) => string;
  },
) {
  const artifactsDir = evidence?.artifactsDir ?? evidenceDir();
  const { resource } = await createBrowserResource(
    async () => ({ page: driver, close: evidence?.close ?? (async () => undefined) }),
    {
      artifactsDir,
      ...(evidence?.diagnosticsEnabled !== undefined
        ? { diagnosticsEnabled: evidence.diagnosticsEnabled }
        : {}),
      ...(evidence?.redactText !== undefined ? { redactText: evidence.redactText } : {}),
    },
  );
  const resources = createFixedSessionResources({ browser: resource });
  // Real-browser `act`/`extract` require a declared model; default one here so
  // existing fake-driver tests stay focused on their subject while tests for
  // model-free runs opt out with `{ model: undefined }`.
  const resolvedConfig = "model" in config ? config : { model: "anthropic/claude-test", ...config };
  return {
    exec: await createWebExecutor(resolvedConfig as never, resources),
    artifactsDir,
    resource,
  };
}

describe("web executor — real dispatch over a fake Stagehand driver", () => {
  it("realActCacheStatusMirrorsSessionLocalDecisionAndAgreesWithDiagnostic", async () => {
    const { exec } = await buildReal(
      fakeDriver({ act: async () => okActResult({ cacheStatus: "MISS" }) }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click the Save button"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.success).toBe(true);
    expect(outcome.raw.cacheStatus).toBe("miss");
    expect(outcome.raw.action).toBe("click the Save button");
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe(outcome.raw.cacheStatus);
    expect(decision.promoted).toBe(true);
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
  });

  it("realActIgnoresStagehandCacheStatusFieldForTheRecordedDecision", async () => {
    // Stagehand reports HIT, but the session-local decision is the source of
    // truth: the first act for a slug is a miss regardless.
    const { exec } = await buildReal(
      fakeDriver({ act: async () => okActResult({ cacheStatus: "HIT" }) }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click the Save button"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.cacheStatus).toBe("miss");
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe(outcome.raw.cacheStatus);
  });

  it("realActRepeatSlugPromotesThenHitsSessionLocalCache", async () => {
    const { exec } = await buildReal(
      fakeDriver({ act: async () => okActResult({ cacheStatus: "MISS" }) }),
    );
    const first = await exec.execute(webExecutor.actions.act("click the Save button"), ctx());
    const second = await exec.execute(webExecutor.actions.act("click the Save button"), ctx());
    expect(first.raw.cacheStatus).toBe("miss");
    expect(second.raw.cacheStatus).toBe("hit");
    const d1 = detailOf(first.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    const d2 = detailOf(second.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    expect(d1.status).toBe(first.raw.cacheStatus);
    expect(d1.promoted).toBe(true);
    expect(d2.status).toBe(second.raw.cacheStatus);
    expect(d2.promoted).toBe(false);
  });

  it("realActSuccessFalseNormalizesToFailedNotSilentlyCompleted", async () => {
    // Stagehand can report success:false without throwing (a fill that populated
    // nothing).
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "could not find the field" }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill the email"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.success).toBe(false);
    expect(outcome.raw.message).toBe("could not find the field");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "console"]);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.action-failed");
  });

  it("realActSuccessFalseWithTimeoutMessageClassifiesAsTimeout", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () =>
          okActResult({ success: false, message: "Stagehand act timed out after 30000ms" }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("do a thing"), ctx());
    expect(outcome.status).toBe("timeout");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.timeout");
  });

  it("realActDriverThrowSurfacesAsFailedWithTheThrownMessage", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          throw new Error("element detached from DOM");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.success).toBe(false);
    expect(outcome.raw.message).toBe("element detached from DOM");
    expect(outcome.raw.action).toBe("click");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.action-failed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "console"]);
  });

  it("realActDriverThrowWithTimeoutMessageClassifiesAsTimeout", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          throw new Error("navigation timeout of 30000 ms exceeded");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(outcome.status).toBe("timeout");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.timeout");
  });

  it("realActPassesNormalizedTimeoutAndVariablesThroughToTheDriver", async () => {
    let seen: { variables?: Record<string, string>; timeout?: number } | undefined;
    const { exec } = await buildReal(
      fakeDriver({
        act: async (_instruction, opts) => {
          seen = opts;
          return okActResult();
        },
      }),
      { timeoutMs: 5_000 },
    );
    await exec.execute(
      webExecutor.actions.act({
        instruction: "fill",
        variables: { email: "a@b.co" },
        timeoutMs: 777,
      }),
      ctx(),
    );
    expect(seen?.timeout).toBe(777);
    expect(seen?.variables).toEqual({ email: "a@b.co" });
  });

  it("realGotoCompletesWithTheDriverReportedUrl", async () => {
    const { exec } = await buildReal(fakeDriver({ url: "https://app.example/dashboard" }));
    const outcome = await exec.execute(webExecutor.actions.goto("/dashboard"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.url).toBe("https://app.example/dashboard");
    expect(outcome.raw.settled).toBe(true);
  });

  it("realGotoSanitizesTheSettledUrlBeforeItEntersEnvelopeData", async () => {
    // Query and fragment can carry tokens (invite codes, session state).
    const { exec } = await buildReal(
      fakeDriver({ url: "https://app.example/reset?token=sekrit-123#access_token=abc" }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/reset"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.url).toBe("https://app.example/reset");
  });

  it("realExtractCompletesWithTheDriverReturnedData", async () => {
    const { exec } = await buildReal(fakeDriver({ extract: async () => ({ heading: "Welcome" }) }));
    const outcome = await exec.execute(webExecutor.actions.extract("the heading"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.query).toBe("the heading");
    expect(outcome.raw.data).toEqual({ heading: "Welcome" });
  });

  it("realAlreadyAbortedInvocationTimesOutWithoutTouchingTheBrowser", async () => {
    let acted = false;
    let screenshots = 0;
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          acted = true;
          return okActResult();
        },
        screenshot: async () => {
          screenshots += 1;
          return SCREENSHOT_BYTES;
        },
      }),
    );
    const aborted = new AbortController();
    aborted.abort();
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx(aborted.signal));
    expect(acted).toBe(false);
    expect(screenshots).toBe(0);
    expect(outcome.status).toBe("timeout");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.timeout");
    expect(outcome.evidence).toEqual([]);
  });

  it("realMidFlightAbortSettlesImmediatelyAbandoningTheOperation", async () => {
    // Stagehand calls cannot be cancelled, so the operation here never settles;
    // the verb must settle `timeout` from the signal alone.
    let screenshots = 0;
    const { exec } = await buildReal(
      fakeDriver({
        act: () => new Promise<ActResult>(() => undefined), // never settles
        screenshot: async () => {
          screenshots += 1;
          return SCREENSHOT_BYTES;
        },
      }),
    );
    const controller = new AbortController();
    const pending = exec.execute(webExecutor.actions.act("click Save"), ctx(controller.signal));
    controller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe("timeout");
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.web.timeout");
    expect(outcome.evidence).toEqual([]);
    expect(screenshots).toBe(0);
  });

  it("realNeverForwardsASignalOptionToTheDriver", async () => {
    // Stagehand 3.3 declares no abort signal on goto/act/extract, so driver calls
    // must carry no `signal` key. Abort is handled outside the call.
    const seen: Record<string, unknown>[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        act: async (_instruction, opts) => {
          seen.push({ ...opts });
          return okActResult();
        },
        extract: async (_query, opts) => {
          seen.push({ ...(opts as Record<string, unknown>) });
          return {};
        },
      }),
    );
    const controller = new AbortController();
    await exec.execute(webExecutor.actions.act("click"), ctx(controller.signal));
    await exec.execute(webExecutor.actions.extract("the heading"), ctx(controller.signal));
    for (const opts of seen) expect("signal" in opts).toBe(false);
  });

  const hintDetail = z
    .object({ kind: z.string(), dnsShaped: z.boolean(), authShaped: z.boolean() })
    .strict();
  const hintsIn = <T extends Diag>(diags: readonly T[] | undefined): T[] =>
    (diags ?? []).filter((d) => d.code === "attest.web.llm-failure-hint");

  it("realFirstLlmFailureDnsShapedHintsAtTheAllowlist", async () => {
    // A provider host missing from `allowHosts` fails at DNS inside the VM with
    // EAI_AGAIN.
    const { exec } = await buildReal(
      fakeDriver({
        extract: async () => {
          throw new Error(
            "request to https://api.anthropic.com/v1/messages failed, reason: getaddrinfo EAI_AGAIN api.anthropic.com",
          );
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.extract("the heading"), ctx());
    expect(outcome.status).toBe("failed");
    const hints = hintsIn(outcome.diagnostics);
    expect(hints).toHaveLength(1);
    expect(hints[0]?.severity).toBe("warning");
    expect(hints[0]?.message).toContain("session.allowHosts");
    expect(hintDetail.parse(hints[0]?.detail)).toEqual({
      kind: "extract",
      dnsShaped: true,
      authShaped: false,
    });
  });

  it("realFirstLlmFailure401ShapedHintsAtTheSecretBindingHosts", async () => {
    // A secret binding whose hosts omit the provider host leaves the guest
    // placeholder unsubstituted, so the provider answers 401 (ADR-005 decision 1).
    // No preflight can detect that.
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          throw new Error("401 Unauthorized: invalid x-api-key");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    const hints = hintsIn(outcome.diagnostics);
    expect(hints).toHaveLength(1);
    expect(hints[0]?.message).toContain("binding");
    expect(hints[0]?.message).toContain("placeholder");
    expect(hintDetail.parse(hints[0]?.detail)).toEqual({
      kind: "act",
      dnsShaped: false,
      authShaped: true,
    });
  });

  it("realActSuccessFalseWithAProviderShapedMessageSpendsTheHintToo", async () => {
    // Stagehand's act self-heal converts provider throws, a 401 included, into
    // {success: false, message} results, so the hint must also fire on the
    // non-throwing path.
    const { exec } = await buildReal(
      fakeDriver({
        act: async () =>
          okActResult({
            success: false,
            message: "Failed to perform act after self-heal: 401 Unauthorized: invalid x-api-key",
          }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    const hints = hintsIn(outcome.diagnostics);
    expect(hints).toHaveLength(1);
    expect(hints[0]?.message).toContain("binding");
    expect(hintDetail.parse(hints[0]?.detail)).toEqual({
      kind: "act",
      dnsShaped: false,
      authShaped: true,
    });
    const second = await exec.execute(webExecutor.actions.act("click Save again"), ctx());
    expect(hintsIn(second.diagnostics)).toHaveLength(0);
  });

  it("realActSuccessFalseModelShapedFailureNeverSpendsTheHint", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () =>
          okActResult({ success: false, message: "could not locate the Save button" }),
        extract: async () => {
          throw new Error("getaddrinfo EAI_AGAIN api.anthropic.com");
        },
      }),
    );
    const act = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(act.status).toBe("failed");
    expect(hintsIn(act.diagnostics)).toHaveLength(0);
    const later = await exec.execute(webExecutor.actions.extract("the heading"), ctx());
    expect(hintsIn(later.diagnostics)).toHaveLength(1);
  });

  it("realLlmFailureHintIsSpentOnTheFirstFailureOnly", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        extract: async () => {
          throw new Error("getaddrinfo EAI_AGAIN api.anthropic.com");
        },
      }),
    );
    const first = await exec.execute(webExecutor.actions.extract("q1"), ctx());
    const second = await exec.execute(webExecutor.actions.extract("q2"), ctx());
    expect(hintsIn(first.diagnostics)).toHaveLength(1);
    expect(hintsIn(second.diagnostics)).toHaveLength(0);
  });

  it("realGotoFailureNeverSpendsTheLlmHint", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        goto: async () => {
          throw new Error("net::ERR_CONNECTION_REFUSED at https://app.example/");
        },
        act: async () => {
          throw new Error("401 Unauthorized");
        },
      }),
    );
    const nav = await exec.execute(webExecutor.actions.goto("/dashboard"), ctx());
    expect(nav.status).toBe("failed");
    expect(hintsIn(nav.diagnostics)).toHaveLength(0);
    const llm = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(hintsIn(llm.diagnostics)).toHaveLength(1);
  });

  it("realAbortedInvocationNeverSpendsTheLlmHint", async () => {
    let calls = 0;
    let rejectInFlight: ((e: Error) => void) | undefined;
    const { exec } = await buildReal(
      fakeDriver({
        extract: async () => {
          calls += 1;
          if (calls === 1) {
            // Held open until the test aborts the invocation, so the catch
            // deterministically observes ctx.signal.aborted.
            return new Promise((_resolve, reject) => {
              rejectInFlight = reject;
            });
          }
          throw new Error("getaddrinfo EAI_AGAIN api.anthropic.com");
        },
      }),
    );
    const controller = new AbortController();
    const pending = exec.execute(webExecutor.actions.extract("q1"), ctx(controller.signal));
    controller.abort();
    rejectInFlight?.(new Error("in-flight LLM call abandoned"));
    const abortedOutcome = await pending;
    expect(abortedOutcome.status).toBe("timeout");
    expect(hintsIn(abortedOutcome.diagnostics)).toHaveLength(0);
    const later = await exec.execute(webExecutor.actions.extract("q2"), ctx());
    expect(hintsIn(later.diagnostics)).toHaveLength(1);
  });
});

describe("web executor — real-path evidence bytes", () => {
  it("writeThenRef: every emitted ref resolves to a file already holding the captured bytes", async () => {
    const { exec, artifactsDir } = await buildReal(fakeDriver());
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
    expect(refs[0]?.path).toBe("web/001-goto.png");
    expect(readFileSync(join(artifactsDir, "web/001-goto.png"))).toEqual(SCREENSHOT_BYTES);
  });

  it("failureLandsScreenshotAndConsoleBytesAtTheirRefPaths", async () => {
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "no field" }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill the email"), ctx());
    expect(outcome.status).toBe("failed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.path)).toEqual(["web/001-act.png", "web/001-act.log"]);
    expect(readFileSync(join(artifactsDir, "web/001-act.png"))).toEqual(SCREENSHOT_BYTES);
    expect(readFileSync(join(artifactsDir, "web/001-act.log"), "utf8")).toBe(
      `${CONSOLE_LINES.join("\n")}\n`,
    );
  });

  it("domCaptureIsOptIn: the toggle lands page.content() bytes, off emits no dom ref at all", async () => {
    const on = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "no field" }),
      }),
      { evidence: { dom: true } },
    );
    const onOutcome = await on.exec.execute(webExecutor.actions.act("fill"), ctx());
    const onRefs = z.array(evidenceRefSchema).parse(onOutcome.evidence);
    expect(onRefs.map((r) => r.kind)).toEqual(["screenshot", "dom", "console"]);
    expect(readFileSync(join(on.artifactsDir, "web/001-act.html"), "utf8")).toBe(DOM_HTML);
    const off = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "no field" }),
      }),
    );
    const offOutcome = await off.exec.execute(webExecutor.actions.act("fill"), ctx());
    const offRefs = z.array(evidenceRefSchema).parse(offOutcome.evidence);
    expect(offRefs.some((r) => r.kind === "dom")).toBe(false);
    expect(existsSync(join(off.artifactsDir, "web/001-act.html"))).toBe(false);
  });

  it("writeFailureDowngradesTheRefToAWarningNeverADanglingRef", async () => {
    // The artifacts dir points at a file, so every mkdir/write fails.
    const dir = evidenceDir();
    const blocked = join(dir, "blocked-by-a-file");
    writeFileSync(blocked, "not a directory");
    const { exec } = await buildReal(fakeDriver(), {}, { artifactsDir: blocked });
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence).toEqual([]);
    const downgrades = (outcome.diagnostics ?? []).filter(
      (d) => d.code === "attest.web.evidence-write-failed",
    );
    expect(downgrades).toHaveLength(1);
    expect(downgrades[0]?.severity).toBe("warning");
    expect(downgrades[0]?.detail).toMatchObject({ kind: "screenshot", path: "web/001-goto.png" });
  });

  it("captureFailureDowngradesOnlyThatChannel", async () => {
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "no field" }),
        screenshot: async () => {
          throw new Error("screenshot target closed");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill"), ctx());
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["console"]);
    expect(existsSync(join(artifactsDir, "web/001-act.log"))).toBe(true);
    const downgrades = (outcome.diagnostics ?? []).filter(
      (d) => d.code === "attest.web.evidence-write-failed",
    );
    expect(downgrades).toHaveLength(1);
    expect(downgrades[0]?.detail).toMatchObject({ kind: "screenshot" });
  });

  it("aDriverWithoutConsoleCaptureEmitsNoConsoleRef", async () => {
    const driver = fakeDriver({
      act: async () => okActResult({ success: false, message: "no field" }),
    });
    driver.consoleLines = undefined;
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.act("fill"), ctx());
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("anEmptyConsoleRingWritesNoFileAndRefsNothingSoTheSinkReportsNoPullGap", async () => {
    // An empty file with a ref is what the runner's evidence sink treats as a
    // failed pull, so an empty console channel must be an absent file.
    const driver = fakeDriver({
      act: async () => okActResult({ success: false, message: "no field" }),
      consoleLines: () => [],
    });
    const { exec, artifactsDir } = await buildReal(driver, { evidence: { dom: true } });
    const outcome = await exec.execute(webExecutor.actions.act("fill"), ctx());
    expect(outcome.status).toBe("failed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "dom"]);
    expect(existsSync(join(artifactsDir, "web/001-act.log"))).toBe(false);
    // No warning either: one on every quiet failing page would be noise.
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("aPassingVerbStillWritesTheConsoleLogWhenTheRingHoldsAnUncaughtPageException", async () => {
    const EXCEPTION_LINE =
      "[t2] error https://app.example/app.js:41: TypeError: x is not a function";
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        act: async () => okActResult(),
        consoleLines: () => [...CONSOLE_LINES, EXCEPTION_LINE],
        pageExceptionCount: () => 1,
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(outcome.status).toBe("completed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "console"]);
    expect(refs.find((r) => r.kind === "console")?.label).toBe("exception console: click");
    const path = join(artifactsDir, "web/001-act.log");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(`${[...CONSOLE_LINES, EXCEPTION_LINE].join("\n")}\n`);
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("aPassingVerbWhoseRingHoldsNoExceptionKeepsWritingNoConsoleLog", async () => {
    // A console.error renders in the same `error` slot as an exception but must
    // not trigger the write: widening to every verb would re-serialize the whole
    // session tail on each green step.
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        act: async () => okActResult(),
        consoleLines: () => [...CONSOLE_LINES],
        pageExceptionCount: () => 0,
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(outcome.status).toBe("completed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
    expect(existsSync(join(artifactsDir, "web/001-act.log"))).toBe(false);
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("aFailingVerbKeepsItsFailureConsoleLabelEvenWhenThePageAlsoThrew", async () => {
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "no field" }),
        pageExceptionCount: () => 1,
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill"), ctx());
    expect(outcome.status).toBe("failed");
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.filter((r) => r.kind === "console").map((r) => r.label)).toEqual([
      "failure console: fill",
    ]);
    expect(existsSync(join(artifactsDir, "web/001-act.log"))).toBe(true);
  });

  it("aZeroByteScreenshotIsAWarningNotAnEmptyRefBecauseThatChannelCannotBeSilent", async () => {
    // Unlike an empty console ring, zero bytes from page.screenshot() is a broken
    // capture: no file and no ref, but it owes a diagnostic.
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ screenshot: async () => Buffer.alloc(0) }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence).toEqual([]);
    expect(existsSync(join(artifactsDir, "web/001-goto.png"))).toBe(false);
    const downgrades = (outcome.diagnostics ?? []).filter(
      (d) => d.code === "attest.web.evidence-write-failed",
    );
    expect(downgrades).toHaveLength(1);
    expect(downgrades[0]?.severity).toBe("warning");
    expect(downgrades[0]?.detail).toMatchObject({ kind: "screenshot", path: "web/001-goto.png" });
  });

  it("diagnosticsKillSwitchSuppressesBytesRefsAndWarningsAlike", async () => {
    const { exec, artifactsDir } = await buildReal(fakeDriver(), {}, { diagnosticsEnabled: false });
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence).toEqual([]);
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
    expect(existsSync(join(artifactsDir, "web"))).toBe(false);
  });

  it("aSuppressedSessionOwesNoWarningEvenForAZeroByteCapture", async () => {
    // The kill switch outranks the zero-byte rule: a suppressed session must not
    // warn about a path it was never going to write.
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ screenshot: async () => Buffer.alloc(0) }),
      {},
      { diagnosticsEnabled: false },
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence).toEqual([]);
    expect(
      (outcome.diagnostics ?? []).filter((d) => d.code === "attest.web.evidence-write-failed"),
    ).toEqual([]);
    expect(existsSync(join(artifactsDir, "web"))).toBe(false);
  });

  it("sequenceNumbersAdvancePerVerbSoByteSetsNeverCollide", async () => {
    const { exec, artifactsDir } = await buildReal(fakeDriver());
    await exec.execute(webExecutor.actions.goto("/a"), ctx());
    await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(existsSync(join(artifactsDir, "web/001-goto.png"))).toBe(true);
    expect(existsSync(join(artifactsDir, "web/002-act.png"))).toBe(true);
  });
});

describe("web executor — the session's ambient network log", () => {
  function jsonlFor(requestId: string, url: string): string {
    return `${JSON.stringify({
      ts: "2026-08-25T00:00:00.000Z",
      requestId,
      method: "GET",
      url,
      status: 200,
      outcome: "complete",
    })}\n`;
  }

  it("redactsProtocolRelativeLocationsInBothRedirectPathsBeforeAndAfterFlush", async () => {
    const recorder = createNetworkRecorder();
    const location = "//account:opaqueCredential@192.0.2.10/private?state=queryValue#fragmentValue";
    const expected = "//192.0.2.10/private?<redacted>#<redacted>";
    const url = "https://app.example/login";
    recorder.requestWillBeSent({ requestId: "followed", request: { method: "GET", url } });
    recorder.requestWillBeSent({
      requestId: "followed",
      request: { method: "GET", url: "https://192.0.2.10/private" },
      redirectResponse: { url, status: 302, headers: { Location: location } },
    });
    recorder.responseReceived({
      requestId: "followed",
      response: { url: "https://192.0.2.10/private", status: 200 },
    });
    recorder.requestWillBeSent({ requestId: "manual", request: { method: "GET", url } });
    recorder.responseReceived({
      requestId: "manual",
      response: { url, status: 307, headers: { LOCATION: location } },
    });

    const snapshot = recorder.toJsonl();
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ networkLog: () => snapshot }),
      {},
      { redactText: createSecretRedactor([]) },
    );
    await exec.execute(webExecutor.actions.goto("/a"), ctx());
    const artifact = readFileSync(join(artifactsDir, "web/network.jsonl"), "utf8");
    for (const jsonl of [snapshot, artifact]) {
      const records = jsonl
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record.requestId !== undefined);
      expect(records).toMatchObject([
        { requestId: "followed", redirects: [{ status: 302, location: expected }] },
        { requestId: "manual", status: 307, redirectLocation: expected },
      ]);
      for (const secret of ["account", "opaqueCredential", "queryValue", "fragmentValue"]) {
        expect(jsonl).not.toContain(secret);
      }
    }
  });

  it("writesOneSessionScopedFileRefreshedByEveryActionPassOrFail", async () => {
    let log = jsonlFor("r1", "https://app.example/first");
    const { exec, artifactsDir } = await buildReal(fakeDriver({ networkLog: () => log }));
    const target = join(artifactsDir, "web/network.jsonl");

    const first = await exec.execute(webExecutor.actions.goto("/a"), ctx());
    expect(first.status).toBe("completed");
    expect(readFileSync(target, "utf8")).toBe(log);

    log += jsonlFor("r2", "https://app.example/second");
    await exec.execute(webExecutor.actions.act("click"), ctx());
    expect(readFileSync(target, "utf8")).toBe(log);
    expect(readdirSync(join(artifactsDir, "web")).filter((n) => n.endsWith(".jsonl"))).toEqual([
      "network.jsonl",
    ]);
  });

  it("refreshesTheLogOnAFailingActionTooBecauseThatIsTheStepThatNeedsIt", async () => {
    // Both failure shapes are driven, a non-throwing success:false and a thrown
    // verb, because they settle through different paths in `realExecute`.
    let log = jsonlFor("r1", "https://app.example/first");
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        networkLog: () => log,
        act: async (instruction: string) => {
          if (instruction === "boom") throw new Error("element detached from DOM");
          return okActResult({ success: false, message: "no field" });
        },
      }),
    );
    const target = join(artifactsDir, "web/network.jsonl");

    log += jsonlFor("r2", "https://app.example/during-the-failing-act");
    const failed = await exec.execute(webExecutor.actions.act("fill"), ctx());
    expect(failed.status).toBe("failed");
    expect(readFileSync(target, "utf8")).toBe(log);

    log += jsonlFor("r3", "https://app.example/during-the-throwing-act");
    const threw = await exec.execute(webExecutor.actions.act("boom"), ctx());
    expect(threw.status).toBe("failed");
    expect(readFileSync(target, "utf8")).toBe(log);
  });

  it("namesNoEvidenceRefBecauseTheLogBelongsToTheSessionNotTheAction", async () => {
    // No ref: one would either repeat on every action or attribute the whole
    // session's traffic to whichever action wrote it first.
    const { exec } = await buildReal(
      fakeDriver({ networkLog: () => jsonlFor("r1", "https://app.example/x") }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/a"), ctx());
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
  });

  it("everyLineStillParsesAfterTheProductionRedactionHopMangledThemBefore", async () => {
    // Built with the redactor, as production does. The free-text scrubber's
    // `key=value` rule can swallow a JSON string's closing quote and its
    // `cookie:` rule the rest of the line, either of which would leave JSONL no
    // parser accepts. Every span below carries one of those shapes.
    const SECRET = "env-binding-value-never-a-real-token";
    const spans = [
      // A credential-shaped `key=value` in the path, where the recorder's own
      // query-only redaction does not reach it.
      { requestId: "r1", url: "https://app.example/reset/token=abc12345", outcome: "complete" },
      // A server reason phrase that echoes a header name.
      {
        requestId: "r2",
        url: "https://app.example/me",
        status: 401,
        statusText: "Unauthorized Cookie: sid=zz",
        outcome: "complete",
      },
      // Already redacted by the recorder: the second hop must leave its marker
      // intact.
      { requestId: "r3", url: "https://app.example/search?<redacted>", outcome: "complete" },
      {
        requestId: "r4",
        url: "https://app.example/x",
        errorText: `net::ERR_ABORTED while sending ${SECRET}`,
        outcome: "failed",
      },
    ];
    const log = `${spans.map((s) => JSON.stringify({ ts: "2026-08-25T00:00:00.000Z", ...s })).join("\n")}\n`;
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ networkLog: () => log }),
      {},
      { redactText: createSecretRedactor([SECRET]) },
    );
    await exec.execute(webExecutor.actions.goto("/a"), ctx());

    const raw = readFileSync(join(artifactsDir, "web/network.jsonl"), "utf8");
    const lines = raw.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(spans.length);
    const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.map((r) => r.requestId)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(records[0]?.url).toBe("https://app.example/reset/token=<redacted>");
    expect(records[1]?.statusText).toBe("Unauthorized Cookie: <redacted>");
    expect(records[1]?.status).toBe(401);
    expect(records[1]?.outcome).toBe("complete");
    expect(records[2]?.url).toBe("https://app.example/search?<redacted>");
    expect(raw).not.toContain(SECRET);
    expect(records[3]?.errorText).toContain("<redacted-secret>");
  });

  it("anEmptyLogIsNotWrittenAtAllSoTheSinkReportsNoPullGap", async () => {
    // A zero-byte artifact is what the runner's evidence sink calls a failed
    // pull, so "attached, saw no request" must be an absent file.
    const { exec, artifactsDir } = await buildReal(fakeDriver({ networkLog: () => "" }));
    await exec.execute(webExecutor.actions.goto("/a"), ctx());
    expect(existsSync(join(artifactsDir, "web/network.jsonl"))).toBe(false);
  });

  it("aFailedNetworkLogWriteIsWarnedAboutRatherThanLostSilently", async () => {
    const dir = evidenceDir();
    const blocked = join(dir, "blocked-by-a-file");
    writeFileSync(blocked, "not a directory");
    const { exec } = await buildReal(
      fakeDriver({ networkLog: () => jsonlFor("r1", "https://app.example/x") }),
      {},
      { artifactsDir: blocked },
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/a"), ctx());
    expect(outcome.status).toBe("completed");
    const downgrades = (outcome.diagnostics ?? []).filter(
      (d) => d.code === "attest.web.evidence-write-failed",
    );
    expect(downgrades.map((d) => d.detail)).toContainEqual({
      kind: "network",
      path: "web/network.jsonl",
    });
  });

  it("theKillSwitchSuppressesTheNetworkLogWithoutAWarning", async () => {
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ networkLog: () => jsonlFor("r1", "https://app.example/x") }),
      {},
      { diagnosticsEnabled: false },
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/a"), ctx());
    expect(existsSync(join(artifactsDir, "web"))).toBe(false);
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("aDriverWithoutNetworkCaptureWritesNoNetworkLogAndChangesNothingElse", async () => {
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ act: async () => okActResult({ success: false, message: "no field" }) }),
      { evidence: { dom: true } },
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill"), ctx());
    expect(existsSync(join(artifactsDir, "web/network.jsonl"))).toBe(false);
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot", "dom", "console"]);
    expect(readFileSync(join(artifactsDir, "web/001-act.png"))).toEqual(SCREENSHOT_BYTES);
    expect(readFileSync(join(artifactsDir, "web/001-act.html"), "utf8")).toBe(DOM_HTML);
    expect(readFileSync(join(artifactsDir, "web/001-act.log"), "utf8")).toBe(
      `${CONSOLE_LINES.join("\n")}\n`,
    );
    expect(
      (outcome.diagnostics ?? []).some((d) => d.code === "attest.web.evidence-write-failed"),
    ).toBe(false);
  });

  it("anAbortedActionStillFlushesTheLogBecauseItsTrafficIsTheDiagnosis", async () => {
    // The abort path takes no screenshot, DOM or console capture: those call
    // into a browser still running the abandoned operation. The network log is
    // an in-memory read plus a guest-local write, so it is still flushed.
    const controller = new AbortController();
    const log = jsonlFor("r1", "https://app.example/x");
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        networkLog: () => log,
        goto: async () => {
          controller.abort();
          return undefined;
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/a"), ctx(controller.signal));
    expect(outcome.status).toBe("timeout");
    expect(outcome.evidence).toEqual([]);
    expect(existsSync(join(artifactsDir, "web/001-goto.png"))).toBe(false);
    expect(readFileSync(join(artifactsDir, "web/network.jsonl"), "utf8")).toBe(log);
  });

  it("anInvocationAbortedBeforeDispatchStillFlushesWhatTheSessionAlreadySaw", async () => {
    const controller = new AbortController();
    controller.abort();
    const log = jsonlFor("r1", "https://app.example/pending");
    const { exec, artifactsDir } = await buildReal(fakeDriver({ networkLog: () => log }));
    const outcome = await exec.execute(webExecutor.actions.goto("/a"), ctx(controller.signal));
    expect(outcome.status).toBe("timeout");
    expect(outcome.evidence).toEqual([]);
    expect(readFileSync(join(artifactsDir, "web/network.jsonl"), "utf8")).toBe(log);
  });

  it("anAbortWhoseLogCouldNotBeWrittenSaysSoInsteadOfLeavingAnAbsentFile", async () => {
    // Both abort paths are driven because they build the outcome at different
    // call sites (the pre-dispatch return and the raceAbort callback).
    const dir = evidenceDir();
    const blocked = join(dir, "blocked-by-a-file");
    writeFileSync(blocked, "not a directory");
    const log = jsonlFor("r1", "https://app.example/pending");

    const midFlight = new AbortController();
    const { exec } = await buildReal(
      fakeDriver({
        networkLog: () => log,
        goto: async () => {
          midFlight.abort();
          return undefined;
        },
      }),
      {},
      { artifactsDir: blocked },
    );
    const midFlightOutcome = await exec.execute(
      webExecutor.actions.goto("/a"),
      ctx(midFlight.signal),
    );
    expect(midFlightOutcome.status).toBe("timeout");
    expect(
      (midFlightOutcome.diagnostics ?? [])
        .filter((d) => d.code === "attest.web.evidence-write-failed")
        .map((d) => d.detail),
    ).toEqual([{ kind: "network", path: "web/network.jsonl" }]);

    const preDispatch = new AbortController();
    preDispatch.abort();
    const preDispatchOutcome = await exec.execute(
      webExecutor.actions.goto("/b"),
      ctx(preDispatch.signal),
    );
    expect(preDispatchOutcome.status).toBe("timeout");
    expect(
      (preDispatchOutcome.diagnostics ?? [])
        .filter((d) => d.code === "attest.web.evidence-write-failed")
        .map((d) => d.detail),
    ).toEqual([{ kind: "network", path: "web/network.jsonl" }]);
  });

  it("neverHasTwoNetworkLogWritesInFlightAtOnceSoTheFileIsNeverASpliceOfTwoSnapshots", async () => {
    // network.jsonl is the one evidence file written to the same path more than
    // once, by truncate-then-write. An abort during `collectEvidence`'s flush
    // triggers a second flush, and overlapping writes would garble the file.
    // The writer is injected because the claim is about ordering, not bytes.
    const snapshotA = jsonlFor("r1", "https://app.example/first");
    const snapshotB = snapshotA + jsonlFor("r2", "https://app.example/in-flight-at-abort");
    let log = snapshotA;
    const controller = new AbortController();

    const started: string[] = [];
    const completed: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startedWhileTheFirstWriteWasPending = 0;

    const writer: BrowserEvidenceWriter = {
      async write(relPath, payload) {
        if (relPath !== "web/network.jsonl") return "written";
        started.push(String(payload));
        if (started.length === 1) {
          // A newer snapshot exists by the time the abort lands, so the two writes
          // carry different bytes and an interleave would corrupt the file.
          log = snapshotB;
          controller.abort();
          startedWhileTheFirstWriteWasPending = started.length;
          await held;
        }
        completed.push(String(payload));
        return "written";
      },
    };

    const resource = {
      kind: "browser",
      dryRun: false,
      page: fakeDriver({ networkLog: () => log }),
      evidence: writer,
    } as unknown as BrowserSessionResource;
    const exec = await createWebExecutor(
      {} as never,
      createFixedSessionResources({ browser: resource }),
    );

    const settled = exec.execute(webExecutor.actions.goto("/a"), ctx(controller.signal));
    release();
    const outcome = await settled;

    expect(outcome.status).toBe("timeout");
    // Without serialization the abort's flush starts synchronously inside
    // `controller.abort()` and this reads 2.
    expect(startedWhileTheFirstWriteWasPending).toBe(1);
    expect(completed).toEqual([snapshotA, snapshotB]);
  });
});

describe("web executor — real-path cache-decision parity with dry-run", () => {
  it("aThrownActCarriesTheCacheDecisionDiagnosticAgreeingWithRawCacheStatus", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          throw new Error("element detached from DOM");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe("miss");
    expect(decision.promoted).toBe(false);
    expect(outcome.raw.cacheStatus).toBe(decision.status);
  });

  it("aNonThrowingActFailureCarriesTheCacheDecisionDiagnosticToo", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "could not find the field" }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe("miss");
    expect(decision.promoted).toBe(false);
    expect(outcome.raw.cacheStatus).toBe(decision.status);
  });

  it("aFailedGotoCarriesItsBypassDecisionLikeDryRun", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        goto: async () => {
          throw new Error("net::ERR_CONNECTION_REFUSED");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/down"), ctx());
    expect(outcome.status).toBe("failed");
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.status).toBe("bypass");
  });

  it("aFailedThenRetriedActReMissesExactlyAsDryRunDoes", async () => {
    let calls = 0;
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          calls += 1;
          if (calls === 1) throw new Error("element detached from DOM");
          return okActResult();
        },
      }),
    );
    const first = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    const second = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(first.status).toBe("failed");
    expect(second.status).toBe("completed");
    const d2 = detailOf(second.diagnostics, "attest.web.cache-decision", cacheDecisionDetail);
    expect(d2.status).toBe("miss");
    expect(d2.promoted).toBe(true);
  });
});

describe("web executor — a bypass action's cache slug names the action only", () => {
  // Synthetic. The dots would slugify to dashes, past value masking.
  const CODE = "otter.seven.k9x2";
  const TARGET = `/join/${CODE}`;
  const SELECTOR = `[data-code="${CODE}"]`;
  const DESTINATION = "https://app.example/team";

  function expectActionOnlySlug(
    outcome: { diagnostics?: readonly { code: string; message: string; detail?: unknown }[] },
    action: "goto" | "waitFor" | "waitForURL" | "click",
  ): void {
    const cache = outcome.diagnostics?.find((d) => d.code === "attest.web.cache-decision");
    expect(cache?.message).toBe(`web cache bypass for web-${action}`);
    const decision = cacheDecisionDetail.parse(cache?.detail);
    expect(decision.slug).toBe(`web-${action}`);
    expect(decision.action).toBe(action);
    expect(decision.status).toBe("bypass");
    expect(decision.promoted).toBe(false);
  }

  it("simulated goto and waitFor", async () => {
    const exec = await build();
    expectActionOnlySlug(await exec.execute(webExecutor.actions.goto(TARGET), ctx()), "goto");
    expectActionOnlySlug(
      await exec.execute(webExecutor.actions.waitFor({ selector: SELECTOR }), ctx()),
      "waitFor",
    );
  });

  it("real goto, waitFor and waitForURL", async () => {
    const { exec } = await buildReal(
      fakeDriver({ waitForSelector: async () => undefined, evaluate: async () => DESTINATION }),
    );
    expectActionOnlySlug(await exec.execute(webExecutor.actions.goto(TARGET), ctx()), "goto");
    expectActionOnlySlug(
      await exec.execute(webExecutor.actions.waitFor({ selector: SELECTOR }), ctx()),
      "waitFor",
    );
    expectActionOnlySlug(
      await exec.execute(webExecutor.actions.waitForURL(DESTINATION), ctx()),
      "waitForURL",
    );
  });

  it("a goto that throws states the same slug", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        goto: async () => {
          throw new Error("net::ERR_CONNECTION_REFUSED");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto(TARGET), ctx());
    expect(outcome.status).toBe("failed");
    expectActionOnlySlug(outcome, "goto");
  });

  it("a click that throws states the same slug, and its dispatch line still names the selector", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        interact: async () => {
          throw new Error("press failed");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.click(SELECTOR), ctx());
    expect(outcome.status).toBe("failed");
    expectActionOnlySlug(outcome, "click");
    const { effectiveTimeoutMs } = detailOf(
      outcome.diagnostics,
      "attest.web.dispatch",
      dispatchDetail,
    );
    expect(outcome.diagnostics?.find((d) => d.code === "attest.web.dispatch")?.message).toBe(
      `web click → Click ${SELECTOR} (timeout ${effectiveTimeoutMs}ms)`,
    );
  });

  it("the browser gets the whole target; dispatch and label name its path, never its query or fragment", async () => {
    const readable = "/team/team_ab12cd34/settings?tab=members#billing";
    const visited: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        goto: async (url) => {
          visited.push(url);
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto(readable), ctx());
    expect(visited).toEqual([readable]);
    const { effectiveTimeoutMs } = detailOf(
      outcome.diagnostics,
      "attest.web.dispatch",
      dispatchDetail,
    );
    // A query or fragment can hold a capability token, so records cut there.
    expect(outcome.diagnostics?.find((d) => d.code === "attest.web.dispatch")?.message).toBe(
      `web goto → /team/team_ab12cd34/settings?<redacted> (timeout ${effectiveTimeoutMs}ms)`,
    );
    expect(outcome.subAction?.label).toBe("/team/team_ab12cd34/settings?<redacted>");
  });

  it("act and extract keep a slug derived from their key: their cache decision needs it", async () => {
    const exec = await build();
    const act = detailOf(
      (await exec.execute(webExecutor.actions.act("open the menu"), ctx())).diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(act.slug).toMatch(/^web-act-open-the-menu-[0-9a-f]{8}$/);
    const extract = detailOf(
      (await exec.execute(webExecutor.actions.extract("the badge"), ctx())).diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(extract.slug).toMatch(/^web-extract-the-badge-[0-9a-f]{8}$/);
  });
});

describe("sanitizeSettledUrl", () => {
  it("stripsQueryAndFragmentKeepingOriginAndPath", () => {
    expect(sanitizeSettledUrl("https://app.example/a/b?q=1&token=x#frag")).toBe(
      "https://app.example/a/b",
    );
    expect(sanitizeSettledUrl("https://app.example/plain")).toBe("https://app.example/plain");
  });

  it("stripsBasicAuthUserinfoAlongsideQueryAndFragment", () => {
    expect(sanitizeSettledUrl("https://user:pass@app.example/path?q=1#f")).toBe(
      "https://app.example/path",
    );
  });

  it("fallsBackToATextualStripForAnUnparsableUrl", () => {
    expect(sanitizeSettledUrl("not a url?token=x#y")).toBe("not a url");
    expect(sanitizeSettledUrl("")).toBe("");
  });
});

function totals(over: Partial<StagehandTotalsSnapshot> = {}): StagehandTotalsSnapshot {
  return {
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalReasoningTokens: 0,
    totalCachedInputTokens: 0,
    totalInferenceTimeMs: 0,
    ...over,
  };
}

/**
 * One live record that a call moves, read through a fresh copy per read.
 *
 * Deliberately not a scripted sequence of snapshots: a script answers the same
 * numbers however the reads are ordered against the call, so it cannot show
 * that the counters are read around the call.
 */
function sessionCounters(seed: Partial<StagehandTotalsSnapshot> = {}): {
  read: () => StagehandTotalsSnapshot;
  spend: (cost: Partial<StagehandTotalsSnapshot>) => void;
} {
  const live = totals(seed);
  return {
    read: () => ({ ...live }),
    spend: (cost) => {
      for (const [field, amount] of Object.entries(cost)) {
        live[field as keyof StagehandTotalsSnapshot] += amount;
      }
    },
  };
}

const ONE_ACT_COST: Partial<StagehandTotalsSnapshot> = {
  totalPromptTokens: 650,
  totalCompletionTokens: 55,
  totalReasoningTokens: 12,
  totalCachedInputTokens: 400,
  totalInferenceTimeMs: 1_250,
};

/** Drains pending microtasks and immediates. Afterwards only work that is
 *  blocked (on a gate, or on the meter lock) is still pending. */
async function settleQueues(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const USAGE_MODEL = "anthropic/claude-sonnet-5";

describe("web executor LLM usage accounting", () => {
  it("billsEachActTheDeltaOfTheSessionCountersAroundItsOwnCall", async () => {
    // The counters already carry earlier verbs' spend; only the difference taken
    // around this call belongs to it.
    const counters = sessionCounters({
      totalPromptTokens: 1_000,
      totalCompletionTokens: 40,
      totalInferenceTimeMs: 800,
    });
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          counters.spend(ONE_ACT_COST);
          return okActResult();
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.llm).toEqual([
      {
        promptTokens: 650,
        completionTokens: 55,
        reasoningTokens: 12,
        cachedInputTokens: 400,
        inferenceTimeMs: 1_250,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("billsAnExtractTheSameWay", async () => {
    const counters = sessionCounters();
    const { exec } = await buildReal(
      fakeDriver({
        extract: async (query: string) => {
          counters.spend({
            totalPromptTokens: 300,
            totalCompletionTokens: 25,
            totalInferenceTimeMs: 900,
          });
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(webExecutor.actions.extract("the heading"), ctx());
    expect(outcome.llm).toEqual([
      {
        promptTokens: 300,
        completionTokens: 25,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 900,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("recordsAnAllZeroCallRatherThanNoCall: a cache hit is a call that never reached the model", async () => {
    // A plan-cache hit reaches no model, so the counters do not move across the
    // call. The record it still emits distinguishes it from a call that never
    // happened.
    const counters = sessionCounters({ totalPromptTokens: 500 });
    const { exec } = await buildReal(fakeDriver({ metrics: counters.read }), {
      model: USAGE_MODEL,
    });
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.llm).toEqual([
      {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("billsNothingForNavigation: goto reaches no model", async () => {
    // The counters move across this navigation on purpose, so a metered goto
    // would show up as a nonzero record rather than an easily missed zero one.
    const counters = sessionCounters();
    const { exec } = await buildReal(
      fakeDriver({
        goto: async () => {
          counters.spend({ totalPromptTokens: 999 });
          return undefined;
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/checkout"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.llm ?? []).toEqual([]);
  });

  it("billsACallThatThrewAfterTheModelAnswered", async () => {
    const counters = sessionCounters();
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          // The model answered (and was paid) BEFORE the library threw.
          counters.spend({
            totalPromptTokens: 220,
            totalCompletionTokens: 10,
            totalInferenceTimeMs: 700,
          });
          throw new Error("stagehand act blew up after the model responded");
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.llm).toEqual([
      {
        promptTokens: 220,
        completionTokens: 10,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 700,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("billsASuccessFalseActToo: Stagehand's non-throwing failure still spent tokens", async () => {
    const counters = sessionCounters();
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          counters.spend({ totalPromptTokens: 120 });
          return okActResult({ success: false, message: "could not find the field" });
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.llm?.[0]?.promptTokens).toBe(120);
  });

  it("billsWhatWasAlreadySpentWhenTheAbortLandsAfterTheModelWasPaid", async () => {
    // The act ran and was metered, then the signal fires during the post-verb
    // capture, so the abort handler builds the outcome and must carry the bill.
    const controller = new AbortController();
    const counters = sessionCounters();
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          counters.spend({
            totalPromptTokens: 4_000,
            totalCompletionTokens: 60,
            totalInferenceTimeMs: 3_100,
          });
          return okActResult();
        },
        // Fires inside collectEvidence: after the act was metered and before
        // `run()` can attach the bill.
        screenshot: async () => {
          controller.abort();
          return SCREENSHOT_BYTES;
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );
    const outcome = await exec.execute(
      webExecutor.actions.act("click Save"),
      ctx(controller.signal),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.evidence).toEqual([]);
    expect(outcome.llm).toEqual([
      {
        promptTokens: 4_000,
        completionTokens: 60,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 3_100,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("reportsNothingWhenTheDriverExposesNoCounters: zeros mean unmeasured, never invented", async () => {
    const { exec } = await buildReal(fakeDriver(), { model: USAGE_MODEL });
    const outcome = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.llm ?? []).toEqual([]);
  });

  it("refusesRealActAndExtractWhenNoModelIsConfiguredWithoutInvokingDriver", async () => {
    // Enforced in the shared real-browser executor so custom browser backends
    // cannot make unmetered model calls when `model` is omitted.
    const counters = sessionCounters();
    const calls: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        goto: async () => {
          calls.push("goto");
        },
        act: async () => {
          calls.push("act");
          counters.spend({ totalPromptTokens: 400 });
          return okActResult();
        },
        extract: async () => {
          calls.push("extract");
          counters.spend({ totalPromptTokens: 200 });
          return "heading";
        },
        metrics: counters.read,
      }),
      { model: undefined },
    );

    const nav = await exec.execute(webExecutor.actions.goto("/"), ctx());
    expect(nav.status).toBe("completed");

    const actOut = await exec.execute(webExecutor.actions.act("click Save"), ctx());
    expect(actOut.status).toBe("failed");
    expect(actOut.llm ?? []).toEqual([]);
    expect(
      actOut.diagnostics?.some((d) => d.message.includes("requires a configured `model`")),
    ).toBe(true);
    expect(actOut.diagnostics?.some((d) => d.code === "attest.web.llm-failure-hint")).toBe(false);

    const extractOut = await exec.execute(webExecutor.actions.extract("the heading"), ctx());
    expect(extractOut.status).toBe("failed");
    expect(extractOut.llm ?? []).toEqual([]);
    expect(
      extractOut.diagnostics?.some((d) => d.message.includes("requires a configured `model`")),
    ).toBe(true);
    expect(extractOut.diagnostics?.some((d) => d.code === "attest.web.llm-failure-hint")).toBe(
      false,
    );

    expect(calls).toEqual(["goto"]);
  });

  it("reportsNothingOnTheDryRunPath: a simulated run spends nothing and says so with silence", async () => {
    const exec = await build({ model: USAGE_MODEL });
    for (const action of [
      webExecutor.actions.goto("/x"),
      webExecutor.actions.act("click Save"),
      webExecutor.actions.extract("the heading"),
    ]) {
      const outcome = await exec.execute(action, ctx());
      expect(outcome.llm ?? []).toEqual([]);
    }
  });

  it("billsTwoOverlappingDispatchesOnceEach: one cumulative counter, one open window", async () => {
    // The counters are cumulative for the session and nothing serializes
    // dispatch: a driver verb can `Promise.all` two extracts over one Stagehand
    // session. With both windows open, each delta would span both calls' spend.
    const counters = sessionCounters();
    // Held open with a gate rather than a timer, so the overlap is a fact of the
    // schedule and not of the wall clock.
    let openTheFirstExtract: () => void = () => undefined;
    const firstExtractGate = new Promise<void>((resolve) => {
      openTheFirstExtract = resolve;
    });
    const cost = {
      slow: { totalPromptTokens: 1_000, totalCompletionTokens: 200 },
      quick: { totalPromptTokens: 800, totalCompletionTokens: 150 },
    } as const;
    const { exec } = await buildReal(
      fakeDriver({
        extract: async (query: string) => {
          if (query === "the slow one") await firstExtractGate;
          counters.spend(query === "the slow one" ? cost.slow : cost.quick);
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );

    const slow = exec.execute(webExecutor.actions.extract("the slow one"), ctx());
    const quick = exec.execute(webExecutor.actions.extract("the quick one"), ctx());
    // The second dispatch is now either inside the driver (windows overlapping)
    // or parked on the session's meter lock.
    await settleQueues();
    openTheFirstExtract();
    const [slowOutcome, quickOutcome] = await Promise.all([slow, quick]);

    expect(slowOutcome.status).toBe("completed");
    expect(quickOutcome.status).toBe("completed");
    // Not zero either: an all-zero record reads downstream as a plan-cache hit.
    expect(slowOutcome.llm?.map((u) => [u.promptTokens, u.completionTokens])).toEqual([
      [1_000, 200],
    ]);
    expect(quickOutcome.llm?.map((u) => [u.promptTokens, u.completionTokens])).toEqual([
      [800, 150],
    ]);
    const bill = [...(slowOutcome.llm ?? []), ...(quickOutcome.llm ?? [])];
    expect(bill.reduce((sum, u) => sum + u.promptTokens, 0)).toBe(
      counters.read().totalPromptTokens,
    );
    expect(bill.reduce((sum, u) => sum + u.completionTokens, 0)).toBe(
      counters.read().totalCompletionTokens,
    );
  });

  /** Settles `work`, or reports PARKED if it is still pending after `ms`. The
   *  timer is only paid on failure; a wedged meter has no other symptom than
   *  the verb never returning. */
  async function within<T>(work: Promise<T>, ms = 2_000): Promise<T | "PARKED"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const parked = new Promise<"PARKED">((resolve) => {
      timer = setTimeout(() => resolve("PARKED"), ms);
    });
    try {
      return await Promise.race([work, parked]);
    } finally {
      clearTimeout(timer);
    }
  }

  it("releasesTheMeterWhenTheCallHoldingItIsABANDONED: the session outlives the invocation", async () => {
    // Nothing cancels the browser op when an invocation times out, and the
    // session survives for the next invocation. If the meter were released only
    // when the call settles, the abandoned act would hold it and every later
    // metered verb would park until its own invocation timed out.
    const counters = sessionCounters();
    let finishTheAbandonedAct: () => void = () => undefined;
    const abandonedActRuns = new Promise<void>((resolve) => {
      finishTheAbandonedAct = resolve;
    });
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          await abandonedActRuns;
          counters.spend(ONE_ACT_COST); // the ghost spends AFTER the abort
          return okActResult();
        },
        extract: async (query: string) => {
          counters.spend({ totalPromptTokens: 300, totalCompletionTokens: 25 });
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );

    const invocation = new AbortController();
    const abandoned = exec.execute(webExecutor.actions.act("click Save"), ctx(invocation.signal));
    await settleQueues(); // the act is in flight, holding the meter
    invocation.abort();
    expect((await abandoned).status).toBe("timeout");

    const next = await within(exec.execute(webExecutor.actions.extract("the heading"), ctx()));
    expect(next).not.toBe("PARKED");
    expect(next === "PARKED" ? undefined : next.status).toBe("completed");
    // It bills nothing: the abandoned act is still spending into the same
    // counters, so a delta taken across this window would include its tokens.
    expect(next === "PARKED" ? undefined : (next.llm ?? [])).toEqual([]);

    finishTheAbandonedAct();
    await settleQueues();
    const after = await within(exec.execute(webExecutor.actions.extract("the total"), ctx()));
    expect(after === "PARKED" ? undefined : (after.llm ?? [])).toEqual([
      {
        promptTokens: 300,
        completionTokens: 25,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("neverStartsAModelCallForAnInvocationThatAbortedWhileTheVerbWasQUEUED", async () => {
    // The abort lands while a second verb waits for the meter. Starting its model
    // call now would spend tokens on a result nobody reads and hold the lock.
    const counters = sessionCounters();
    let openTheFirstExtract: () => void = () => undefined;
    const firstExtractGate = new Promise<void>((resolve) => {
      openTheFirstExtract = resolve;
    });
    const asked: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        extract: async (query: string) => {
          asked.push(query);
          if (query === "the gated one") await firstExtractGate;
          counters.spend({ totalPromptTokens: 100 });
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );

    // Two dispatches of one invocation, so both share its signal.
    const invocation = new AbortController();
    const gated = exec.execute(
      webExecutor.actions.extract("the gated one"),
      ctx(invocation.signal),
    );
    const queued = exec.execute(
      webExecutor.actions.extract("the queued one"),
      ctx(invocation.signal),
    );
    await settleQueues();
    expect(asked).toEqual(["the gated one"]); // the second is on the meter

    invocation.abort();
    expect((await within(queued)) === "PARKED").toBe(false);
    openTheFirstExtract();
    expect((await within(gated)) === "PARKED").toBe(false);
    await settleQueues();
    expect(asked).toEqual(["the gated one"]);

    const next = await within(exec.execute(webExecutor.actions.extract("the next one"), ctx()));
    expect(next === "PARKED" ? undefined : next.status).toBe("completed");
    expect(next === "PARKED" ? undefined : (next.llm ?? []).map((u) => u.promptTokens)).toEqual([
      100,
    ]);
  });

  /** {@link sessionCounters} whose reads throw at the given 1-based indexes. */
  function flakyCounters(failOnReads: number[]): ReturnType<typeof sessionCounters> {
    const counters = sessionCounters();
    let reads = 0;
    return {
      ...counters,
      read: () => {
        reads += 1;
        if (failOnReads.includes(reads)) throw new Error("session metrics unavailable");
        return counters.read();
      },
    };
  }

  it("releasesTheMeterWhenTheBEFORECounterReadThrows: the call is unmeasured, not a wedge", async () => {
    // The `before` snapshot is taken after the meter lock is acquired; a throw
    // escaping there would strand the lock for the rest of the session.
    const counters = flakyCounters([1]); // verb 1's `before` read
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          counters.spend(ONE_ACT_COST);
          return okActResult();
        },
        extract: async (query: string) => {
          counters.spend({ totalPromptTokens: 300, totalCompletionTokens: 25 });
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );

    const unmeasured = await within(exec.execute(webExecutor.actions.act("click Save"), ctx()));
    expect(unmeasured === "PARKED" ? undefined : unmeasured.status).toBe("completed");
    expect(unmeasured === "PARKED" ? undefined : (unmeasured.llm ?? [])).toEqual([]);

    const next = await within(exec.execute(webExecutor.actions.extract("the heading"), ctx()));
    expect(next === "PARKED" ? undefined : next.status).toBe("completed");
    expect(next === "PARKED" ? undefined : (next.llm ?? [])).toEqual([
      {
        promptTokens: 300,
        completionTokens: 25,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        model: USAGE_MODEL,
      },
    ]);
  });

  it("releasesTheMeterWhenTheAFTERCounterReadThrows: the close path still releases", async () => {
    // `close` marks itself done before reading `after`, so a throw there would
    // skip the release with no second chance.
    const counters = flakyCounters([2]); // verb 1's `after` read
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => {
          counters.spend(ONE_ACT_COST);
          return okActResult();
        },
        extract: async (query: string) => {
          counters.spend({ totalPromptTokens: 300, totalCompletionTokens: 25 });
          return { query, data: { real: true } };
        },
        metrics: counters.read,
      }),
      { model: USAGE_MODEL },
    );

    const unmeasured = await within(exec.execute(webExecutor.actions.act("click Save"), ctx()));
    expect(unmeasured === "PARKED" ? undefined : unmeasured.status).toBe("completed");
    expect(unmeasured === "PARKED" ? undefined : (unmeasured.llm ?? [])).toEqual([]);

    const next = await within(exec.execute(webExecutor.actions.extract("the heading"), ctx()));
    expect(next === "PARKED" ? undefined : next.status).toBe("completed");
    expect(next === "PARKED" ? undefined : (next.llm ?? [])).toEqual([
      {
        promptTokens: 300,
        completionTokens: 25,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        model: USAGE_MODEL,
      },
    ]);
  });
});

describe("llmUsageDelta", () => {
  it("clampsABackwardsCounterToZeroInsteadOfSubtractingFromAnotherCallsSpend", () => {
    // A decrease means the two reads came from different sessions or a mid-call
    // reset; a negative delta would corrupt every rollup summing it.
    const usage = llmUsageDelta(
      totals({ totalPromptTokens: 900, totalInferenceTimeMs: 5_000 }),
      totals({ totalPromptTokens: 100, totalInferenceTimeMs: 10 }),
      USAGE_MODEL,
    );
    expect(usage.promptTokens).toBe(0);
    expect(usage.inferenceTimeMs).toBe(0);
  });

  it("roundsFractionalTokenDeltasSoTheEnvelopeContractStillParses", () => {
    // The envelope types token counts as integers. Inference time keeps its
    // fractional milliseconds.
    const usage = llmUsageDelta(
      totals(),
      totals({ totalPromptTokens: 10.4, totalInferenceTimeMs: 12.5 }),
      USAGE_MODEL,
    );
    expect(usage.promptTokens).toBe(10);
    expect(usage.inferenceTimeMs).toBe(12.5);
  });
});

describe("web executor — sub-action detail", () => {
  it("dryRunActCarriesTheAuthoredLabelThePromptAndTheCacheStatus", async () => {
    const exec = await build();
    const outcome = await exec.execute(
      webExecutor.actions.act({
        instruction: "fill the email",
        label: "Fill the email address field",
      }),
      ctx(),
    );
    expect(outcome.subAction).toEqual({
      label: "Fill the email address field",
      cacheStatus: "miss",
      llm: { prompt: "fill the email" },
    });
  });

  it("dryRunGotoCarriesNoLlmBlock: its absence is the not-LLM-driven marker", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.goto("/dash"), ctx());
    expect(outcome.subAction).toEqual({ label: "/dash", cacheStatus: "bypass" });
  });

  it("realActRecordsTheResolvedPlanWithVariableValuesRedactedToPlaceholders", async () => {
    const driver = fakeDriver({
      act: async () =>
        okActResult({
          actionDescription: "textbox: Work email",
          actions: [
            {
              selector: "xpath=/html[1]/body[1]/div[1]/form[1]/input[1]",
              description: "Work email",
              method: "fill",
              arguments: ["person-a@example.com"],
            },
          ],
        }),
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.act({
        instruction: "Fill the email address field with %email%",
        variables: { email: "person-a@example.com" },
        label: "Fill the email address field",
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.label).toBe("Fill the email address field");
    expect(outcome.subAction?.cacheStatus).toBe("miss");
    expect(outcome.subAction?.llm).toEqual({
      prompt: "Fill the email address field with %email%",
      actionDescription: "textbox: Work email",
      actions: [
        {
          method: "fill",
          arguments: ["%email%"],
          selector: "xpath=/html[1]/body[1]/div[1]/form[1]/input[1]",
          description: "Work email",
        },
      ],
    });
  });

  it("aFailedRealActStillCarriesItsResolvedPlanAndFailureMessage", async () => {
    const driver = fakeDriver({
      act: async () =>
        okActResult({
          success: false,
          message: "the field did not populate",
          actionDescription: "textbox: Work email",
        }),
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.act("fill the email"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toBe("the field did not populate");
    expect(outcome.subAction?.llm?.actionDescription).toBe("textbox: Work email");
  });
});

describe("web executor — stable navigation", () => {
  it("retriesOnceWhenGotoThrowsANetworkChangedShape", async () => {
    let calls = 0;
    const driver = fakeDriver({
      goto: async () => {
        calls += 1;
        if (calls === 1) throw new Error("net::ERR_NETWORK_CHANGED at https://app.example/");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(2);
  });

  it("aNonNetworkChangedThrowStillFailsWithoutARetry", async () => {
    let calls = 0;
    const driver = fakeDriver({
      goto: async () => {
        calls += 1;
        throw new Error("net::ERR_NAME_NOT_RESOLVED");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("failed");
    expect(calls).toBe(1);
  });

  it("retriesOnceWhenNavigationLandsOnChromiumsSyntheticErrorPage", async () => {
    let calls = 0;
    const driver = fakeDriver({
      goto: async () => {
        calls += 1;
      },
      // The first landing is chrome-error://; the retry lands the real page.
      urlOf: () => (calls <= 1 ? "chrome-error://chromewebdata/" : "https://app.example/landed"),
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(2);
    expect((outcome.raw as WebGotoRaw).url).toBe("https://app.example/landed");
  });

  it("stillChromeErrorAfterTheRetryFailsWithAClearMessage", async () => {
    const driver = fakeDriver({ urlOf: () => "chrome-error://chromewebdata/" });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("synthetic error page twice");
  });

  it("namesTheErrorChromiumPrintedOnItsErrorPage_andSaysWhatACertificateRefusalMeans", async () => {
    // A failed navigation lands on chrome-error:// without throwing, so the
    // page's own text is the only place the reason survives.
    const failure = async (printed: unknown) => {
      const driver = fakeDriver({
        urlOf: () => "chrome-error://chromewebdata/",
        evaluate: async () => printed,
      });
      const { exec } = await buildReal(driver);
      const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
      expect(outcome.status).toBe("failed");
      return (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed")
        ?.message;
    };
    const cert = await failure("ERR_CERT_AUTHORITY_INVALID");
    expect(cert).toContain("net::ERR_CERT_AUTHORITY_INVALID");
    expect(cert).toContain("the browser refuses the connection that would carry a bound secret");
    expect(cert).not.toContain("ERR_NETWORK_CHANGED");
    const dns = await failure("ERR_NAME_NOT_RESOLVED");
    expect(dns).toContain("(net::ERR_NAME_NOT_RESOLVED)");
    expect(dns).not.toContain("secret");
    for (const printed of ["", "<b>ERR_x</b> injected text", 42, null]) {
      const unread = await failure(printed);
      expect(unread).toContain("the residual net::ERR_NETWORK_CHANGED shape");
      expect(unread).not.toContain("injected");
    }
  });

  it("quiescesOnNetworkidleAndSwallowsItsTimeoutAsARoutineNoOp", async () => {
    const states: string[] = [];
    const driver = fakeDriver({
      waitForLoadState: async (state) => {
        states.push(state);
        // An always-live app never reaches idle, so the wait times out.
        throw new Error("Timeout 5000ms exceeded waiting for networkidle");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("completed");
    expect(states).toEqual(["networkidle"]);
    // The swallowed timeout is reported, so a spent cap never just looks slow.
    const reported = (outcome.diagnostics ?? []).filter((d) => d.code === WEB_GOTO_UNSETTLED);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ severity: "info" });
    expect(
      z
        .strictObject({
          waitedMs: z.number().int().nonnegative(),
          capMs: z.number().int().positive(),
          capped: z.array(z.string()),
        })
        .parse((reported[0] as { detail?: unknown }).detail).capped,
    ).toEqual([]);
  });

  it("reportsNothingWhenTheNetworkidleWaitEndsInTime", async () => {
    const { exec } = await buildReal(fakeDriver({ waitForLoadState: async () => undefined }));
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect((outcome.diagnostics ?? []).filter((d) => d.code === WEB_GOTO_UNSETTLED)).toEqual([]);
  });

  it("neverWaitsOnTheBrowsersNetworkidleWhenTheSessionHasItsOwnNetworkClock", async () => {
    // Chromium signals `networkIdle` at most once per document and never for a
    // page that fetches after load, so that wait would spend its whole cap.
    const states: string[] = [];
    const asked: (number | undefined)[] = [];
    const before = Date.now();
    const { exec } = await buildReal(
      fakeDriver({
        waitForLoadState: async (state) => {
          states.push(state);
          throw new Error("Timeout 5000ms exceeded waiting for networkidle");
        },
        networkQuietMs: (since?: number) => {
          asked.push(since);
          return 1_000;
        },
        // Every capture expression gets a settled page for an answer.
        capture: async () => JSON.stringify({ ready: true, busy: 0, animating: 0 }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("https://app.example/"), ctx());
    expect(outcome.status).toBe("completed");
    expect(states).toEqual([]);
    expect((outcome.diagnostics ?? []).filter((d) => d.code === WEB_GOTO_UNSETTLED)).toEqual([]);
    // The settle asks about requests since this action began, not since ever.
    expect(asked.length).toBeGreaterThan(0);
    for (const since of asked) {
      expect(since).toBeGreaterThanOrEqual(before);
      expect(since).toBeLessThanOrEqual(Date.now());
    }
  });
});

describe("web executor — a wedged browser cannot eat the invocation budget", () => {
  it("aScreenshotThatNeverSettlesIsAbandonedAsANamedWarningInsteadOfHangingTheVerb", async () => {
    vi.useFakeTimers();
    try {
      // page.screenshot() can hang on a main frame with an uncommitted navigation
      // until the invocation timeout, whose abort path emits no evidence.
      const { exec } = await buildReal(
        // A capture that never settles — exactly what a wedged renderer does.
        fakeDriver({ screenshot: () => new Promise<Buffer>(() => {}) }),
      );
      let settled = false;
      const pending = exec.execute(webExecutor.actions.goto("/home"), ctx());
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      const downgrade = (outcome.diagnostics ?? []).find(
        (d) => d.code === WEB_EVIDENCE_WRITE_FAILED,
      );
      expect(downgrade?.message).toContain("timed out");
      expect((outcome.evidence ?? []).some((r) => r.kind === "screenshot")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("web executor — waitFor action", () => {
  const DOCUMENT_REPLACED = "-32000 Inspected target navigated or closed";

  it("constructorRefusesAWaitWithNoCondition", () => {
    expect(() => webExecutor.actions.waitFor({})).toThrow(
      /at least one of selector, textContains, hydrated, or gone/,
    );
  });

  it("dryRunWaitForIsDeterministicAndCarriesNoLlmBlock", async () => {
    const exec = await build();
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ selector: "#task-input", label: "Wait for the task input" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({
      satisfied: true,
      waitedMs: 0,
      selector: "#task-input",
      textContains: null,
      hydrated: null,
      gone: null,
    });
    expect(outcome.subAction).toEqual({
      label: "Wait for the task input",
      cacheStatus: "bypass",
    });
    const decision = detailOf(
      outcome.diagnostics,
      "attest.web.cache-decision",
      cacheDecisionDetail,
    );
    expect(decision.action).toBe("waitFor");
    expect(decision.status).toBe("bypass");
  });

  it("realSelectorWaitDelegatesToTheDriversWaitForSelector", async () => {
    const waited: string[] = [];
    let receivedPage: unknown;
    const driver = fakeDriver({
      waitForSelector: async function (this: unknown, selector) {
        waited.push(selector);
        receivedPage = this;
        // Understudy's method resolves void. Completion, even with an undefined
        // value, satisfies the selector condition; only a rejection does not.
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ selector: "[data-testid='new-task']" }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
    expect(waited).toEqual(["[data-testid='new-task']"]);
    expect(receivedPage).toBe(driver.page);
  });

  it("selectorWaitReAsksTheReplacementDocumentAfterAnOrdinaryNavigation", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      let attempts = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async (_selector, options) => {
            timeouts.push(options?.timeout ?? -1);
            attempts += 1;
            if (attempts === 1) throw new Error(DOCUMENT_REPLACED);
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#ack[data-sha256]", timeoutMs: 1_000 }),
        ctx(),
      );

      await vi.advanceTimersByTimeAsync(250);
      const outcome = await pending;

      expect(outcome.status).toBe("completed");
      expect(webWaitForRawSchema.parse(outcome.raw).satisfied).toBe(true);
      expect(timeouts).toEqual([1_000, 750]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("selectorWaitSurvivesSeveralDocumentReplacementsWithoutRenewingItsDeadline", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      let attempts = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async (_selector, options) => {
            timeouts.push(options?.timeout ?? -1);
            attempts += 1;
            if (attempts < 3) throw new Error(DOCUMENT_REPLACED);
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#ack[data-sha256]", timeoutMs: 1_000 }),
        ctx(),
      );

      await vi.advanceTimersByTimeAsync(500);
      const outcome = await pending;

      expect(outcome.status).toBe("completed");
      expect(timeouts).toEqual([1_000, 750, 500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("selectorNavigationRetriesRunOutTheOriginalDeadlineWhenNoReplacementShowsTheNode", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async (_selector, options) => {
            timeouts.push(options?.timeout ?? -1);
            throw new Error(DOCUMENT_REPLACED);
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#never-appears", timeoutMs: 1_000 }),
        ctx(),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await pending;

      expect(outcome.status).toBe("timeout");
      const raw = webWaitForRawSchema.parse(outcome.raw);
      expect(raw.satisfied).toBe(false);
      expect(raw.waitedMs).toBe(1_000);
      expect(timeouts).toEqual([1_000, 750, 500, 250]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("anAmbiguousNavigationReplyThatBecomesATargetClosureFailsInsteadOfCompleting", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error(DOCUMENT_REPLACED);
            // This is Stagehand's concrete detached-target error, not a
            // document replacement. Its lowercase wording must propagate.
            throw new Error("target closed before CDP response (sessionId=s, targetId=t)");
          },
        }),
      );
      const pending = exec.execute(webExecutor.actions.waitFor({ selector: "#ack" }), ctx());

      await vi.advanceTimersByTimeAsync(250);
      const outcome = await pending;

      expect(outcome.status).toBe("failed");
      expect(attempts).toBe(2);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
      expect(err?.message).toContain("target closed before CDP response");
    } finally {
      vi.useRealTimers();
    }
  });

  it("anExplicitClosedTargetAndAnUnrelatedSelectorFaultPropagateWithoutRetrying", async () => {
    for (const message of [
      "target closed before CDP send (sessionId=s, targetId=t)",
      "SyntaxError: Failed to execute 'querySelector': '[' is not a valid selector",
      "-32000 Protocol error: unexpected renderer fault",
    ]) {
      let attempts = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async () => {
            attempts += 1;
            throw new Error(message);
          },
        }),
      );
      const outcome = await exec.execute(webExecutor.actions.waitFor({ selector: "#ack" }), ctx());

      expect(outcome.status).toBe("failed");
      expect(attempts).toBe(1);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
      expect(err?.message).toContain(message);
    }
  });

  it("anAbortDuringSelectorRecoveryDoesNotReissueTheSelectorOrStartLaterWaitHalves", async () => {
    vi.useFakeTimers();
    try {
      let selectorAttempts = 0;
      let evaluateAttempts = 0;
      const controller = new AbortController();
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async () => {
            selectorAttempts += 1;
            throw new Error(DOCUMENT_REPLACED);
          },
          evaluate: async () => {
            evaluateAttempts += 1;
            return true;
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#ack", hydrated: "#ack", timeoutMs: 1_000 }),
        ctx(controller.signal),
      );

      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      const outcome = await pending;
      await vi.advanceTimersByTimeAsync(1_000);

      expect(outcome.status).toBe("timeout");
      expect(selectorAttempts).toBe(1);
      expect(evaluateAttempts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("anAbortWhileTheSelectorIsInFlightIgnoresItsLateSuccessAndNeverRunsLaterHalves", async () => {
    let releaseSelector: (() => void) | undefined;
    let notifySelectorEntered: (() => void) | undefined;
    const selectorEntered = new Promise<void>((resolve) => {
      notifySelectorEntered = resolve;
    });
    let contentReads = 0;
    let evaluateCalls = 0;
    const controller = new AbortController();
    const { exec } = await buildReal(
      fakeDriver({
        waitForSelector: () => {
          if (notifySelectorEntered === undefined) throw new Error("selector entry was not armed");
          notifySelectorEntered();
          return new Promise<void>((resolve) => {
            releaseSelector = resolve;
          });
        },
        content: async () => {
          contentReads += 1;
          return "<html><body>receipt</body></html>";
        },
        evaluate: async () => {
          evaluateCalls += 1;
          return true;
        },
      }),
    );
    const pending = exec.execute(
      webExecutor.actions.waitFor({
        selector: "#ack",
        textContains: "receipt",
        hydrated: "#ack",
        gone: "#outgoing-card",
      }),
      ctx(controller.signal),
    );

    await selectorEntered;
    controller.abort();
    const outcome = await pending;
    if (releaseSelector === undefined) throw new Error("selector never began its in-flight wait");
    releaseSelector();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(outcome.status).toBe("timeout");
    expect(contentReads).toBe(0);
    expect(evaluateCalls).toBe(0);
  });

  it("aReplacementDocumentThatNeverGetsTheSelectorUsesTheRemainingOriginalBudget", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      let attempts = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async (_selector, options) => {
            timeouts.push(options?.timeout ?? -1);
            attempts += 1;
            if (attempts === 1) throw new Error(DOCUMENT_REPLACED);
            // The replacement committed, but the node never appeared. The
            // outer deadline must win even if the driver's inner wait wedges.
            return new Promise<void>(() => undefined);
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#never-appears", timeoutMs: 1_000 }),
        ctx(),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await pending;

      expect(outcome.status).toBe("timeout");
      expect(webWaitForRawSchema.parse(outcome.raw)).toMatchObject({
        satisfied: false,
        waitedMs: 1_000,
        selector: "#never-appears",
      });
      expect(timeouts).toEqual([1_000, 750]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("navigationRecoveryKeepsSelectorTextHydrationAndGoneUnderTheOneOriginalBudget", async () => {
    vi.useFakeTimers();
    try {
      const selectorTimeouts: number[] = [];
      const expressions: string[] = [];
      let selectorAttempts = 0;
      let contentReads = 0;
      const { exec } = await buildReal(
        fakeDriver({
          waitForSelector: async (_selector, options) => {
            selectorTimeouts.push(options?.timeout ?? -1);
            selectorAttempts += 1;
            if (selectorAttempts === 1) throw new Error(DOCUMENT_REPLACED);
          },
          content: async () => {
            contentReads += 1;
            return "<html><body>receipt</body></html>";
          },
          evaluate: async (expression) => {
            expressions.push(expression);
            // The new document has the handlers, but still shows the outgoing
            // card: every named half ran after recovery and shares its budget.
            return expression.includes("__reactProps$") || expression.includes("outerHTML");
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({
          selector: "#ack",
          textContains: "receipt",
          hydrated: "#ack",
          gone: "#outgoing-card",
          timeoutMs: 1_000,
        }),
        ctx(),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await pending;

      expect(outcome.status).toBe("timeout");
      expect(webWaitForRawSchema.parse(outcome.raw).waitedMs).toBe(1_000);
      expect(selectorTimeouts).toEqual([1_000, 750]);
      // The text is searched where it lives, never shipped across to be read here.
      expect(contentReads).toBe(0);
      expect(expressions.some((expression) => expression.includes('includes("receipt")'))).toBe(
        true,
      );
      expect(expressions.some((expression) => expression.includes("__reactProps$"))).toBe(true);
      expect(expressions.some((expression) => expression.includes("querySelectorAll"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("anUnmetSelectorWaitIsAPerActionTimeoutWithFailureEvidence", async () => {
    const driver = fakeDriver({
      waitForSelector: async () => {
        throw new Error("Timeout 500ms exceeded waiting for selector");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ selector: "#never-appears", timeoutMs: 500 }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
    expect(err?.message).toContain("#never-appears");
    expect((outcome.evidence ?? []).some((r) => r.kind === "screenshot")).toBe(true);
    expect(outcome.subAction?.failureMessage).toContain("did not observe");
  });

  it("textContainsPollsTheSerializedDomUntilTheNeedleAppears", async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      const driver = fakeDriver({
        content: async () => {
          reads += 1;
          return reads < 2
            ? "<html><body></body></html>"
            : "<html><body>Buy oat milk</body></html>";
        },
      });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({ textContains: "Buy oat milk", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(reads).toBe(2);
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requiresBOTHHalvesWhenTheWaitNamesASelectorAndATextContains", async () => {
    vi.useFakeTimers();
    try {
      const driver = fakeDriver({
        waitForSelector: async () => true,
        content: async () => "<html><body>nothing here</body></html>",
      });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({
          selector: "#present",
          textContains: "never appears",
          // More than one WAIT_POLL_INTERVAL_MS (250ms), so the text half polls at
          // least once before the deadline; a shorter budget would pass without
          // polling.
          timeoutMs: 300,
        }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("#present");
      expect(err?.message).toContain("never appears");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aSelectorWaitAgainstADriverWithoutWaitForSelectorFailsStructurally", async () => {
    const driver = fakeDriver(); // no waitForSelector — the default double
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(webExecutor.actions.waitFor({ selector: "#x" }), ctx());
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("cannot wait on selectors");
  });
});

/** A fake `evaluate` that answers in-page predicates from a script and
 *  records each expression. The last entry repeats. */
function scriptedEvaluate<T>(script: Array<T | Error | (() => T | Promise<T>)>) {
  const expressions: string[] = [];
  const evaluate = async (expression: string): Promise<unknown> => {
    // The page-facts read and the screenshot-hygiene reads below are not wait
    // polls: they neither consume the script nor count as an ask.
    if (expression === PAGE_FACTS_EXPRESSION) return undefined;
    if (expression.startsWith(CAPTURE_EXPRESSION_MARKER)) return undefined;
    expressions.push(expression);
    const next = script.length > 1 ? script.shift() : script[0];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? (next as () => T | Promise<T>)() : next;
  };
  return { evaluate, expressions };
}

const DESTROYED_CONTEXT = "Execution context was destroyed, most likely because of a navigation.";

describe("web executor — waitFor hydrated condition", () => {
  it("hydratedAloneIsAValidConditionThatSerializesAsItsOwnPayloadHalf", () => {
    const action = webExecutor.actions.waitFor({ hydrated: "#submit" });
    expect(action.payload).toEqual({
      selector: null,
      textContains: null,
      hydrated: "#submit",
      gone: null,
      timeoutMs: null,
      label: null,
    });
    expect(
      webExecutor.actions.waitFor({
        selector: "form",
        textContains: "Sign in",
        hydrated: "#submit",
        timeoutMs: 1_000,
        label: "Wait for the form to hydrate",
      }).payload,
    ).toEqual({
      selector: "form",
      textContains: "Sign in",
      hydrated: "#submit",
      gone: null,
      timeoutMs: 1_000,
      label: "Wait for the form to hydrate",
    });
    expect(JSON.parse(JSON.stringify(action.payload))).toEqual(action.payload);
  });

  it("dryRunSatisfiesAHydratedWaitImmediatelyWithASubActionRowNamingTheCondition", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.waitFor({ hydrated: "#submit" }), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({
      satisfied: true,
      waitedMs: 0,
      selector: null,
      textContains: null,
      hydrated: "#submit",
      gone: null,
    });
    expect(outcome.subAction).toEqual({ label: "#submit", cacheStatus: "bypass" });
    const dispatch = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.dispatch");
    expect(dispatch?.message).toContain("waitFor → #submit");
  });

  it("realHydratedWaitPollsTheDriversEvaluateUntilTheReactPropsExpandoAppears", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([false, true]);
      const driver = fakeDriver({ evaluate });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({ hydrated: "#submit", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect((outcome.raw as WebWaitForRaw).hydrated).toBe("#submit");
      expect(expressions).toHaveLength(2);
      expect(expressions[0]).toContain(JSON.stringify("#submit"));
      expect(expressions[0]).toContain("__reactProps$");
    } finally {
      vi.useRealTimers();
    }
  });

  it("theInPagePredicateMatchesOnlyAnElementCarryingReactsOwnPropsKey", async () => {
    // Runs the exact expression the executor ships to the browser against a
    // stub `document`, so the predicate itself is pinned, not only the polling.
    const { evaluate, expressions } = scriptedEvaluate([true]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    await exec.execute(webExecutor.actions.waitFor({ hydrated: "#submit" }), ctx());
    const predicate = new Function("document", `return ${expressions[0]}`) as (
      document: unknown,
    ) => boolean;
    const withElement = (el: object | null) => ({ querySelector: () => el });
    expect(predicate(withElement(null))).toBe(false);
    expect(predicate(withElement({ id: "submit", onclick: null }))).toBe(false);
    expect(predicate(withElement({ id: "submit", __reactProps$k3xq2: { onClick: 1 } }))).toBe(true);
    // React assigns the expando on the node itself; an inherited key is not
    // evidence that this element's handlers are bound.
    expect(predicate(withElement(Object.create({ __reactProps$k3xq2: {} })))).toBe(false);
  });

  it("anUnmetHydratedWaitIsAPerActionTimeoutThatHonoursTimeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([false]);
      const driver = fakeDriver({ evaluate });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        // Several 100ms poll intervals, so the wait polls more than once and stops
        // at its own budget, not the 30s default.
        webExecutor.actions.waitFor({ hydrated: "#never-hydrates", timeoutMs: 350 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      expect(expressions.length).toBeGreaterThanOrEqual(2);
      // The budget is read off the executor's own `waitedMs`, not a wall clock
      // around the call: the clock also counts evidence capture, and an upper
      // bound on it fails on a loaded CI box. A floor on `waitedMs` cannot.
      expect((outcome.raw as WebWaitForRaw).waitedMs).toBeGreaterThanOrEqual(300);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("within 350ms");
      expect(err?.message).toContain("hydrated #never-hydrates");
      expect(err?.message).toContain("native control");
      expect(outcome.subAction?.failureMessage).toContain("hydrated #never-hydrates");
      expect((outcome.evidence ?? []).some((r) => r.kind === "screenshot")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aNavigationMidPollReAsksTheNewDocumentAndResolvesOnlyWhenItShowsTheHandlersBound", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([new Error(DESTROYED_CONTEXT), true]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ hydrated: "#submit", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect(expressions).toHaveLength(2);
      expect((outcome.diagnostics ?? []).some((d) => d.code === "attest.web.timeout")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aNavigationOntoAPageThatNeverHydratesIsATimeoutNotAGreenRow", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([new Error(DESTROYED_CONTEXT)]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ hydrated: "#submit", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      expect(expressions.length).toBeGreaterThanOrEqual(2);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("hydrated #submit");
      expect((outcome.evidence ?? []).some((r) => r.kind === "screenshot")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aMainWorldNotReadyRejectionIsReAskedWithinTheBudgetNotReportedAsAFault", async () => {
    vi.useFakeTimers();
    try {
      // Understudy's wording when the new document committed but its main-world
      // context was not announced in time. It is transient, so the poll asks again.
      const { evaluate, expressions } = scriptedEvaluate([
        new Error("main world not ready for frame 7A3F0C2E1B9D4E6F"),
        true,
      ]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ hydrated: "#submit", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect(expressions).toHaveLength(2);
      expect((outcome.diagnostics ?? []).some((d) => d.code === "attest.web.action-failed")).toBe(
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("anyOtherEvaluateFaultIsAFailureNotAQuietCompletion", async () => {
    // A dead target is a real fault to report, not a navigation to re-ask
    // through.
    const { evaluate } = scriptedEvaluate([new Error("Protocol error: Target closed")]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const outcome = await exec.execute(webExecutor.actions.waitFor({ hydrated: "#submit" }), ctx());
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("Target closed");
  });

  it("aHydratedWaitAgainstADriverWithoutEvaluateFailsStructurally", async () => {
    const { exec } = await buildReal(fakeDriver()); // no evaluate — the default double
    const outcome = await exec.execute(webExecutor.actions.waitFor({ hydrated: "#submit" }), ctx());
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("cannot wait on hydration");
  });

  it("hydratedCombinesWithSelectorUnderTheOneDeadlineAndTheMessageNamesBoth", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate } = scriptedEvaluate([false]);
      const driver = fakeDriver({ waitForSelector: async () => true, evaluate });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "form", hydrated: "#submit", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("selector form");
      expect(err?.message).toContain("hydrated #submit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydratedCombinesWithTextContainsAndIsStillAskedOnceTheTextIsPresent", async () => {
    vi.useFakeTimers();
    try {
      // A satisfied text must fall through to the hydrated half, not return
      // satisfied on its own.
      const { evaluate } = scriptedEvaluate([false]);
      const driver = fakeDriver({
        content: async () => "<html><body><button id=submit>Sign in</button></body></html>",
        evaluate,
      });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({
          textContains: "Sign in",
          hydrated: "#submit",
          timeoutMs: 250,
        }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("Sign in");
      expect(err?.message).toContain("hydrated #submit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aHydratedPollFaultAfterTheTextMatchedIsReportedNotSwallowedByAnEarlyReturn", async () => {
    // A fault raised by the hydrated poll can only surface if that poll ran
    // after the text matched.
    const driver = fakeDriver({
      content: async () => "<html><body><button id=submit>Sign in</button></body></html>",
      evaluate: async () => {
        throw new Error("Target closed");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ textContains: "Sign in", hydrated: "#submit", timeoutMs: 250 }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("Target closed");
  });

  it("textContainsPlusHydratedCompletesOnlyAfterBothHalvesHold", async () => {
    const { evaluate } = scriptedEvaluate([true]);
    const driver = fakeDriver({
      content: async () => "<html><body><button id=submit>Sign in</button></body></html>",
      evaluate,
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ textContains: "Sign in", hydrated: "#submit", timeoutMs: 250 }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
  });

  it("aWirePayloadAuthoredBeforeHydratedExistedStillWaitsOnItsSelectorOnly", async () => {
    // Hand-built payloads may omit the `hydrated`/`gone` keys. Absent must read
    // as "not asked for".
    const { evaluate, expressions } = scriptedEvaluate([false]);
    const driver = fakeDriver({ waitForSelector: async () => true, evaluate });
    const { exec } = await buildReal(driver);
    const legacy = {
      executor: "web",
      kind: "waitFor",
      payload: { selector: "#the-input", textContains: null, timeoutMs: null, label: null },
    } as unknown as WebWaitForAction;
    const outcome = await exec.execute(legacy, ctx());
    expect(outcome.status).toBe("completed");
    expect((outcome.raw as WebWaitForRaw).hydrated).toBeNull();
    expect((outcome.raw as WebWaitForRaw).gone).toBeNull();
    expect(expressions).toHaveLength(0);
  });

  it("aHandBuiltPayloadOmittingSelectorAndTextContainsWaitsOnItsHydratedHalfOnly", async () => {
    // `undefined` is not `null`: an un-normalized selector would reach
    // `waitForSelector(undefined)`, a wait that can never be satisfied.
    const selectorsWaitedOn: string[] = [];
    const { evaluate } = scriptedEvaluate([true]);
    const driver = fakeDriver({
      waitForSelector: async (selector) => {
        selectorsWaitedOn.push(selector);
        return true;
      },
      evaluate,
    });
    const { exec } = await buildReal(driver);
    const hydratedOnly = {
      executor: "web",
      kind: "waitFor",
      payload: { hydrated: "#submit", timeoutMs: null, label: null },
    } as unknown as WebWaitForAction;
    const outcome = await exec.execute(hydratedOnly, ctx());
    expect(outcome.status).toBe("completed");
    expect(selectorsWaitedOn).toEqual([]);
    expect((outcome.raw as WebWaitForRaw).selector).toBeNull();
    expect((outcome.raw as WebWaitForRaw).textContains).toBeNull();
    expect((outcome.raw as WebWaitForRaw).hydrated).toBe("#submit");
  });

  it("aHandBuiltPayloadWithNoConditionAtAllFailsStructurallyInsteadOfWaiting", async () => {
    // Unreachable through the constructor, which refuses; only a hand-built
    // payload gets here. It must fail structurally before touching the page.
    const selectorsWaitedOn: string[] = [];
    const driver = fakeDriver({
      waitForSelector: async (selector) => {
        selectorsWaitedOn.push(selector);
        return true;
      },
    });
    const { exec } = await buildReal(driver);
    const conditionless = {
      executor: "web",
      kind: "waitFor",
      payload: { timeoutMs: 250, label: null },
    } as unknown as WebWaitForAction;
    const outcome = await exec.execute(conditionless, ctx());
    expect(outcome.status).toBe("failed");
    expect(selectorsWaitedOn).toEqual([]);
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("no condition");
  });
});

describe("web executor — waitFor gone condition", () => {
  const CARD = "[data-testid=profile-card]";

  it("goneAloneIsAValidConditionThatSerializesAsItsOwnPayloadHalf", () => {
    const action = webExecutor.actions.waitFor({ gone: CARD });
    expect(action.payload).toEqual({
      selector: null,
      textContains: null,
      hydrated: null,
      gone: CARD,
      timeoutMs: null,
      label: null,
    });
    expect(JSON.parse(JSON.stringify(action.payload))).toEqual(action.payload);
  });

  it("dryRunSatisfiesAGoneWaitImmediatelyWithASubActionRowNamingTheCondition", async () => {
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.waitFor({ gone: CARD }), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({
      satisfied: true,
      waitedMs: 0,
      selector: null,
      textContains: null,
      hydrated: null,
      gone: CARD,
    });
    expect(outcome.subAction).toEqual({ label: CARD, cacheStatus: "bypass" });
    const dispatch = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.dispatch");
    expect(dispatch?.message).toContain(`waitFor → ${CARD}`);
  });

  it("realGoneWaitPollsTheDriversEvaluateUntilNoVisibleMatchRemains", async () => {
    vi.useFakeTimers();
    try {
      // The card is on screen for two polls, then leaves.
      const { evaluate, expressions } = scriptedEvaluate([false, false, true]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ gone: CARD, timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect((outcome.raw as WebWaitForRaw).gone).toBe(CARD);
      expect(expressions).toHaveLength(3);
      expect(expressions[0]).toContain(JSON.stringify(CARD));
    } finally {
      vi.useRealTimers();
    }
  });

  it("theInPagePredicateCountsOnlyAVisibleMatchAsStillThere", async () => {
    // Runs the exact expression the executor ships against a stub document and
    // window, so the visibility test itself is pinned: gone means absent or
    // invisible.
    const { evaluate, expressions } = scriptedEvaluate([true]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    await exec.execute(webExecutor.actions.waitFor({ gone: "#card" }), ctx());
    // Unmet, the expression goes on to wait in the page; the stubs keep that
    // wait from arming real timers here.
    const inPage = new Function(
      "document",
      "window",
      "setInterval",
      "setTimeout",
      "MutationObserver",
      `return ${expressions[0]}`,
    ) as (document: unknown, window: unknown, ...timers: unknown[]) => unknown;
    const inert = () => 0;
    const predicate = (document: unknown, window: unknown): boolean =>
      inPage(document, window, inert, inert, undefined) === true;
    const box = { width: 120, height: 40 };
    const flat = { width: 0, height: 0 };
    const shown = { visibility: "visible", display: "block" };
    const el = (rect: typeof box, style: typeof shown) => ({
      getBoundingClientRect: () => rect,
      style,
    });
    const gone = (...nodes: ReturnType<typeof el>[]) =>
      predicate(
        { querySelectorAll: () => nodes },
        { getComputedStyle: (n: ReturnType<typeof el>) => n.style },
      );
    expect(gone()).toBe(true); // removed from the DOM
    expect(gone(el(box, shown))).toBe(false); // on screen
    expect(gone(el(flat, shown))).toBe(true); // empty box
    expect(gone(el(box, { ...shown, visibility: "hidden" }))).toBe(true);
    expect(gone(el(box, { ...shown, display: "none" }))).toBe(true);
    // Every match must be off screen: one visible copy keeps it "there".
    expect(gone(el(flat, shown), el(box, shown))).toBe(false);
  });

  it("aTextWaitIsOneInPageWaitPerSliceNotAPollOfTheWholeDocument", async () => {
    vi.useFakeTimers();
    try {
      // Each answer is one in-page wait that ran out its slice unmet; the third meets it.
      const { evaluate, expressions } = scriptedEvaluate([false, false, true]);
      let contentReads = 0;
      const { exec } = await buildReal(
        fakeDriver({
          evaluate,
          content: async () => {
            contentReads += 1;
            return "";
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ textContains: "Saved", timeoutMs: 5_000 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(500);
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(contentReads).toBe(0);
      expect(expressions).toHaveLength(3);
      expect(expressions.every((e) => e.includes("MutationObserver"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the compact act and extract path keeps the step's own timeout", () => {
    const control = {
      role: "button",
      type: "",
      name: "Save",
      context: "",
      region: "",
      state: "",
      selector: "#save",
    };
    // A page with one Save button: the snapshot lists it, the claim accepts it.
    const evaluate = (async (expression: string) => {
      if (expression.includes("setAttribute(")) return true;
      if (expression.includes("listed.map")) return { controls: [control], unseen: false };
      if (expression.includes("opaque")) return { text: "Total 5", opaque: false };
      return undefined;
    }) as NonNullable<FakeDriver["page"]["evaluate"]>;

    async function compact(choose: () => Promise<unknown>) {
      const clicks: string[] = [];
      const handedOff: (number | undefined)[] = [];
      const extractsHandedOff: string[] = [];
      const driver = {
        ...fakeDriver({
          evaluate,
          interact: async (kind) => {
            clicks.push(kind);
          },
          act: async (_instruction, opts) => {
            handedOff.push(opts?.timeout);
            return { success: true, message: "", actionDescription: "", actions: [] };
          },
          extract: async (query) => {
            extractsHandedOff.push(query);
            return { total: "5" };
          },
        }),
        choose,
      };
      const { exec } = await buildReal(driver as FakeDriver, { act: { resolver: "compact" } });
      return { exec, clicks, handedOff, extractsHandedOff };
    }

    it("clicksTheChosenControlOnce: the harness reaches the compact path", async () => {
      const { exec, clicks, handedOff } = await compact(async () => ({
        action: "click",
        index: 0,
        value: "",
      }));
      const outcome = await exec.execute(webExecutor.actions.act("Save it"), ctx());
      expect(outcome.status).toBe("completed");
      expect(clicks).toEqual(["click"]);
      expect(handedOff).toEqual([]);
    });

    it("anActWhoseModelStallsTimesOutAndItsLateAnswerClicksNothing", async () => {
      let answer: (value: unknown) => void = () => undefined;
      const { exec, clicks } = await compact(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      const outcome = await exec.execute(
        webExecutor.actions.act({ instruction: "Save it", timeoutMs: 200 }),
        ctx(),
      );
      expect(outcome.status).toBe("timeout");
      answer({ action: "click", index: 0, value: "" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(clicks).toEqual([]);
    }, 5_000);

    it("anExtractWhoseModelStallsTimesOut: it is not handed to Stagehand", async () => {
      const { exec, extractsHandedOff } = await compact(() => new Promise(() => undefined));
      const outcome = await exec.execute(
        webExecutor.actions.extract("the total", {
          schema: { type: "object", properties: { total: { type: "string" } } },
          timeoutMs: 200,
        }),
        ctx(),
      );
      expect(outcome.status).toBe("timeout");
      expect(extractsHandedOff).toEqual([]);
    }, 5_000);

    it("anExtractWhoseModelRequestFailsInTimeIsHandedToStagehand", async () => {
      const { exec, extractsHandedOff } = await compact(async () => {
        throw new Error("No object generated: could not parse the response.");
      });
      const outcome = await exec.execute(
        webExecutor.actions.extract("the total", {
          schema: { type: "object", properties: { total: { type: "string" } } },
          timeoutMs: 2_000,
        }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(extractsHandedOff).toEqual(["the total"]);
    }, 5_000);

    it("aRendererThatStallsAfterTheClickDoesNotHoldTheStep", async () => {
      const clicks: string[] = [];
      const driver = {
        ...fakeDriver({
          evaluate: (async (expression: string) => {
            // The cleanup after the click never answers.
            if (expression.includes("removeAttribute(")) return new Promise(() => undefined);
            return evaluate(expression);
          }) as NonNullable<FakeDriver["page"]["evaluate"]>,
          interact: async (kind) => {
            clicks.push(kind);
          },
        }),
        choose: async () => ({ action: "click", index: 0, value: "" }),
      };
      const { exec } = await buildReal(driver as FakeDriver, { act: { resolver: "compact" } });
      const outcome = await exec.execute(
        webExecutor.actions.act({ instruction: "Save it", timeoutMs: 20_000 }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(clicks).toEqual(["click"]);
    }, 6_000);

    it("aLateReplyIsNotBilledToTheNextStep", async () => {
      const counters = sessionCounters();
      const late: (() => void)[] = [];
      let calls = 0;
      const driver = {
        ...fakeDriver({
          evaluate,
          interact: async () => undefined,
          metrics: counters.read,
        }),
        // The first request outlives its step; the later ones answer at once.
        choose: () => {
          calls += 1;
          if (calls > 1) {
            // The stalled request answers while the next step is at the model.
            if (calls === 2) late[0]?.();
            counters.spend({ totalPromptTokens: 100 });
            return Promise.resolve({ action: "click", index: 0, value: "" });
          }
          return new Promise((resolve) => {
            late.push(() => {
              counters.spend({ totalPromptTokens: 7_000 });
              resolve({ action: "click", index: 0, value: "" });
            });
          });
        },
      };
      const { exec } = await buildReal(driver as FakeDriver, {
        act: { resolver: "compact" },
        model: USAGE_MODEL,
      });
      const act = (timeoutMs: number) =>
        exec.execute(webExecutor.actions.act({ instruction: "Save it", timeoutMs }), ctx());
      const prompt = (outcome: Awaited<ReturnType<typeof act>>) =>
        (outcome.llm ?? []).map((record) => record.promptTokens);

      expect((await act(200)).status).toBe("timeout");
      // The late 7,000 tokens are not this step's: the step reports no
      // measurement rather than a wrong one.
      expect(prompt(await act(5_000))).toEqual([]);
      // With nothing outstanding, a step is billed its own request again.
      expect(prompt(await act(5_000))).toEqual([100]);
    }, 10_000);

    it("aHandoffToStagehandGetsOnlyTheTimeThatIsLeft", async () => {
      const { exec, handedOff } = await compact(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { action: "other", index: 0, value: "" };
      });
      await exec.execute(
        webExecutor.actions.act({ instruction: "Save it", timeoutMs: 2_000 }),
        ctx(),
      );
      expect(handedOff).toHaveLength(1);
      expect(handedOff[0]).toBeGreaterThan(0);
      expect(handedOff[0]).toBeLessThanOrEqual(1_710);
    }, 5_000);

    // The guards direct click and fill have, asked of the compact path.
    describe("it guards the browser the way a direct click does", () => {
      const click = async () => ({ action: "click", index: 0, value: "" });
      const EXTRACT = webExecutor.actions.extract("the total", {
        schema: { type: "object", properties: { total: { type: "string" } } },
        timeoutMs: 200,
      });
      const never = () => new Promise<never>(() => undefined);

      async function guarded(overrides: {
        evaluate?: (expression: string) => Promise<unknown>;
        interact?: NonNullable<FakeDriver["page"]["interact"]>;
        choose?: () => Promise<unknown>;
      }) {
        const asked: string[] = [];
        const clicks: string[] = [];
        const driver = {
          ...fakeDriver({
            evaluate: (async (expression: string) => {
              asked.push(expression);
              return (overrides.evaluate ?? evaluate)(expression);
            }) as NonNullable<FakeDriver["page"]["evaluate"]>,
            interact:
              overrides.interact ??
              (async (kind) => {
                clicks.push(kind);
              }),
          }),
          choose: overrides.choose ?? click,
        };
        const built = await buildReal(driver as FakeDriver, { act: { resolver: "compact" } });
        return { ...built, asked, clicks };
      }
      const act = (timeoutMs: number) =>
        webExecutor.actions.act({ instruction: "Save it", timeoutMs });

      it("aClickStillInFlightAtTheDeadlineRetiresTheBrowser", async () => {
        const { exec, resource } = await guarded({ interact: never });
        const outcome = await exec.execute(act(200), ctx());
        expect(outcome.status).toBe("timeout");
        expect(outcome.subAction?.failureMessage).toMatch(/timed out after 200ms/);
        expect(resource.operations?.invalid).toBe(true);
        // The next step must not run beside the click that is still pending.
        const next = await exec.execute(act(200), ctx());
        expect(next.status).not.toBe("completed");
      }, 5_000);

      it.each([
        ["the page list", "listed.map", act(200)],
        ["the claim on the control", "setAttribute(", act(200)],
        ["the page text for an extract", "opaque", EXTRACT],
      ])(
        "%s stillInFlightAtTheDeadlineRetiresTheBrowser",
        async (_what, part, action) => {
          const { exec, resource, clicks } = await guarded({
            evaluate: (expression) => (expression.includes(part) ? never() : evaluate(expression)),
          });
          const outcome = await exec.execute(action, ctx());
          expect(outcome.status).toBe("timeout");
          expect(resource.operations?.invalid).toBe(true);
          expect(clicks).toEqual([]);
        },
        5_000,
      );

      it("aModelAnswerIsBilledEvenWhenTheClickAfterItTimesOut", async () => {
        const counters = sessionCounters();
        const driver = {
          ...fakeDriver({ evaluate, interact: never, metrics: counters.read }),
          choose: async () => {
            counters.spend(ONE_ACT_COST);
            return click();
          },
        };
        const { exec } = await buildReal(driver as FakeDriver, {
          act: { resolver: "compact" },
          model: USAGE_MODEL,
        });
        const outcome = await exec.execute(act(200), ctx());
        expect(outcome.status).toBe("timeout");
        expect(outcome.llm).toMatchObject([{ promptTokens: 650, completionTokens: 55 }]);
      }, 5_000);

      it("aModelThatOutlivesTheStepLeavesTheBrowserUsable: nothing is pending in it", async () => {
        const { exec, resource } = await guarded({ choose: never });
        expect((await exec.execute(act(200), ctx())).status).toBe("timeout");
        expect(resource.operations?.invalid).toBe(false);
      }, 5_000);

      it("aSlowCleanupAfterTheClickDoesNotRetireTheBrowser", async () => {
        const { exec, resource } = await guarded({
          evaluate: (expression) =>
            expression.includes("removeAttribute(") ? never() : evaluate(expression),
        });
        expect((await exec.execute(act(20_000), ctx())).status).toBe("completed");
        expect(resource.operations?.invalid).toBe(false);
      }, 6_000);

      it("anAnswerThatArrivesAfterTheInvocationAbortedTouchesNothing", async () => {
        const controller = new AbortController();
        let answer: (value: unknown) => void = () => undefined;
        let asking!: () => void;
        const atTheModel = new Promise<void>((resolve) => {
          asking = resolve;
        });
        const { exec, asked, clicks } = await guarded({
          choose: () =>
            new Promise((resolve) => {
              answer = resolve;
              asking();
            }),
        });
        const pending = exec.execute(act(20_000), ctx(controller.signal));
        await atTheModel;
        const before = asked.length;
        controller.abort();
        expect((await pending).status).toBe("timeout");
        answer({ action: "click", index: 0, value: "" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(clicks).toEqual([]);
        // Not even the claim, which would mark an element on a page in teardown.
        expect(asked.slice(before)).toEqual([]);
      }, 5_000);

      it("aHandoffDecidedAfterTheInvocationAbortedStartsNoStagehandCall", async () => {
        const controller = new AbortController();
        let answer: (value: unknown) => void = () => undefined;
        let asking!: () => void;
        const atTheModel = new Promise<void>((resolve) => {
          asking = resolve;
        });
        const handedOff: string[] = [];
        const driver = {
          ...fakeDriver({
            evaluate,
            interact: async () => undefined,
            act: async (instruction) => {
              handedOff.push(instruction);
              return { success: true, message: "", actionDescription: "", actions: [] };
            },
          }),
          choose: () =>
            new Promise((resolve) => {
              answer = resolve;
              asking();
            }),
        };
        const { exec } = await buildReal(driver as FakeDriver, { act: { resolver: "compact" } });
        const pending = exec.execute(act(20_000), ctx(controller.signal));
        await atTheModel;
        controller.abort();
        expect((await pending).status).toBe("timeout");
        answer({ action: "other", index: 0, value: "" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(handedOff).toEqual([]);
      }, 5_000);

      it("anAbortMidClickRetiresTheBrowser", async () => {
        const controller = new AbortController();
        let entered!: () => void;
        const clicking = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const { exec, resource } = await guarded({
          interact: () => {
            entered();
            return never();
          },
        });
        const pending = exec.execute(act(20_000), ctx(controller.signal));
        await clicking;
        controller.abort();
        expect((await pending).status).toBe("timeout");
        expect(resource.operations?.invalid).toBe(true);
      }, 5_000);

      it("aBrowserErrorIsReducedToACategory: typed or page text never reaches the record", async () => {
        const { exec } = await guarded({
          interact: async () => {
            throw new Error("could not type hunter2 into person@test.example");
          },
        });
        const outcome = await exec.execute(act(2_000), ctx());
        expect(outcome.status).toBe("failed");
        expect(outcome.subAction?.failureMessage).toBe("web browser interaction failed");
        expect(JSON.stringify(outcome)).not.toContain("hunter2");
      }, 5_000);

      it("theRecordNamesWhatWasDone: the method and the control, never a value", async () => {
        const { exec } = await guarded({
          choose: async () => ({ action: "fill", index: 0, value: "hunter2" }),
          evaluate: async (expression) =>
            expression.includes("listed.map")
              ? { controls: [{ ...control, role: "textbox", type: "text" }], unseen: false }
              : evaluate(expression),
        });
        const outcome = await exec.execute(
          webExecutor.actions.act({ instruction: "Type hunter2 into Save", timeoutMs: 2_000 }),
          ctx(),
        );
        expect(outcome.status).toBe("completed");
        expect(outcome.subAction?.llm?.actions).toEqual([
          {
            method: "fill",
            arguments: [],
            selector: "#save",
            description: "chosen by the compact resolver (model)",
          },
        ]);
      }, 5_000);

      it("aBrowserWithNoOperationGuardIsHandedToStagehand", async () => {
        const handedOff: string[] = [];
        const clicks: string[] = [];
        const driver = {
          ...fakeDriver({
            evaluate,
            interact: async (kind) => {
              clicks.push(kind);
            },
            act: async (instruction) => {
              handedOff.push(instruction);
              return { success: true, message: "", actionDescription: "", actions: [] };
            },
          }),
          choose: click,
        };
        const { resource } = await createBrowserResource(
          async () => ({ page: driver as FakeDriver, close: async () => undefined }),
          { artifactsDir: evidenceDir() },
        );
        const { operations: _dropped, ...unguarded } = resource;
        const exec = await createWebExecutor(
          { model: "anthropic/claude-test", act: { resolver: "compact" } } as never,
          createFixedSessionResources({ browser: unguarded as typeof resource }),
        );
        const outcome = await exec.execute(act(2_000), ctx());
        expect(outcome.status).toBe("completed");
        expect(handedOff).toEqual(["Save it"]);
        expect(clicks).toEqual([]);
      }, 5_000);
    });
  });

  it("aTextWaitSurvivesTheDocumentBeingReplacedMidWait", async () => {
    vi.useFakeTimers();
    try {
      let asks = 0;
      const { exec } = await buildReal(
        fakeDriver({
          evaluate: async () => {
            asks += 1;
            // The wait died with its document; the re-ask lands in the new one.
            if (asks === 1) throw new Error("-32000 Inspected target navigated or closed");
            return true;
          },
        }),
      );
      const pending = exec.execute(
        webExecutor.actions.waitFor({ textContains: "Saved", timeoutMs: 5_000 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect((await pending).status).toBe("completed");
      expect(asks).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("anUnmetGoneWaitIsAPerActionTimeoutNamingTheStillVisibleMatch", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([false]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        // Several 100ms poll intervals, so the wait polls more than once and stops
        // at its own budget, not the 30s default.
        webExecutor.actions.waitFor({ gone: "#card", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      expect(expressions.length).toBeGreaterThanOrEqual(2);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("gone #card");
      expect(err?.message).toContain("still visible");
      expect(outcome.subAction?.failureMessage).toContain("gone #card");
      expect((outcome.evidence ?? []).some((r) => r.kind === "screenshot")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aDestroyedContextReAsksTheNewDocumentAndResolvesWhenItShowsNoMatch", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([new Error(DESTROYED_CONTEXT), true]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ gone: "#card", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect(expressions).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aDestroyedContextIsNotADisappearanceWhenTheNewDocumentStillShowsTheMatch", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([new Error(DESTROYED_CONTEXT), false]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ gone: "#card", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      expect(expressions.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aDestroyedContextWithNoBudgetLeftReportsATimeoutNeverADisappearance", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate, expressions } = scriptedEvaluate([new Error(DESTROYED_CONTEXT)]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ gone: "#card", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(false);
      expect(expressions.length).toBeGreaterThanOrEqual(2);
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("gone #card");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aGoneWaitAgainstADriverWithoutEvaluateFailsStructurally", async () => {
    const { exec } = await buildReal(fakeDriver()); // no evaluate — the default double
    const outcome = await exec.execute(webExecutor.actions.waitFor({ gone: "#card" }), ctx());
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("cannot wait on an element leaving");
  });

  it("goneCombinesWithSelectorUnderTheOneDeadlineAndTheMessageNamesBoth", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate } = scriptedEvaluate([false]);
      const driver = fakeDriver({ waitForSelector: async () => true, evaluate });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({ selector: "#next-step", gone: "#card", timeoutMs: 250 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("selector #next-step");
      expect(err?.message).toContain("gone #card");
    } finally {
      vi.useRealTimers();
    }
  });

  it("goneCombinesWithTextContainsAndIsStillAskedOnceTheTextIsPresent", async () => {
    vi.useFakeTimers();
    try {
      const { evaluate } = scriptedEvaluate([false]);
      const driver = fakeDriver({
        content: async () => "<html><body><h1>Welcome back</h1><div id=card></div></body></html>",
        evaluate,
      });
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.waitFor({
          textContains: "Welcome back",
          gone: "#card",
          timeoutMs: 250,
        }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("timeout");
      const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.timeout");
      expect(err?.message).toContain("Welcome back");
      expect(err?.message).toContain("gone #card");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aGonePollFaultAfterTheTextMatchedIsReportedNotSwallowedByAnEarlyReturn", async () => {
    // A fault from the gone poll can only surface if the poll ran after the
    // text matched.
    const driver = fakeDriver({
      content: async () => "<html><body><h1>Welcome back</h1><div id=card></div></body></html>",
      evaluate: async () => {
        throw new Error("Target closed");
      },
    });
    const { exec } = await buildReal(driver);
    const outcome = await exec.execute(
      webExecutor.actions.waitFor({ textContains: "Welcome back", gone: "#card", timeoutMs: 250 }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    const err = (outcome.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
    expect(err?.message).toContain("Target closed");
  });
});

describe("redactActArguments", () => {
  it("substitutesEveryVariableValueBackToItsPlaceholderEverywhereItAppears", () => {
    expect(
      redactActArguments(["secret-value-1 then secret-value-1"], { tok: "secret-value-1" }),
    ).toEqual(["%tok% then %tok%"]);
  });

  it("passesArgumentsThroughUntouchedWithoutVariables", () => {
    expect(redactActArguments(["click the Save button"], null)).toEqual(["click the Save button"]);
  });

  it("leavesNoCredentialFragmentWhenOneValueIsAPrefixOfAnother: order must not matter", () => {
    // Declaration-order replacement would rewrite the longer secret to
    // `%short%def`, persisting a fragment of a credential. Both orderings must
    // fully redact both values.
    const overlapping = { short: "abc", secret: "abcdef" };
    const reversed = { secret: "abcdef", short: "abc" };
    expect(redactActArguments(["abcdef"], overlapping)).toEqual(["%secret%"]);
    expect(redactActArguments(["abcdef"], reversed)).toEqual(["%secret%"]);
    for (const vars of [overlapping, reversed]) {
      const [out] = redactActArguments(["login abcdef now"], vars);
      expect(out).not.toContain("def");
      expect(out).toBe("login %secret% now");
    }
  });

  it("leavesNoFragmentWhenTwoVALUESOVERLAPAtEqualLength: neither secret survives", () => {
    // Length ordering handles the nested case but not the overlapping one:
    // `a:"abc"` and `b:"bcd"` over `abcd` must not leave the trailing `d`.
    for (const vars of [
      { a: "abc", b: "bcd" },
      { b: "bcd", a: "abc" },
    ]) {
      const [out] = redactActArguments(["abcd"], vars);
      // The whole argument is one placeholder, so no byte of either value
      // survives outside it. `not.toContain("d")` would be the wrong test: a
      // placeholder legitimately contains its variable's name.
      expect(out).toMatch(/^%[ab]%$/);
    }
  });

  it("redactsEveryOCCURRENCEIncludingSelfOverlappingOnes", () => {
    // "aa" occurs at 0 and 1 inside "aaa"; a scan that advanced by the value's
    // own length would miss the second.
    const [out] = redactActArguments(["aaa"], { dup: "aa" });
    expect(out).toBe("%dup%");
  });

  it("keepsNonOverlappingValuesIndependentlyNamed", () => {
    expect(redactActArguments(["user abc sep xyz end"], { u: "abc", p: "xyz" })).toEqual([
      "user %u% sep %p% end",
    ]);
  });

  it("ignoresAnEmptyVariableValueRatherThanCorruptingTheArgument", () => {
    expect(redactActArguments(["abc"], { empty: "" })).toEqual(["abc"]);
  });
});

/**
 * Every other real-dispatch cell injects `fakeDriver`, which supplies
 * `evaluate` on request, and typecheck cannot see a launch seam that drops it:
 * the factory casts to StagehandDriver, where `evaluate` is optional. These
 * cells compose the real `driverHandleFor` over an understudy-page double
 * through the same launcher seam the daemon uses.
 */
describe("web executor — waitFor through the shuru guest's real driver handle", () => {
  const CARD = "[data-testid=profile-card]";
  const SEAM_GAP =
    "the shuru handle must forward the understudy page's evaluate; without it every real-session hydrated/gone wait fails structurally before the first poll";
  const stagehandHalf = {
    act: async () => ({ success: true }),
    extract: async () => ({}),
    stagehandMetrics: totals(),
  };
  /** Generic like understudy's own signature, so the double is assignable to
   *  the seam's structural page type without a cast that could hide drift. */
  function understudyPage(script: Array<boolean | Error>) {
    const { evaluate, expressions } = scriptedEvaluate(script);
    const page = {
      goto: async () => null,
      url: () => "https://app.example/landed",
      screenshot: async () => SCREENSHOT_BYTES,
      evaluate: async <R>(expression: string): Promise<R> => (await evaluate(expression)) as R,
    };
    return { page, expressions };
  }

  it("aGoneWaitPollsTheUnderstudyPageThroughTheLeasedHandleUntilNoMatchShows", async () => {
    vi.useFakeTimers();
    try {
      // The seam must let the context-unavailable rejection through unwrapped; a
      // rewrapped one would turn the re-ask into a reported fault.
      const { page, expressions } = understudyPage([false, new Error(DESTROYED_CONTEXT), true]);
      const { exec } = await buildReal(driverHandleFor(stagehandHalf, page));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ gone: CARD, timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status, SEAM_GAP).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect((outcome.raw as WebWaitForRaw).gone).toBe(CARD);
      expect(expressions).toHaveLength(3);
      for (const expression of expressions) {
        expect(expression).toContain("querySelectorAll");
        expect(expression).toContain(JSON.stringify(CARD));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("aHydratedWaitPollsTheUnderstudyPageThroughTheLeasedHandleUntilTheHandlersBind", async () => {
    vi.useFakeTimers();
    try {
      const { page, expressions } = understudyPage([false, true]);
      const { exec } = await buildReal(driverHandleFor(stagehandHalf, page));
      const pending = exec.execute(
        webExecutor.actions.waitFor({ hydrated: "#submit", timeoutMs: 2_000 }),
        ctx(),
      );
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status, SEAM_GAP).toBe("completed");
      expect((outcome.raw as WebWaitForRaw).satisfied).toBe(true);
      expect(expressions).toHaveLength(2);
      for (const expression of expressions) expect(expression).toContain("__reactProps$");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("structured web.extract", () => {
  const identity = z
    .object({
      userName: z.string().nullable(),
      userEmailVisible: z.string().nullable(),
    })
    .strict();
  const schema = z.toJSONSchema(identity);
  const query = "  Extract the signed-in identity.\nPreserve this exact instruction.  ";

  it.each([
    { userName: null, userEmailVisible: null },
    { userName: "Test Person", userEmailVisible: null },
  ])(
    "carries schema and instruction through JSON and the real Stagehand handle: %j",
    async (data) => {
      const action = webExecutor.actions.extract(query, {
        schema,
        label: "Read identity",
        timeoutMs: 1234,
      });
      const wire = z
        .object({
          executor: z.literal("web"),
          kind: z.literal("extract"),
          payload: z
            .object({
              query: z.string(),
              timeoutMs: z.number(),
              label: z.string(),
              schema: z
                .object({
                  $schema: z.string(),
                  type: z.literal("object"),
                  properties: z
                    .object({
                      userName: z
                        .object({ type: z.tuple([z.literal("string"), z.literal("null")]) })
                        .strict(),
                      userEmailVisible: z
                        .object({ type: z.tuple([z.literal("string"), z.literal("null")]) })
                        .strict(),
                    })
                    .strict(),
                  required: z.array(z.string()),
                  additionalProperties: z.literal(false),
                })
                .strict(),
            })
            .strict(),
        })
        .strict()
        .parse(JSON.parse(JSON.stringify(action)));
      expect(wire.payload.schema).toEqual(schema);
      const calls: unknown[][] = [];
      const totals = sessionCounters().read();
      const scenarioPage = {
        goto: async () => undefined,
        url: () => "https://app.example/identity",
        evaluate: async <R>() => DOM_HTML as R,
        screenshot: async () => SCREENSHOT_BYTES,
      };
      const handle = driverHandleFor(
        {
          act: async () => okActResult(),
          extract: async (...args: unknown[]) => {
            calls.push(args);
            totals.totalPromptTokens += 75;
            return data;
          },
          stagehandMetrics: totals,
        },
        scenarioPage,
      );
      const { exec, artifactsDir } = await buildReal(
        fakeDriver({
          extract: handle.extract,
          metrics: handle.metrics,
        }),
        { model: USAGE_MODEL },
      );
      const outcome = await exec.execute(wire, ctx());
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe(query);
      const received = calls[0]?.[1] as z.ZodType;
      expect(z.toJSONSchema(received)).toEqual(schema);
      const options = calls[0]?.[2] as { timeout?: number; page?: unknown };
      expect(options.timeout).toBe(1234);
      expect(options.page).toBe(scenarioPage);
      expect(Object.keys(options).sort()).toEqual(["page", "timeout"]);
      expect(outcome.status).toBe("completed");
      const raw = z
        .object({ query: z.string(), data: identity })
        .strict()
        .parse(JSON.parse(JSON.stringify(outcome.raw)));
      expect(raw).toEqual({ query, data });
      expect(outcome.subAction?.label).toBe("Read identity");
      expect(outcome.subAction?.llm?.prompt).toBe(query);
      expect(outcome.llm?.[0]?.promptTokens).toBe(75);
      const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
      expect(refs.map((ref) => ref.kind)).toEqual(["screenshot"]);
      expect(readFileSync(join(artifactsDir, evidenceRefSchema.parse(refs[0]).path))).toEqual(
        SCREENSHOT_BYTES,
      );
    },
  );

  it.each([{}, { userName: null }, { userName: 42, userEmailVisible: null }, null, "free text"])(
    "fails malformed results without losing evidence or usage: %j",
    async (data) => {
      const counters = sessionCounters();
      const { exec } = await buildReal(
        fakeDriver({
          extract: async () => {
            counters.spend({ totalPromptTokens: 75 });
            return data;
          },
          metrics: counters.read,
        }),
        { model: USAGE_MODEL, evidence: { dom: true } },
      );
      const outcome = await exec.execute(
        webExecutor.actions.extract(query, { schema, label: "Read identity" }),
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      expect(outcome.raw).toEqual({ query, data: null });
      expect(outcome.subAction?.label).toBe("Read identity");
      expect(outcome.llm?.[0]?.promptTokens).toBe(75);
      expect(outcome.diagnostics?.some((d) => d.code === "attest.web.action-failed")).toBe(true);
      expect(outcome.diagnostics?.some((d) => d.code === "attest.web.llm-failure-hint")).toBe(
        false,
      );
      expect(
        z
          .array(evidenceRefSchema)
          .parse(outcome.evidence)
          .map((ref) => ref.kind),
      ).toEqual(["screenshot", "dom", "console"]);
      const decision = detailOf(
        outcome.diagnostics,
        "attest.web.cache-decision",
        cacheDecisionDetail,
      );
      expect(decision.promoted).toBe(false);
    },
  );

  it.each([{}, undefined])(
    "local validation failure preserves the later provider hint: %j",
    async (data) => {
      const { exec } = await buildReal(
        fakeDriver({
          extract: async (instruction) => {
            if (instruction === query) return data;
            throw new Error("getaddrinfo EAI_AGAIN api.anthropic.com");
          },
        }),
      );
      const local = await exec.execute(webExecutor.actions.extract(query, { schema }), ctx());
      expect(local.status).toBe("failed");
      expect(local.raw.data).toBeNull();
      expect(local.diagnostics?.filter((d) => d.code === "attest.web.llm-failure-hint")).toEqual(
        [],
      );
      const provider = await exec.execute(
        webExecutor.actions.extract("provider failure", { schema }),
        ctx(),
      );
      expect(provider.status).toBe("failed");
      expect(
        provider.diagnostics?.filter((d) => d.code === "attest.web.llm-failure-hint"),
      ).toHaveLength(1);
      const repeated = await exec.execute(
        webExecutor.actions.extract("provider failure", { schema }),
        ctx(),
      );
      expect(repeated.diagnostics?.filter((d) => d.code === "attest.web.llm-failure-hint")).toEqual(
        [],
      );
    },
  );

  it.each(["real", "simulated"])(
    "separates schema cache identities in %s execution",
    async (mode) => {
      // Both schemas accept the simulated stub, so this also exercises promotion
      // and hits rather than only comparing two failed, unpromoted operations.
      const schemas = [
        z.toJSONSchema(z.object({ stub: z.boolean(), query: z.string() })),
        z.toJSONSchema(z.object({ stub: z.boolean(), query: z.string().min(1) })),
      ];
      let calls = 0;
      const make = async () =>
        mode === "real"
          ? (
              await buildReal(
                fakeDriver({
                  extract: async () => {
                    calls++;
                    return { stub: true, query: "q" };
                  },
                }),
              )
            ).exec
          : build();
      const exec = await make();
      const decisions = [];
      for (const schema of [schemas[0], schemas[1], schemas[0]]) {
        const outcome = await exec.execute(webExecutor.actions.extract("q", { schema }), ctx());
        expect(outcome.status).toBe("completed");
        decisions.push(
          detailOf(outcome.diagnostics, "attest.web.cache-decision", cacheDecisionDetail),
        );
      }
      expect(decisions.map((d) => d.status)).toEqual(["miss", "miss", "hit"]);
      expect(decisions[0]?.slug).not.toBe(decisions[1]?.slug);
      if (mode === "real") expect(calls).toBe(3);
      const fresh = await make();
      const outcome = await fresh.execute(
        webExecutor.actions.extract("q", { schema: schemas[0] }),
        ctx(),
      );
      expect(
        detailOf(outcome.diagnostics, "attest.web.cache-decision", cacheDecisionDetail).status,
      ).toBe("miss");
    },
  );

  it("refuses unsupported schemas and never fabricates defaults or simulated identities", async () => {
    const liveSchema = () => webExecutor.actions.extract(query, { schema: identity as never });
    expect(liveSchema).toThrow(JsonSerializationError);
    expect(liveSchema).toThrow(/web\.extract schema must be JSON-serializable/);
    const defaultSchema = () =>
      webExecutor.actions.extract(query, {
        schema: {
          type: "object",
          properties: { userName: { type: "string", default: "invented" } },
        },
      });
    expect(defaultSchema).toThrow(z.ZodError);
    expect(defaultSchema).toThrow(/Unrecognized key:.*default/);
    const uniqueItemsSchema = () =>
      webExecutor.actions.extract(query, {
        schema: {
          type: "object",
          properties: { names: { type: "array", items: { type: "string" }, uniqueItems: true } },
        },
      });
    expect(uniqueItemsSchema).toThrow(z.ZodError);
    expect(uniqueItemsSchema).toThrow(/Unrecognized key:.*uniqueItems/);
    // A type list is only the nullable-primitive shape Zod emits; any other
    // union would be validated as something it does not say.
    for (const type of [
      ["string", "number"],
      ["string"],
      ["object", "null"],
      ["string", "null", "number"],
    ]) {
      const typeListSchema = () =>
        webExecutor.actions.extract(query, {
          schema: { type: "object", properties: { userName: { type } } } as never,
        });
      expect(typeListSchema, JSON.stringify(type)).toThrow(z.ZodError);
    }
    const exec = await build();
    const outcome = await exec.execute(webExecutor.actions.extract(query, { schema }), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.data).toBeNull();
  });
});

describe("deterministic web actions", () => {
  const schema = z.strictObject({ text: z.string() });
  const inspect = () =>
    webExecutor.actions.inspect("main", {
      project: "element => ({text: element.innerText})",
      schema: z.toJSONSchema(schema),
    });

  it("refuses simulated file selection and inspection without invented evidence", async () => {
    const exec = await build();
    for (const action of [
      inspect(),
      webExecutor.actions.setInputFiles("input", "/fixtures/test.txt"),
    ]) {
      const outcome = await exec.execute(action, ctx());
      expect(outcome.status).toBe("failed");
      expect(outcome.evidence).toEqual([]);
      expect(outcome.subAction?.llm).toBeUndefined();
    }
  });

  it("refuses undeclared browser filesystem locality and preserves failure screenshots", async () => {
    const { exec } = await buildReal(fakeDriver());
    const outcome = await exec.execute(
      webExecutor.actions.setInputFiles("input", "/fixtures/test.txt"),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(z.strictObject({ selected: z.boolean() }).parse(outcome.raw).selected).toBe(false);
    expect(outcome.subAction?.failureMessage).toMatch(/shared session filesystem/);
    expect(outcome.evidence?.some((ref) => ref.kind === "screenshot")).toBe(true);
  });

  it("rejects schema mismatches and browser errors without echoing page secrets", async () => {
    for (const evaluate of [
      async () => ({ ok: true, json: JSON.stringify({ text: 4 }) }),
      async () => {
        throw new Error("secret-from-page");
      },
      async () => ({ ok: true, json: JSON.stringify({ text: "ok", extra: true }) }),
    ]) {
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const outcome = await exec.execute(inspect(), ctx());
      expect(outcome.status).toBe("failed");
      expect(z.strictObject({ data: z.null() }).parse(outcome.raw).data).toBeNull();
      expect(outcome.subAction?.failureMessage).not.toMatch(/secret-from-page/);
      expect(outcome.subAction?.llm).toBeUndefined();
    }
  });

  it("captures inspection evidence on its own action with no LLM attribution", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => ({ ok: true, json: JSON.stringify({ text: "Exact rendered text" }) }),
      }),
    );
    const outcome = await exec.execute(inspect(), ctx());
    expect(outcome.status).toBe("completed");
    expect(z.strictObject({ data: schema }).parse(outcome.raw).data.text).toBe(
      "Exact rendered text",
    );
    expect(outcome.evidence?.[0]?.path).toMatch(/-inspect.png$/);
    expect(outcome.llm).toEqual([]);
    expect(outcome.subAction?.llm).toBeUndefined();
  });

  it("settles cancellation without late inspection capture", async () => {
    const controller = new AbortController();
    let finish!: (v: unknown) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          entered();
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      }),
    );
    const pending = exec.execute(inspect(), ctx(controller.signal));
    await started;
    controller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe("timeout");
    expect(outcome.evidence).toEqual([]);
    finish({ ok: true, json: JSON.stringify({ text: "late" }) });
  });
});

describe("web.press", () => {
  const pressedRaw = z.strictObject({ pressed: z.boolean() });

  it("sends the key to the driver and settles as a bypassed, model-free action", async () => {
    const press = vi.fn(async (_key: string, _signal: AbortSignal) => undefined);
    const act = vi.fn(async () => okActResult());
    const { exec } = await buildReal(fakeDriver({ press, act }));
    const outcome = await exec.execute(webExecutor.actions.press(" "), ctx());
    expect(outcome.status).toBe("completed");
    expect(pressedRaw.parse(outcome.raw)).toEqual({ pressed: true });
    expect(press.mock.calls.map(([key]) => key)).toEqual([" "]);
    expect(act).not.toHaveBeenCalled();
    expect(outcome.subAction).toMatchObject({ label: "Press Space", cacheStatus: "bypass" });
  });

  it.each(["J", "ctrl+a", "Shift+Tab", "", "jj", "Space", "é", "constructor", "toString"])(
    "refuses %j at the constructor and on the wire, before any press",
    async (key) => {
      expect(() => webExecutor.actions.press(key)).toThrow(/web\.press requires one key/);
      const press = vi.fn(async () => undefined);
      const { exec } = await buildReal(fakeDriver({ press }));
      const outcome = await exec.execute(
        {
          executor: "web",
          kind: "press",
          payload: { key, timeoutMs: null, label: null },
        } as WebPressAction,
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      expect(pressedRaw.parse(outcome.raw)).toEqual({ pressed: false });
      expect(press).not.toHaveBeenCalled();
    },
  );

  it("fails loudly on a browser that cannot send key events", async () => {
    const { exec } = await buildReal(fakeDriver());
    const outcome = await exec.execute(webExecutor.actions.press("j"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/can send key events/);
  });

  it("reduces a browser error to a category, so page text never reaches the record", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        press: async () => {
          throw new Error("page text: person@test.example");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.press("j"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toBe("web browser interaction failed");
  });

  it("times out at its deadline and retires the page while the press is in flight", async () => {
    const { exec, resource } = await buildReal(
      fakeDriver({ press: () => new Promise<void>(() => undefined) }),
    );
    const outcome = await exec.execute(webExecutor.actions.press("j", { timeoutMs: 20 }), ctx());
    expect(outcome.status).toBe("timeout");
    expect(resource.operations?.invalid).toBe(true);
  });

  it("settles when the invocation aborts mid-press, retiring the page and capturing nothing", async () => {
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { exec, resource } = await buildReal(
      fakeDriver({
        press: () => {
          entered();
          return new Promise<void>(() => undefined);
        },
      }),
    );
    const pending = exec.execute(webExecutor.actions.press("j"), ctx(controller.signal));
    await started;
    controller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe("timeout");
    expect(outcome.subAction?.failureMessage).toMatch(/aborted while in flight/);
    expect(outcome.evidence).toEqual([]);
    expect(resource.operations?.invalid).toBe(true);
  });

  it.each(["j", "7"])("keeps the character %s out of the label and diagnostics", async (key) => {
    const { exec } = await buildReal(fakeDriver({ press: async () => undefined }));
    const outcome = await exec.execute(webExecutor.actions.press(key), ctx());
    expect(outcome.subAction?.label).toBe("Press a character key");
    for (const diagnostic of outcome.diagnostics ?? [])
      expect(diagnostic.message.split(/\W+/)).not.toContain(key);
  });

  it("names a key the driver labelled, and a named key by name", async () => {
    const { exec } = await buildReal(fakeDriver({ press: async () => undefined }));
    const labelled = await exec.execute(webExecutor.actions.press("j", { label: "Next" }), ctx());
    expect(labelled.subAction?.label).toBe("Next");
    const named = await exec.execute(webExecutor.actions.press("Escape"), ctx());
    expect(named.subAction?.label).toBe("Press Escape");
  });

  it("needs a real browser: simulated mode claims no press", async () => {
    const { resource } = await createBrowserResource();
    const exec = await createWebExecutor(
      {} as never,
      createFixedSessionResources({ browser: resource }),
    );
    const outcome = await exec.execute(webExecutor.actions.press("j"), ctx());
    expect(outcome.status).toBe("failed");
    expect(pressedRaw.parse(outcome.raw)).toEqual({ pressed: false });
  });
});

describe("web dialog evidence", () => {
  const OK = { ok: true, json: JSON.stringify({ text: "x" }) };
  const readBody = () =>
    webExecutor.actions.inspect("body", {
      project: "(root) => ({ text: root.textContent })",
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      readDialogs: true,
    });

  it("confirms recording before it navigates", async () => {
    const order: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        recordDialogs: async () => {
          order.push("record");
        },
        goto: async () => {
          order.push("goto");
        },
      }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/recording", { recordDialogs: true }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(order).toEqual(["record", "goto"]);
  });

  it("a plain goto never starts recording", async () => {
    const recordDialogs = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ recordDialogs }));
    await exec.execute(webExecutor.actions.goto("/recording"), ctx());
    expect(recordDialogs).not.toHaveBeenCalled();
  });

  it("opens nothing when recording cannot start", async () => {
    const goto = vi.fn(async () => undefined);
    const { exec } = await buildReal(
      fakeDriver({
        goto,
        recordDialogs: async () => {
          throw new Error("Page.enable refused");
        },
      }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/recording", { recordDialogs: true }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(goto).not.toHaveBeenCalled();
  });

  it("times out, opening nothing, when recording never confirms", async () => {
    const goto = vi.fn(async () => undefined);
    const { exec } = await buildReal(
      fakeDriver({ goto, recordDialogs: () => new Promise<void>(() => undefined) }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/recording", { recordDialogs: true, timeoutMs: 30 }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect(goto).not.toHaveBeenCalled();
  });

  it("fails on a browser that cannot observe dialogs, opening nothing", async () => {
    const goto = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ goto }));
    const outcome = await exec.execute(
      webExecutor.actions.goto("/recording", { recordDialogs: true }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/observes dialogs/);
    expect(goto).not.toHaveBeenCalled();
  });

  it("returns the dialogs with the inspection's own data", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => OK, readDialogs: () => [{ type: "alert" }] }),
    );
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.status).toBe("completed");
    expect(
      z
        .strictObject({
          data: z.strictObject({ text: z.string() }),
          dialogs: z.array(z.strictObject({ type: z.string() })),
        })
        .parse(outcome.raw),
    ).toEqual({ data: { text: "x" }, dialogs: [{ type: "alert" }] });
  });

  it("an empty list is returned as empty, not left out", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => OK, readDialogs: () => [] }),
    );
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.raw.dialogs).toEqual([]);
  });

  it("reads the record after the inspection, so a dialog it raised is counted", async () => {
    const seen: { type: "alert" }[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          seen.push({ type: "alert" });
          return OK;
        },
        readDialogs: () => [...seen],
      }),
    );
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.raw.dialogs).toEqual([{ type: "alert" }]);
  });

  it.each([
    ["recording never started", { readDialogs: () => undefined }],
    ["the browser cannot observe dialogs", {}],
  ])("fails, never claiming none opened, when %s", async (_name, seam) => {
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => OK, ...seam }));
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/needs an earlier web\.goto/);
  });

  it("a plain inspection carries no dialogs field", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => OK, readDialogs: () => [{ type: "alert" }] }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.inspect("body", {
        project: "(root) => ({ text: root.textContent })",
        schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      }),
      ctx(),
    );
    expect(Object.keys(outcome.raw)).toEqual(["data"]);
  });

  it("refuses a malformed readDialogs on the wire", async () => {
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => OK }));
    const action = readBody();
    const outcome = await exec.execute(
      { ...action, payload: { ...action.payload, readDialogs: false } } as unknown as typeof action,
      ctx(),
    );
    expect(outcome.status).toBe("failed");
  });
});

describe("web.goto documentHeaders", () => {
  const SEEN: WebSettledDocument = {
    status: 200,
    url: "https://app.test/landed?token=secret#frag",
    headers: { "x-zone": "docs" },
  };
  const gotoWire = (documentHeaders: unknown) =>
    ({
      executor: "web",
      kind: "goto",
      payload: { path: "https://app.test/", timeoutMs: null, label: null, documentHeaders },
    }) as ReturnType<typeof webExecutor.actions.goto>;

  it("opens the record before navigating, and closes it after", async () => {
    const order: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        watchDocument: () => {
          order.push("open");
          return { read: () => SEEN, close: () => order.push("close") };
        },
        goto: async () => {
          order.push("goto");
        },
      }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"] }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(order).toEqual(["open", "goto", "close"]);
  });

  it("returns the document with a token-free URL", async () => {
    const { exec } = await buildReal(
      fakeDriver({ watchDocument: () => ({ read: () => SEEN, close: () => undefined }) }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"] }),
      ctx(),
    );
    expect(outcome.raw.document).toEqual({
      status: 200,
      url: "https://app.test/landed",
      headers: { "x-zone": "docs" },
    });
  });

  it("reports null when no main-frame response arrived, never a made-up status", async () => {
    const { exec } = await buildReal(
      fakeDriver({ watchDocument: () => ({ read: () => null, close: () => undefined }) }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"] }),
      ctx(),
    );
    expect(outcome.raw.document).toBeNull();
  });

  it("a plain goto opens no record and carries no document", async () => {
    const watchDocument = vi.fn(() => ({ read: () => SEEN, close: () => undefined }));
    const { exec } = await buildReal(fakeDriver({ watchDocument }));
    const outcome = await exec.execute(webExecutor.actions.goto("/"), ctx());
    expect(watchDocument).not.toHaveBeenCalled();
    expect(Object.keys(outcome.raw).sort()).toEqual(["settled", "url"]);
  });

  it("closes the record when the navigation fails", async () => {
    const close = vi.fn();
    const { exec } = await buildReal(
      fakeDriver({
        watchDocument: () => ({ read: () => SEEN, close }),
        goto: async () => {
          throw new Error("net::ERR_CONNECTION_REFUSED");
        },
      }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"], timeoutMs: 200 }),
      ctx(),
    );
    expect(outcome.status).not.toBe("completed");
    expect(close).toHaveBeenCalled();
  });

  it("fails before opening anything when responses cannot be observed", async () => {
    const goto = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ goto }));
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"] }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(goto).not.toHaveBeenCalled();
  });

  it("fails before opening anything when network observation is refused", async () => {
    const goto = vi.fn(async () => undefined);
    const refused = Promise.reject(new Error("no network domain"));
    refused.catch(() => undefined);
    const { exec } = await buildReal(
      fakeDriver({
        goto,
        networkReady: refused,
        watchDocument: () => ({ read: () => SEEN, close: () => undefined }),
      }),
    );
    const outcome = await exec.execute(
      webExecutor.actions.goto("/", { documentHeaders: ["x-zone"] }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(goto).not.toHaveBeenCalled();
  });

  it.each([
    ["set-cookie"],
    ["authorization"],
    ["cookie"],
    ["x-auth-token"],
    ["x-api-key"],
    ["location"],
    ["link"],
    ["content-location"],
    ["report-to"],
    ["reporting-endpoints"],
    ["refresh"],
    ["x-secret"],
    ["x-session-id"],
    ["x-signature"],
    ["x-csrf-token"],
    ["x-credential-id"],
    ["X-Zone"],
    ["has space"],
    [""],
  ])("refuses the header %j at the constructor and on the wire", async (name) => {
    expect(() => webExecutor.actions.goto("/", { documentHeaders: [name] })).toThrow(
      /documentHeaders requires/,
    );
    const goto = vi.fn(async () => undefined);
    const { exec } = await buildReal(
      fakeDriver({ goto, watchDocument: () => ({ read: () => SEEN, close: () => undefined }) }),
    );
    const outcome = await exec.execute(gotoWire([name]), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/documentHeaders requires/);
    expect(goto).not.toHaveBeenCalled();
  });

  it("refuses an empty list", () => {
    expect(() => webExecutor.actions.goto("/", { documentHeaders: [] })).toThrow(
      /documentHeaders requires/,
    );
  });
});

describe("web.click awaitResponse requestFields", () => {
  const wire = (requestFields: unknown) =>
    ({
      executor: "web",
      kind: "click",
      payload: {
        selector: "#agree",
        timeoutMs: null,
        label: null,
        awaitResponse: { method: "POST", urlPath: "/consent", timeoutMs: 100, requestFields },
      },
    }) as ReturnType<typeof webExecutor.actions.click>;

  function pressSendsBody(postData: string, outcome: "answered" | "failed" = "answered") {
    const watch = createResponseWatch();
    return fakeDriver({
      watchResponses: (match) => watch.begin(match),
      interact: async () => {
        watch.requestWillBeSent({
          requestId: "1",
          request: { url: "https://app.test/consent", method: "POST", postData },
        });
        if (outcome === "failed") watch.loadingFailed({ requestId: "1" });
        else watch.responseReceived({ requestId: "1", response: { status: 201 } });
      },
    });
  }

  it("keeps the field when the request got no response", async () => {
    const { exec } = await buildReal(pressSendsBody('{"terms_version":"v3"}', "failed"));
    const outcome = await exec.execute(wire(["terms_version"]), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.response).toMatchObject({
      status: 0,
      failed: true,
      requestFields: { terms_version: "v3" },
    });
  });

  it("reports an empty record for an unreadable body, and the click still completes", async () => {
    const { exec } = await buildReal(pressSendsBody("not json"));
    const outcome = await exec.execute(wire(["terms_version"]), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.response?.requestFields).toEqual({});
  });

  it("returns the named field beside the status", async () => {
    const { exec } = await buildReal(
      pressSendsBody(JSON.stringify({ terms_version: "v3", token: "secret" })),
    );
    const outcome = await exec.execute(wire(["terms_version"]), ctx());
    expect(outcome.status).toBe("completed");
    expect(
      z
        .strictObject({
          clicked: z.literal(true),
          response: z.strictObject({
            status: z.number(),
            method: z.string(),
            urlPath: z.string(),
            failed: z.boolean(),
            requestFields: z.strictObject({ terms_version: z.string() }),
          }),
        })
        .parse(outcome.raw).response.requestFields,
    ).toEqual({ terms_version: "v3" });
  });

  it("a click that asked for none has no requestFields", async () => {
    const { exec } = await buildReal(pressSendsBody('{"terms_version":"v3"}'));
    const outcome = await exec.execute(
      webExecutor.actions.click("#agree", {
        awaitResponse: { method: "POST", urlPath: "/consent", timeoutMs: 100 },
      }),
      ctx(),
    );
    expect(outcome.raw.response).not.toHaveProperty("requestFields");
  });

  it.each([
    [[]],
    [["has space"]],
    [["a/b"]],
    [["password"]],
    [["access_token"]],
    [["apiKey"]],
    [["sessionId"]],
    ["terms_version"],
    [Array(17).fill("a")],
  ])("refuses requestFields %j before any press", async (fields) => {
    const interact = vi.fn(async () => undefined);
    const { exec } = await buildReal(
      fakeDriver({ interact, watchResponses: createResponseWatch().begin }),
    );
    const outcome = await exec.execute(wire(fields), ctx());
    expect(outcome.status).toBe("failed");
    expect(interact).not.toHaveBeenCalled();
  });
});

describe("web.inspect readBrowserLog", () => {
  const OK = { ok: true, json: JSON.stringify({ text: "x" }) };
  const LOG: WebBrowserLog = {
    entries: [{ source: "security", level: "error", text: "Refused to connect" }],
    truncated: false,
  };
  const readBody = (readBrowserLog: true | undefined = true) =>
    webExecutor.actions.inspect("body", {
      project: "(root) => ({ text: root.textContent })",
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      ...(readBrowserLog ? { readBrowserLog } : {}),
    });

  it("returns the log with the inspection's own data", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => OK, readBrowserLog: async () => LOG }),
    );
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.status).toBe("completed");
    expect(
      z
        .strictObject({
          data: z.strictObject({ text: z.string() }),
          browserLog: z.strictObject({
            entries: z.array(
              z.strictObject({ source: z.string(), level: z.string(), text: z.string() }),
            ),
            truncated: z.boolean(),
          }),
        })
        .parse(outcome.raw).browserLog,
    ).toEqual(LOG);
  });

  it("reads the log after the inspection", async () => {
    const order: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          order.push("inspect");
          return OK;
        },
        readBrowserLog: async () => {
          order.push("log");
          return LOG;
        },
      }),
    );
    await exec.execute(readBody(), ctx());
    expect(order).toEqual(["inspect", "log"]);
  });

  it("fails, never claiming an empty log, when the browser has no log to read", async () => {
    const evaluate = vi.fn(async () => OK);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/requires a browser session with a CDP log/);
    expect(outcome.raw.browserLog).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("fails, never claiming an empty log, when the log cannot start", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => OK,
        readBrowserLog: async () => {
          throw new Error("Log.enable refused");
        },
      }),
    );
    const outcome = await exec.execute(readBody(), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/Log\.enable refused/);
    expect(outcome.raw.browserLog).toBeUndefined();
  });

  it("times out, never claiming an empty log, when the log read never settles", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => OK,
        readBrowserLog: () => new Promise<WebBrowserLog>(() => undefined),
      }),
    );
    const action = readBody();
    const outcome = await exec.execute(
      { ...action, payload: { ...action.payload, timeoutMs: 30 } } as typeof action,
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.browserLog).toBeUndefined();
  });

  it("a plain inspection never starts the log", async () => {
    const readBrowserLog = vi.fn(async () => LOG);
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => OK, readBrowserLog }));
    const outcome = await exec.execute(
      webExecutor.actions.inspect("body", {
        project: "(root) => ({ text: root.textContent })",
        schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      }),
      ctx(),
    );
    expect(readBrowserLog).not.toHaveBeenCalled();
    expect(Object.keys(outcome.raw)).toEqual(["data"]);
  });

  it("refuses a malformed readBrowserLog on the wire", async () => {
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => OK }));
    const action = readBody();
    const outcome = await exec.execute(
      {
        ...action,
        payload: { ...action.payload, readBrowserLog: false },
      } as unknown as typeof action,
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.failureMessage).toMatch(/requires selector, projection/);
  });
});

describe("web.click awaitResponse", () => {
  const REACT = { method: "POST", urlPath: "/rooms/react", timeoutMs: 500 };
  const clickedWithResponse = z.strictObject({
    clicked: z.literal(true),
    response: z.strictObject({
      status: z.number(),
      method: z.string(),
      urlPath: z.string(),
      failed: z.boolean(),
    }),
  });

  /** What the page does when pressed: send these requests, then answer them
   *  (a status), fail them (`"failed"`), or leave them open (`"open"`). */
  type Sent = [id: string, url: string, outcome: number | "failed" | "open"];

  function pressSends(
    requests: Sent[],
    order: string[] = [],
    networkReady: Promise<void> = Promise.resolve(),
  ) {
    const watch = createResponseWatch();
    let closed = 0;
    const driver = fakeDriver({
      networkReady,
      watchResponses: (match) => {
        order.push("cursor");
        const cursor = watch.begin(match);
        return {
          wait: cursor.wait,
          close: () => {
            closed += 1;
            cursor.close();
          },
        };
      },
      interact: async () => {
        order.push("press");
        for (const [id, url, outcome] of requests) {
          watch.requestWillBeSent({ requestId: id, request: { method: "POST", url } });
          if (outcome === "failed") watch.loadingFailed({ requestId: id });
          else if (outcome !== "open")
            watch.responseReceived({ requestId: id, response: { url, status: outcome } });
        }
      },
    });
    return { driver, watch, closed: () => closed };
  }

  it("returns the status of the response its own press caused, opening the cursor first", async () => {
    const order: string[] = [];
    const { driver, closed } = pressSends([["r1", "https://app.example/rooms/react", 202]], order);
    const { exec } = await buildReal(driver);
    const out = await exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("completed");
    expect(clickedWithResponse.parse(out.raw).response).toEqual({
      status: 202,
      method: "POST",
      urlPath: "/rooms/react",
      failed: false,
    });
    expect(order).toEqual(["cursor", "press"]);
    expect(closed()).toBe(1);
  });

  it("returns a 4xx as a status, not as a click failure", async () => {
    const { driver } = pressSends([["r1", "https://app.example/rooms/react", 403]]);
    const { exec } = await buildReal(driver);
    const out = await exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("completed");
    expect(clickedWithResponse.parse(out.raw).response.status).toBe(403);
  });

  it("maps a request that got no response to failed, status 0", async () => {
    const { driver } = pressSends([["r1", "https://app.example/rooms/react", "failed"]]);
    const { exec } = await buildReal(driver);
    const out = await exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("completed");
    expect(clickedWithResponse.parse(out.raw).response).toEqual({
      status: 0,
      method: "POST",
      urlPath: "/rooms/react",
      failed: true,
    });
  });

  it("fails loudly, listing what it saw (redacted), when no matching response arrives", async () => {
    vi.useFakeTimers();
    try {
      const { driver, closed } = pressSends([
        ["r1", "https://app.example/rooms/other?t=secret-token", 200],
      ]);
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.click("#react", { awaitResponse: REACT }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(REACT.timeoutMs);
      const out = await pending;
      expect(out.status).toBe("failed");
      const failure = (out.diagnostics ?? []).find((d) => d.code === "attest.web.action-failed");
      expect(failure?.message).toBe(
        "no POST /rooms/react response within 500 ms after the press; requests seen: POST https://app.example/rooms/other?<redacted> (200)",
      );
      expect(closed()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails loudly when the request the press caused never answers", async () => {
    vi.useFakeTimers();
    try {
      const { driver } = pressSends([["r1", "https://app.example/rooms/react", "open"]]);
      const { exec } = await buildReal(driver);
      const pending = exec.execute(
        webExecutor.actions.click("#react", { awaitResponse: REACT }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(REACT.timeoutMs);
      const out = await pending;
      expect(out.status).toBe("failed");
      expect(out.diagnostics?.find((d) => d.code === "attest.web.action-failed")?.message).toBe(
        "the POST /rooms/react request the press caused got no response within 500 ms",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses before pressing when the session's network events cannot flow", async () => {
    const order: string[] = [];
    const refused = Promise.reject(new Error("target refused the domain"));
    refused.catch(() => undefined);
    const { driver } = pressSends([["r1", "https://app.example/rooms/react", 202]], order, refused);
    const { exec } = await buildReal(driver);
    const out = await exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("failed");
    expect(out.diagnostics?.find((d) => d.code === "attest.web.action-failed")?.message).toBe(
      "web.click awaitResponse cannot observe network responses in this session (target refused the domain); nothing was pressed",
    );
    expect(order).toEqual([]);
  });

  it("presses only once the session's network events are known to flow", async () => {
    const order: string[] = [];
    let ready: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      ready = () => {
        order.push("ready");
        resolve();
      };
    });
    const { driver } = pressSends([["r1", "https://app.example/rooms/react", 202]], order, pending);
    const { exec } = await buildReal(driver);
    const clicking = exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    await flush();
    expect(order).toEqual([]);
    ready();
    const out = await clicking;
    expect(out.status).toBe("completed");
    expect(order).toEqual(["ready", "cursor", "press"]);
  });

  it("ends the wait when the invocation aborts, closing the cursor once", async () => {
    const { driver, closed } = pressSends([["r1", "https://app.example/rooms/react", "open"]]);
    const { exec } = await buildReal(driver);
    const abort = new AbortController();
    const pending = exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: { ...REACT, timeoutMs: 60_000 } }),
      ctx(abort.signal),
    );
    await flush();
    abort.abort();
    const out = await pending;
    expect(out.status).toBe("timeout");
    expect(closed()).toBe(1);
  });

  it("refuses a browser that cannot observe responses, before pressing", async () => {
    const interact = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ interact }));
    const out = await exec.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("failed");
    expect(out.diagnostics?.map((d) => d.message).join("\n")).toContain(
      "web.click awaitResponse requires a browser session that observes network responses",
    );
    expect(interact).not.toHaveBeenCalled();
  });

  it("opens no cursor for a plain click, and closes it when the press fails", async () => {
    const order: string[] = [];
    const { driver } = pressSends([], order);
    const { exec } = await buildReal(driver);
    expect((await exec.execute(webExecutor.actions.click("#x"), ctx())).status).toBe("completed");
    expect(order).toEqual(["press"]);

    let closed = 0;
    const { exec: failing } = await buildReal(
      fakeDriver({
        watchResponses: () => ({
          wait: async () => ({ matched: false, started: false, seen: [] }),
          close: () => {
            closed += 1;
          },
        }),
        interact: async () => {
          throw new Error("press failed");
        },
      }),
    );
    const out = await failing.execute(
      webExecutor.actions.click("#react", { awaitResponse: REACT }),
      ctx(),
    );
    expect(out.status).toBe("failed");
    expect(closed).toBe(1);
  });

  it("validates awaitResponse on the constructor and the wire, canonical paths only", async () => {
    expect(
      webExecutor.actions.click("#react", { awaitResponse: REACT }).payload.awaitResponse,
    ).toEqual(REACT);
    expect(
      webExecutor.actions.click("#react", { awaitResponse: { ...REACT, urlPath: "/a%20b" } })
        .payload.awaitResponse?.urlPath,
    ).toBe("/a%20b");
    for (const awaitResponse of [
      { ...REACT, method: "PO ST" },
      { ...REACT, urlPath: "join/react" },
      // Paths `URL.pathname` would never reproduce exactly: they could never match.
      { ...REACT, urlPath: "/rooms/react?x=1" },
      { ...REACT, urlPath: "/rooms/react#f" },
      { ...REACT, urlPath: "/a b" },
      { ...REACT, urlPath: "/a/../b" },
      { ...REACT, urlPath: "/a/./b" },
      { ...REACT, timeoutMs: 0 },
      { ...REACT, extra: true },
    ])
      expect(() => webExecutor.actions.click("#react", { awaitResponse } as never)).toThrow(
        /valid payload/,
      );
    // A response-capable driver, so only the payload check can stop this
    // click: without the canonical-path rule it would press and open a cursor.
    const interact = vi.fn(async () => undefined);
    const watchResponses = vi.fn(() => ({
      wait: async () => ({ matched: false as const, started: false, seen: [] }),
      close: () => undefined,
    }));
    const { exec } = await buildReal(fakeDriver({ interact, watchResponses }));
    const wire = await exec.execute(
      {
        executor: "web",
        kind: "click",
        payload: {
          selector: "#react",
          timeoutMs: null,
          label: null,
          awaitResponse: { ...REACT, urlPath: "/a/../b" },
        },
      } as never,
      ctx(),
    );
    expect(wire.status).toBe("failed");
    expect(wire.diagnostics?.map((d) => d.message)).toContain(
      "web.click requires a CSS selector and valid payload/options",
    );
    expect(watchResponses).not.toHaveBeenCalled();
    expect(interact).not.toHaveBeenCalled();
  });
});

describe("native web interaction contracts and lifecycle", () => {
  it("normalizes constructors, refuses malformed wire input and never coerces fill text", async () => {
    const clickSchema = z.strictObject({
      executor: z.literal("web"),
      kind: z.literal("click"),
      payload: z.strictObject({
        selector: z.string(),
        timeoutMs: z.number().nullable(),
        label: z.string().nullable(),
      }),
    });
    expect(clickSchema.parse(webExecutor.actions.click("#save"))).toEqual({
      executor: "web",
      kind: "click",
      payload: { selector: "#save", timeoutMs: null, label: null },
    });
    expect(
      clickSchema.parse(webExecutor.actions.click("#save", { timeoutMs: 7, label: "Save" }))
        .payload,
    ).toEqual({ selector: "#save", timeoutMs: 7, label: "Save" });
    const calls = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ interact: calls }));
    for (const payload of [
      null,
      {},
      { selector: "", timeoutMs: null, label: null },
      { selector: "#x", value: 123, timeoutMs: null, label: null },
      { selector: "#x", value: "private", timeoutMs: 0, label: null },
      { selector: "#x", value: "private", timeoutMs: Number.POSITIVE_INFINITY, label: null },
      { selector: "#x", value: "private", timeoutMs: null, label: 9 },
      { selector: "#x", value: "private", timeoutMs: null, label: null, extra: true },
    ]) {
      const result = await exec.execute({ executor: "web", kind: "fill", payload } as never, ctx());
      expect(result.status).toBe("failed");
      expect(z.strictObject({ filled: z.literal(false) }).parse(result.raw).filled).toBe(false);
      expect(result.diagnostics?.[0]?.message).not.toContain("private");
    }
    expect(calls).not.toHaveBeenCalled();
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, 1.5])
      expect(() => webExecutor.actions.click("#save", { timeoutMs })).toThrow(/valid payload/);
    expect(() => webExecutor.actions.fill("#x", 123 as never)).toThrow(/valid payload/);
    expect(() => webExecutor.actions.fill(" ", "")).toThrow(/CSS selector/);
    expect(webExecutor.actions.fill("#x", "").payload.value).toBe("");
  });

  it("validates and forwards optional fill verification across SDK and wire dispatch", async () => {
    const schema = z.strictObject({
      executor: z.literal("web"),
      kind: z.literal("fill"),
      payload: z.strictObject({
        selector: z.string(),
        value: z.string(),
        timeoutMs: z.number().nullable(),
        label: z.string().nullable(),
        verifyValue: z.boolean().optional(),
      }),
    });
    const interact = vi.fn<NonNullable<FakeDriver["page"]["interact"]>>(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ interact }));
    for (const verifyValue of [undefined, true, false]) {
      const action = schema.parse(
        JSON.parse(JSON.stringify(webExecutor.actions.fill("#field", "value", { verifyValue }))),
      );
      expect(action.payload).toEqual({
        selector: "#field",
        value: "value",
        timeoutMs: null,
        label: null,
        ...(verifyValue === undefined ? {} : { verifyValue }),
      });
      const result = await exec.execute(action, ctx());
      expect(result.status).toBe("completed");
      expect(interact).toHaveBeenLastCalledWith(
        "fill",
        "#field",
        "value",
        expect.any(AbortSignal),
        verifyValue ?? true,
      );
    }
    interact.mockClear();
    for (const verifyValue of [null, "false", 0, {}, []]) {
      expect(() =>
        webExecutor.actions.fill("#field", "private", { verifyValue: verifyValue as never }),
      ).toThrow(/valid payload/);
      const result = await exec.execute(
        {
          executor: "web",
          kind: "fill",
          payload: {
            selector: "#field",
            value: "private",
            timeoutMs: null,
            label: null,
            verifyValue,
          },
        } as never,
        ctx(),
      );
      expect(result.status).toBe("failed");
      expect(z.strictObject({ filled: z.literal(false) }).parse(result.raw).filled).toBe(false);
    }
    expect(interact).not.toHaveBeenCalled();
  });

  it("refuses simulated and incapable browsers without invented success", async () => {
    for (const exec of [await build(), (await buildReal(fakeDriver())).exec]) {
      for (const action of [webExecutor.actions.click("#x"), webExecutor.actions.fill("#x", "")]) {
        const out = await exec.execute(action, ctx());
        expect(out.status).toBe("failed");
        expect(out.subAction?.llm).toBeUndefined();
      }
    }
  });

  it("records one native subaction without fill text or LLM attribution, even when capture fails", async () => {
    const interact = vi.fn(async () => undefined);
    const { exec } = await buildReal(
      fakeDriver({
        interact,
        screenshot: async () => {
          throw new Error("do-not-record");
        },
      }),
    );
    const result = await exec.execute(
      webExecutor.actions.fill("#name", "do-not-record", { label: "Name" }),
      ctx(),
    );
    expect(result.status).toBe("completed");
    expect(z.strictObject({ filled: z.literal(true) }).parse(result.raw).filled).toBe(true);
    expect(result.subAction).toEqual({ label: "Name", cacheStatus: "bypass" });
    expect(result.llm).toEqual([]);
    expect(result.evidence?.some((ref) => ref.kind === "screenshot")).toBe(false);
    expect(result.diagnostics?.some((diag) => diag.code === WEB_EVIDENCE_WRITE_FAILED)).toBe(true);
    expect(interact).toHaveBeenCalledTimes(1);
    for (const diag of result.diagnostics ?? [])
      expect(diag.message).not.toContain("do-not-record");
  });

  it("cancels before mutation without touching the browser", async () => {
    const interact = vi.fn(async () => undefined);
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const { exec } = await buildReal(fakeDriver({ interact, screenshot }));
    const abort = new AbortController();
    abort.abort();
    const out = await exec.execute(webExecutor.actions.click("#x"), ctx(abort.signal));
    expect(out.status).toBe("timeout");
    expect(out.diagnostics?.some((d) => /invocation.*abort/.test(d.message))).toBe(true);
    expect(interact).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("bounds a queued action without letting its successor overtake an active browser operation", async () => {
    const expiration = new AbortController();
    const timer = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 7 ? expiration.signal : new AbortController().signal));
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const goto = vi.fn(async () => undefined);
    const interact = vi.fn(async () => {
      entered();
      await held;
    });
    try {
      const { exec } = await buildReal(fakeDriver({ interact, goto }));
      const first = exec.execute(webExecutor.actions.click("#first"), ctx());
      await started;
      const waiting = exec.execute(
        webExecutor.actions.fill("#next", "next", { timeoutMs: 7 }),
        ctx(),
      );
      const successor = exec.execute(webExecutor.actions.goto("/last"), ctx());
      expiration.abort();
      expect((await waiting).status).toBe("timeout");
      expect(goto).not.toHaveBeenCalled();
      release();
      expect((await first).status).toBe("completed");
      expect((await successor).status).toBe("completed");
      expect(interact).toHaveBeenCalledTimes(1);
      expect(goto).toHaveBeenCalledTimes(1);
    } finally {
      release();
      timer.mockRestore();
    }
  });

  it.each(["deadline", "invocation"])(
    "invalidates on an unsettled %s and blocks same-verb and queued dispatches",
    async (mode) => {
      const abort = new AbortController();
      const deadline = new AbortController();
      const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      let entered = () => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let finish = () => {};
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let sideEffects = 0;
      const close = vi.fn(async () => undefined);
      const goto = vi.fn(async () => undefined);
      const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
      const interact = vi.fn(async (_kind, _selector, _value, signal: AbortSignal) => {
        entered();
        await held;
        // The resource must also remain invalid if an incapable operation ignores
        // cancellation and settles late; a false result cannot promise no effect.
        if (!signal.aborted) sideEffects++;
      });
      try {
        const { exec, resource } = await buildReal(
          fakeDriver({ interact, goto, screenshot }),
          {},
          { close },
        );
        const otherLease = await createWebExecutor(
          webExecutor.defaults,
          createFixedSessionResources({ browser: resource }),
        );
        const pending = exec.execute(webExecutor.actions.click("#x"), ctx(abort.signal));
        await started;
        const queued = exec.execute(webExecutor.actions.goto("/queued"), ctx());
        (mode === "deadline" ? deadline : abort).abort();
        const result = await pending;
        expect(result.status).toBe("timeout");
        expect(
          result.diagnostics?.some((d) =>
            d.message.includes(mode === "deadline" ? "deadline" : "aborted"),
          ),
        ).toBe(true);
        expect(resource.operations?.invalid).toBe(true);
        expect((await queued).status).toBe("failed");
        expect(
          (await otherLease.execute(webExecutor.actions.goto("/other-lease"), ctx())).status,
        ).toBe("failed");
        expect(
          (await exec.execute(webExecutor.actions.fill("#x", "later"), ctx())).status,
        ).not.toBe("completed");
        finish();
        await held;
        await Promise.resolve();
        expect(sideEffects).toBe(0);
        expect(close).toHaveBeenCalledTimes(1);
        expect(goto).not.toHaveBeenCalled();
        expect(screenshot).not.toHaveBeenCalled();
        expect(interact).toHaveBeenCalledTimes(1);
      } finally {
        finish();
        timer.mockRestore();
      }
    },
  );
});

// These schemas are independent of the executor's input parser: a wire-shape
// regression must fail here even if its constructor and dispatch agree on it.
const webURLWaitActionSchema = z.strictObject({
  executor: z.literal("web"),
  kind: z.literal("waitForURL"),
  payload: z.strictObject({
    url: z.string().nullable(),
    pattern: z.strictObject({ source: z.string(), flags: z.string() }).nullable(),
    timeoutMs: z.number().nullable(),
    label: z.string().nullable(),
  }),
});
const webURLWaitRawSchema = z.strictObject({
  satisfied: z.boolean(),
  url: z.string(),
  waitedMs: z.number().nonnegative(),
});
const webURLWaitOutcomeSchema = z.strictObject({
  status: z.enum(["completed", "timeout", "failed"]),
  raw: webURLWaitRawSchema,
  evidence: z.array(evidenceRefSchema).optional(),
  diagnostics: z.array(diagnosticSchema).optional(),
  llm: z.array(z.never()).optional(),
  subAction: z.strictObject({
    label: z.string(),
    cacheStatus: z.literal("bypass"),
    failureMessage: z.string().optional(),
  }),
});
function parsedURLWait(outcome: unknown) {
  return webURLWaitOutcomeSchema.parse(JSON.parse(JSON.stringify(outcome)));
}
function urlWaitErrors(outcome: ReturnType<typeof parsedURLWait>) {
  return outcome.diagnostics?.filter((d) => d.severity === "error").map((d) => d.code) ?? [];
}
// Execute the actual transported fixture's validator. Transpiling erases its
// type-only SDK imports, just as the guest loader does, and keeps this suite
// from accidentally giving a portable driver a host-only runtime import.
const consumerModule = ts.transpileModule(
  readFileSync(
    new URL("../fixtures/shuru-web-url-app/acceptance/drivers/web/site.ts", import.meta.url),
    "utf8",
  ),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const { classifyURLWait } = new Function("exports", `${consumerModule}\nreturn exports;`)({}) as {
  classifyURLWait(value: unknown): "matched" | "unmatched" | "stop";
};
function wireURLWait(payload: unknown): WebWaitForURLAction {
  return { executor: "web", kind: "waitForURL", payload } as WebWaitForURLAction;
}
function textualLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textualLeaves);
  if (value && typeof value === "object") return Object.values(value).flatMap(textualLeaves);
  return [];
}

const URL_WAIT_DESTINATION = "https://app.example/team/team_123?flow=signup#ready";
const INVALID_URL_WAIT_INPUTS = [
  ["missing", undefined],
  ["null", null],
  ["empty", ""],
  ["relative", "team/team_123"],
  ["root-relative", "/team/team_123"],
  ["protocol-relative", "//app.example/team/team_123"],
  ["backslash authority", "\\\\app.example/team/team_123"],
  ["slash-backslash authority", "/\\app.example/team/team_123"],
  ["backslash-slash authority", "\\/app.example/team/team_123"],
  ["invalid URL", "https://[broken"],
  ["numeric", 42],
  ["callback", () => true],
  ["RegExp instance", /team_123/],
  ["missing pattern source", {}],
  ["empty pattern source", { source: "" }],
  ["non-string pattern source", { source: 4 }],
  ["malformed pattern", { source: "[" }],
  ["global flag", { source: "team", flags: "g" }],
  ["sticky flag", { source: "team", flags: "y" }],
  ["unknown flag", { source: "team", flags: "d" }],
  ["duplicate flag", { source: "team", flags: "ii" }],
  ["invalid flags type", { source: "team", flags: 2 }],
] as const;

describe("web executor — URL wait public and wire contract", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }),
  );
  afterEach(() => vi.useRealTimers());
  it("serializesExactAndPatternConditionsWithExplicitInactiveFields", () => {
    expect(
      webURLWaitActionSchema.parse(
        JSON.parse(JSON.stringify(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION))),
      ),
    ).toEqual({
      executor: "web",
      kind: "waitForURL",
      payload: { url: URL_WAIT_DESTINATION, pattern: null, timeoutMs: null, label: null },
    });
    expect(
      webURLWaitActionSchema.parse(
        JSON.parse(
          JSON.stringify(
            webExecutor.actions.waitForURL(
              { source: "team_[0-9]+" },
              { timeoutMs: 123, label: "Await team" },
            ),
          ),
        ),
      ),
    ).toEqual({
      executor: "web",
      kind: "waitForURL",
      payload: {
        url: null,
        pattern: { source: "team_[0-9]+", flags: "" },
        timeoutMs: 123,
        label: "Await team",
      },
    });
  });

  it.each(INVALID_URL_WAIT_INPUTS)("rejectsConstructorCondition: %s", (_name, expected) => {
    expect(() => webExecutor.actions.waitForURL(expected as never)).toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100", null])(
    "rejectsConstructorTimeout: %s",
    (timeoutMs) => {
      expect(() =>
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: timeoutMs as number }),
      ).toThrow();
    },
  );

  it.each(["", "i", "m", "s", "u", "imsu"])("acceptsAllowedPatternFlags: %s", (flags) => {
    const action = webURLWaitActionSchema.parse(
      webExecutor.actions.waitForURL({ source: "team", flags }),
    );
    expect(action.payload.pattern).toEqual({ source: "team", flags });
  });

  it.each([
    {},
    { url: null, pattern: null },
    { url: URL_WAIT_DESTINATION, pattern: { source: "team" } },
    ...INVALID_URL_WAIT_INPUTS.filter(([, input]) => typeof input !== "function").map(
      ([, input]) =>
        typeof input === "object" && input !== null ? { pattern: input } : { url: input },
    ),
    ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100"].map((timeoutMs) => ({
      url: URL_WAIT_DESTINATION,
      timeoutMs,
    })),
    { url: URL_WAIT_DESTINATION, label: 3 },
  ])("rejectsInvalidWireBeforeAnyBrowserObservation: %j", async (payload) => {
    const evaluate = vi.fn(async () => URL_WAIT_DESTINATION);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const outcome = parsedURLWait(await exec.execute(wireURLWait(payload), ctx()));
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("normalizesOmittedWireFieldsAndUsesConfigOrActionTimeout", async () => {
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION }), {
      timeoutMs: 789,
    });
    for (const [payload, expectedTimeout] of [
      [{ url: URL_WAIT_DESTINATION }, 789],
      [{ pattern: { source: "team_123" }, timeoutMs: 321, label: "Await team" }, 321],
    ] as const) {
      const outcome = parsedURLWait(await exec.execute(wireURLWait(payload), ctx()));
      expect(outcome.status).toBe("completed");
      expect(
        detailOf(outcome.diagnostics, "attest.web.dispatch", dispatchDetail).effectiveTimeoutMs,
      ).toBe(expectedTimeout);
    }
  });

  it("refusesSimulatedAndIncapableBrowserCoverageWithoutInventingAURL", async () => {
    const simulated = await build();
    const incapable = await buildReal(fakeDriver());
    for (const exec of [simulated, incapable.exec]) {
      const outcome = parsedURLWait(
        await exec.execute(
          webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { label: "Await team" }),
          ctx(),
        ),
      );
      expect(outcome.status).toBe("failed");
      expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
      expect(outcome.diagnostics?.some((d) => d.severity === "error")).toBe(true);
      expect(outcome.subAction.label).toBe("Await team");
    }
  });
});

describe("web executor — live URL observation and deadlines", () => {
  beforeEach(() => {
    // Include the monotonic clock so a wall-clock jump cannot renew a budget.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
  });
  afterEach(() => vi.useRealTimers());

  it("acceptsAnAlreadyMatchingLiveDocumentImmediatelyWithoutNavigationOrModelCalls", async () => {
    const location = { href: URL_WAIT_DESTINATION };
    const goto = vi.fn(async () => undefined);
    const act = vi.fn(async () => okActResult());
    const extract = vi.fn(async () => ({}));
    const load = vi.fn(async () => undefined);
    const evaluate = vi.fn(async (expression: string) => {
      // Run the authored expression against a controlled location; merely
      // returning the target would also green a broken constant-expression read.
      return new Function("location", "window", `return (${expression});`)(location, { location });
    });
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ evaluate, goto, act, extract, waitForLoadState: load }),
    );
    const outcome = parsedURLWait(
      await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({
      satisfied: true,
      url: "https://app.example/team/team_123",
      waitedMs: 0,
    });
    expect(evaluate).toHaveBeenCalledTimes(1);
    for (const prohibited of [goto, act, extract, load]) expect(prohibited).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
    for (const ref of outcome.evidence ?? [])
      expect(readFileSync(join(artifactsDir, ref.path))).toEqual(SCREENSHOT_BYTES);
  });

  it("observesADecoyThenTheDestinationAndRetainsNoQuietnessOrReadinessClaim", async () => {
    let appReady = false;
    let live = "https://app.example/decoy";
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => live }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 1_000 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(0);
    live = URL_WAIT_DESTINATION;
    await vi.advanceTimersByTimeAsync(100);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.satisfied).toBe(true);
    expect(outcome.raw.waitedMs).toBe(100);
    expect(appReady).toBe(false);
    live = "https://app.example/later";
    appReady = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.raw).toEqual({
      satisfied: true,
      url: "https://app.example/team/team_123",
      waitedMs: 100,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["origin", "https://other.example/team/team_123?flow=signup#ready"],
    ["path", "https://app.example/team/team_124?flow=signup#ready"],
    ["path case", "https://app.example/TEAM/team_123?flow=signup#ready"],
    ["trailing slash", "https://app.example/team/team_123/?flow=signup#ready"],
    ["query", "https://app.example/team/team_123?flow=login#ready"],
    ["fragment", "https://app.example/team/team_123?flow=signup#pending"],
  ])("exactComparisonRejectsDifferent%s", async (_dimension, observed) => {
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => observed }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(500);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({
      satisfied: false,
      url: sanitizeSettledUrl(observed),
      waitedMs: 500,
    });
  });

  it("usesStandardURLCanonicalizationWithoutReorderingQueryParameters", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => "https://app.example/team?a=1&b=2#ready" }),
    );
    const canonical = parsedURLWait(
      await exec.execute(
        webExecutor.actions.waitForURL("HTTPS://APP.EXAMPLE:443/x/../team?a=1&b=2#ready"),
        ctx(),
      ),
    );
    expect(canonical.status).toBe("completed");
    const pending = exec.execute(
      webExecutor.actions.waitForURL("https://app.example/team?b=2&a=1#ready", { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(parsedURLWait(await pending).status).toBe("timeout");
  });

  it.each([
    [{ source: "team_123" }, true],
    [{ source: "^team_123$" }, false],
    [{ source: "^https://app[.]example/team/team_123[?]flow=signup#ready$" }, true],
    [{ source: "^HTTPS://APP[.]EXAMPLE/TEAM/TEAM_123[?]FLOW=SIGNUP#READY$", flags: "i" }, true],
  ] as const)(
    "matchesFullUnsanitizedURLUsingOrdinaryRegexSemantics: %j",
    async (pattern, satisfied) => {
      const { exec } = await buildReal(fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION }));
      const pending = exec.execute(
        webExecutor.actions.waitForURL(pattern, { timeoutMs: 500 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(satisfied ? 0 : 500);
      const outcome = parsedURLWait(await pending);
      expect(outcome.status).toBe(satisfied ? "completed" : "timeout");
      expect(outcome.raw.satisfied).toBe(satisfied);
    },
  );

  it("neverTrustsACachedRequestedDestinationOverTheLiveDocument", async () => {
    const urlOf = vi.fn(() => URL_WAIT_DESTINATION);
    const { exec } = await buildReal(
      fakeDriver({ urlOf, evaluate: async () => "https://app.example/old-document" }),
    );
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(500);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({
      satisfied: false,
      url: "https://app.example/old-document",
      waitedMs: 500,
    });
    expect(urlOf).not.toHaveBeenCalled();
  });

  it.each([
    "Target closed",
    "target closed before CDP response (sessionId=closed, targetId=gone)",
    "Protocol error: unexpected renderer fault",
  ])("closedOrFaultedPagesCannotPassFromRetainedCachedURLs: %s", async (message) => {
    const { evaluate, expressions } = scriptedEvaluate([new Error(message)]);
    const { exec } = await buildReal(fakeDriver({ url: URL_WAIT_DESTINATION, evaluate }));
    const outcome = parsedURLWait(
      await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
    expect(expressions).toHaveLength(1);
  });

  it.each([
    [
      "named timeout",
      Object.assign(new Error("CDP response deadline expired: private-timeout-detail"), {
        name: "TimeoutError",
      }),
    ],
    ["message timeout", new Error("Browser URL read timed out: private-timeout-detail")],
  ] as const)(
    "anEarlyBrowserReadTimeoutKeepsTheLastObservationAndAllowsSafeReuse: %s",
    async (_name, error) => {
      const { evaluate, expressions } = scriptedEvaluate([
        "https://app.example/last-observed?token=private-timeout-detail",
        error,
        URL_WAIT_DESTINATION,
      ]);
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(100);
      const outcome = parsedURLWait(await pending);
      expect(outcome.status).toBe("timeout");
      expect(outcome.raw).toEqual({
        satisfied: false,
        url: "https://app.example/last-observed",
        waitedMs: 100,
      });
      expect(expressions).toHaveLength(2);
      expect(outcome.diagnostics?.some((d) => d.code === "attest.web.timeout")).toBe(true);
      for (const text of textualLeaves(outcome))
        expect(text).not.toContain("private-timeout-detail");
      expect(vi.getTimerCount()).toBe(0);
      // A rejected library promise really settled: unlike a raced pending read,
      // it leaves no orphan that could overlap the next invocation's observation.
      const later = parsedURLWait(
        await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
      );
      expect(later.status).toBe("completed");
      expect(later.raw.satisfied).toBe(true);
      expect(expressions).toHaveLength(3);
    },
  );

  it.each([null, undefined, true, 23, {}, "", "not a URL"])(
    "rejectsMalformedLiveObservations: %j",
    async (observed) => {
      const { exec } = await buildReal(fakeDriver({ evaluate: async () => observed }));
      const outcome = parsedURLWait(
        await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
      );
      expect(outcome.status).toBe("failed");
      expect(outcome.raw.satisfied).toBe(false);
      expect(outcome.raw.url).toBe("");
    },
  );

  it("retriesRecognizedDocumentReplacementWithinTheOriginalDeadline", async () => {
    const { evaluate, expressions } = scriptedEvaluate([
      new Error(DESTROYED_CONTEXT),
      "https://app.example/decoy",
      URL_WAIT_DESTINATION,
    ]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 750 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(200);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.waitedMs).toBe(200);
    expect(expressions).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("continuousWrongNavigationAndReplacementNeverRenewTheDeadline", async () => {
    const { evaluate, expressions } = scriptedEvaluate([
      "https://app.example/first",
      new Error(DESTROYED_CONTEXT),
      "https://app.example/second",
      new Error(DESTROYED_CONTEXT),
    ]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 1_000 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({
      satisfied: false,
      url: "https://app.example/second",
      waitedMs: 1_000,
    });
    expect(expressions).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(expressions).toHaveLength(10);
    expect(vi.getTimerCount()).toBe(0);
  });

  // A Node timer measures its delay from libuv's cached loop time, so on a
  // busy loop it can fire a millisecond before performance.now() reaches it.
  // The last sleep before the deadline must still end the wait as an ordinary
  // non-match rather than start a read with no time left.
  it("aTimerFiringJustBeforeTheDeadlineStartsNoReadAndKeepsTheBrowser", async () => {
    const fakeTimeout = globalThis.setTimeout;
    const evaluate = vi.fn(
      () =>
        new Promise<string>((resolve) =>
          fakeTimeout(() => resolve("https://app.example/decoy"), 4),
        ),
    );
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate }), {}, { close });
    const early = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void, ms?: number) =>
        fakeTimeout(fn, ms !== undefined && ms > 1 ? ms - 1 : ms)) as typeof setTimeout);
    try {
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = parsedURLWait(await pending);
      expect(outcome.status).toBe("timeout");
      expect(urlWaitErrors(outcome)).toEqual(["attest.web.url-unmatched"]);
      expect(outcome.raw).toEqual({
        satisfied: false,
        url: "https://app.example/decoy",
        waitedMs: 500,
      });
      expect(outcome.evidence?.map((ref) => ref.kind)).toContain("screenshot");
      expect(evaluate).toHaveBeenCalledTimes(5);
      expect(close).not.toHaveBeenCalled();
    } finally {
      early.mockRestore();
    }
  });

  // On a loaded machine the poll can start a read with less time left than it
  // takes. Late by a few milliseconds is not wedged: the wait ends as an
  // ordinary non-match, and the late answer never counts.
  it("aReadThatSettlesJustAfterTheDeadlineIsNotWedgedAndCannotSatisfy", async () => {
    let reads = 0;
    const evaluate = vi.fn(async (): Promise<string> => {
      reads += 1;
      if (reads === 1) {
        // The poll's next read starts 2 ms before the deadline and takes 5 ms.
        vi.advanceTimersByTime(398);
        return "https://app.example/decoy";
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return URL_WAIT_DESTINATION;
    });
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate }), {}, { close });
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.satisfied).toBe(false);
    expect(outcome.raw.url).toBe("https://app.example/decoy");
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(outcome.evidence?.map((ref) => ref.kind)).toContain("screenshot");
    expect(close).not.toHaveBeenCalled();
  });

  it("aCrashWhileAnOverdueReadDrainsIsReportedAsTheCrash", async () => {
    const held = deferred<string>();
    const crash = new AbortController();
    const driver = fakeDriver({ evaluate: vi.fn(() => held.promise) });
    (driver.page as { crashSignal?: AbortSignal }).crashSignal = crash.signal;
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(driver, {}, { close });
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(600);
    crash.abort();
    await vi.advanceTimersByTimeAsync(0);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("failed");
    expect(close).toHaveBeenCalledTimes(1);
    held.resolve(URL_WAIT_DESTINATION);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.raw.satisfied).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aReadThatFailsJustAfterTheDeadlineStillEndsTheWaitAsATimeout", async () => {
    let reads = 0;
    const evaluate = vi.fn(async (): Promise<string> => {
      reads += 1;
      if (reads === 1) {
        vi.advanceTimersByTime(398);
        return "https://app.example/decoy";
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      throw new Error("browser read failed");
    });
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate }), {}, { close });
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(urlWaitErrors(outcome)).toEqual(["attest.web.timeout"]);
    expect(outcome.raw.url).toBe("https://app.example/decoy");
    expect(close).not.toHaveBeenCalled();
  });

  it("anAmbiguousNavigatedOrClosedReplyCannotSuppressATerminalClose", async () => {
    const { evaluate, expressions } = scriptedEvaluate([
      new Error("-32000 Inspected target navigated or closed"),
      new Error("target closed before CDP send"),
    ]);
    const { exec } = await buildReal(fakeDriver({ url: URL_WAIT_DESTINATION, evaluate }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 1_000 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(100);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.satisfied).toBe(false);
    expect(expressions).toHaveLength(1);
  });

  it("aQueuedWaitExpiresWithoutObservingOrInvalidatingTheActiveWait", async () => {
    const held = deferred<string>();
    const evaluate = vi.fn(() => held.promise);
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate }), {}, { close });
    const active = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(0);
    const queued = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, {
        timeoutMs: 100,
        label: "Await queued team",
      }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(100);
    const expired = parsedURLWait(await queued);
    expect(expired.status).toBe("timeout");
    expect(urlWaitErrors(expired)).toEqual(["attest.web.timeout"]);
    expect(expired.raw.satisfied).toBe(false);
    expect(expired.evidence).toEqual([]);
    expect(expired.subAction.label).toBe("Await queued team");
    expect(evaluate).toHaveBeenCalledTimes(1);
    held.resolve(URL_WAIT_DESTINATION);
    expect(parsedURLWait(await active).status).toBe("completed");
    const after = parsedURLWait(
      await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
    );
    expect(after.status).toBe("completed");
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("queuedCancellationDoesNotReadOrInvalidateTheActiveWait", async () => {
    const held = deferred<string>();
    const controller = new AbortController();
    const evaluate = vi.fn(() => held.promise);
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate, screenshot }), {}, { close });
    const action = webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 });
    const active = exec.execute(action, ctx());
    await vi.advanceTimersByTimeAsync(0);
    const queued = exec.execute(action, ctx(controller.signal));
    controller.abort();
    const outcome = parsedURLWait(await queued);
    expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
    expect(outcome.evidence).toEqual([]);
    expect(screenshot).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    held.resolve(URL_WAIT_DESTINATION);
    expect(parsedURLWait(await active).status).toBe("completed");
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["invalid", "simulated", "invalid-timeout"] as const)(
    "alreadyAbortedRefusalsRemainCancellation: %s",
    async (mode) => {
      const controller = new AbortController();
      controller.abort();
      const evaluate = vi.fn(async () => URL_WAIT_DESTINATION);
      const real = await buildReal(
        fakeDriver({ evaluate }),
        mode === "invalid-timeout" ? { timeoutMs: 2_147_483_648 } : {},
      );
      const exec = mode === "simulated" ? await build() : real.exec;
      const action =
        mode === "invalid" ? wireURLWait({}) : webExecutor.actions.waitForURL(URL_WAIT_DESTINATION);
      const outcome = parsedURLWait(await exec.execute(action, ctx(controller.signal)));
      expect(outcome.status).toBe("timeout");
      expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
      expect(outcome.raw.satisfied).toBe(false);
      expect(evaluate).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["abort-first", "reject-first"] as const)(
    "rejectionRacingCancellationHasAnAbortCode: %s",
    async (order) => {
      const held = deferred<string>();
      const controller = new AbortController();
      const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
      const { exec } = await buildReal(fakeDriver({ evaluate: () => held.promise, screenshot }));
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION),
        ctx(controller.signal),
      );
      await vi.advanceTimersByTimeAsync(0);
      if (order === "abort-first") controller.abort();
      held.reject(new Error("read failure with private credentials"));
      controller.abort();
      const outcome = parsedURLWait(await pending);
      expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
      expect(outcome.raw.satisfied).toBe(false);
      expect(screenshot).not.toHaveBeenCalled();
      for (const text of textualLeaves(outcome)) expect(text).not.toContain("private credentials");
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["wedged", "failed", "library-timeout", "replacement"] as const)(
    "readFailuresAfterANonmatchNeverAuthorizeFallback: %s",
    async (mode) => {
      const held = deferred<string>();
      const evaluate = vi
        .fn(async (): Promise<string> => {
          if (mode === "wedged") return held.promise;
          // Deliver a rejected read at the deadline before its timer runs. This
          // catches catch(checkDeadline()) incorrectly relabeling every exception.
          vi.spyOn(performance, "now").mockReturnValue(500);
          if (mode === "library-timeout")
            throw Object.assign(new Error("read timed out"), { name: "TimeoutError" });
          if (mode === "replacement") throw new Error(DESTROYED_CONTEXT);
          throw new Error("browser read failed");
        })
        .mockResolvedValueOnce("https://app.example/last-observed");
      const { exec } = await buildReal(fakeDriver({ evaluate }));
      try {
        const pending = exec.execute(
          webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
          ctx(),
        );
        // A wedged read gets the drain window before it counts as wedged.
        await vi.advanceTimersByTimeAsync(mode === "wedged" ? 500 + URL_READ_DRAIN_MS : 500);
        const outcome = parsedURLWait(await pending);
        expect(outcome.raw).toEqual({
          satisfied: false,
          url: "https://app.example/last-observed",
          waitedMs: mode === "wedged" ? 500 + URL_READ_DRAIN_MS : 500,
        });
        expect(urlWaitErrors(outcome)).toEqual([
          mode === "failed" ? "attest.web.action-failed" : "attest.web.timeout",
        ]);
        expect(classifyURLWait(outcome)).toBe("stop");
        expect(evaluate).toHaveBeenCalledTimes(2);
      } finally {
        held.resolve(URL_WAIT_DESTINATION);
        vi.restoreAllMocks();
      }
    },
  );

  it("aReadStartedAfterPollingGetsOnlyTheRemainingBudget", async () => {
    const held = deferred<string>();
    const { evaluate, expressions } = scriptedEvaluate([
      "https://app.example/decoy",
      () => held.promise,
    ]);
    const { exec } = await buildReal(fakeDriver({ evaluate }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(500 + URL_READ_DRAIN_MS);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({
      satisfied: false,
      url: "https://app.example/decoy",
      waitedMs: 500 + URL_READ_DRAIN_MS,
    });
    expect(expressions).toHaveLength(2);
    held.resolve(URL_WAIT_DESTINATION);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.raw.satisfied).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fractionalRemainingTimeCannotStartAnExtraReadAndInvalidateAHealthySession", async () => {
    const fakeNow = performance.now.bind(performance);
    let clockReads = 0;
    // Only the queue transition costs half a millisecond; every subsequent
    // clock read advances with fake time. Node truncates fractional timers.
    vi.spyOn(performance, "now").mockImplementation(
      () => fakeNow() + (++clockReads === 1 ? 0 : 0.5),
    );
    const held = deferred<string>();
    let reads = 0;
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          reads += 1;
          // An unnecessary final read could hit a document replacement that never
          // answers before the deadline, poisoning a previously healthy resource.
          return reads > 5 ? held.promise : "https://app.example/decoy";
        },
      }),
    );
    try {
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
        ctx(),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(parsedURLWait(await pending).status).toBe("timeout");
      const later = await exec.execute(webExecutor.actions.goto("https://app.example/next"), ctx());
      expect(later.status).toBe("completed");
      expect(reads).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      held.resolve(URL_WAIT_DESTINATION);
      vi.restoreAllMocks();
    }
  });

  it("aWallClockJumpDoesNotChangeElapsedObservationTimeOrRenewTheBudget", async () => {
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => "https://app.example/decoy" }),
    );
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(250);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(250);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.waitedMs).toBe(500);
  });

  it("checksDeadlineAfterAReadEvenWhenTheTimerCannotRunBeforeALateMatch", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          // Advance only the clock: mimic a renderer reply delivered after the
          // deadline while the timeout callback remains queued on a busy loop.
          vi.spyOn(performance, "now").mockReturnValue(501);
          return URL_WAIT_DESTINATION;
        },
      }),
    );
    try {
      const outcome = parsedURLWait(
        await exec.execute(
          webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
          ctx(),
        ),
      );
      expect(outcome.status).toBe("timeout");
      expect(outcome.raw.satisfied).toBe(false);
      expect(outcome.raw.waitedMs).toBe(501);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("aWedgedReadTimesOutInvalidatesTheResourceAndCannotCreateLateSuccessOrEvidence", async () => {
    const held = deferred<string>();
    const evaluate = vi.fn(() => held.promise);
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const goto = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const { exec } = await buildReal(fakeDriver({ evaluate, screenshot, goto }), {}, { close });
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    await vi.advanceTimersByTimeAsync(500 + URL_READ_DRAIN_MS);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 500 + URL_READ_DRAIN_MS });
    expect(outcome.evidence).toEqual([]);
    expect(close).toHaveBeenCalledTimes(1);
    const later = await exec.execute(webExecutor.actions.goto("https://app.example/next"), ctx());
    expect(later.status).toBe("failed");
    expect(goto).not.toHaveBeenCalled();
    held.resolve(URL_WAIT_DESTINATION);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.status).toBe("timeout");
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(screenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolve", "reject"] as const)(
    "ordinaryNonmatchAndCancellationDuringItsEvidenceHaveIdenticalObservations: %s",
    async (lateSettlement) => {
      const controller = new AbortController();
      const capture = deferred<Buffer>();
      const evaluate = vi.fn(async () => "https://app.example/last-observed?secret=query#secret");
      const screenshot = vi
        .fn(async (): Promise<Buffer> => SCREENSHOT_BYTES)
        .mockImplementationOnce(() => capture.promise);
      const content = vi.fn(async () => DOM_HTML);
      const close = vi.fn(async () => undefined);
      const { exec, artifactsDir } = await buildReal(
        fakeDriver({ evaluate, screenshot, content }),
        { evidence: { dom: true } },
        { close },
      );
      // Shorter than the poll cadence: both observations finish after one read,
      // at exactly 50ms, independent of how long later evidence is held.
      const action = webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 50 });
      const pending = exec.execute(action, ctx(controller.signal));
      await vi.advanceTimersByTimeAsync(50);
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(screenshot).toHaveBeenCalledTimes(1);
      controller.abort();
      const settled = await pending;
      const cancelled = parsedURLWait(settled);
      const ordinaryExecutor = await buildReal(
        fakeDriver({ evaluate: async () => "https://app.example/last-observed" }),
      );
      const ordinaryPending = ordinaryExecutor.exec.execute(action, ctx());
      await vi.advanceTimersByTimeAsync(50);
      const ordinary = parsedURLWait(await ordinaryPending);
      expect(cancelled.raw).toEqual({
        satisfied: false,
        url: "https://app.example/last-observed",
        waitedMs: 50,
      });
      expect(cancelled.raw).toEqual(ordinary.raw);
      expect(urlWaitErrors(ordinary)).toEqual(["attest.web.url-unmatched"]);
      expect(urlWaitErrors(cancelled)).toEqual(["attest.web.aborted"]);
      expect(classifyURLWait(ordinary)).toBe("unmatched");
      expect(classifyURLWait(cancelled)).toBe("stop");
      if (lateSettlement === "resolve") capture.resolve(SCREENSHOT_BYTES);
      else capture.reject(new Error("late capture failure"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(parsedURLWait(settled)).toEqual(cancelled);
      expect(cancelled.evidence).toEqual([]);
      expect(existsSync(join(artifactsDir, "web/001-waitForURL.png"))).toBe(false);
      expect(content).not.toHaveBeenCalled();
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(screenshot).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["resolve", "reject"] as const)(
    "anAbortDuringEvidencePreservesTheFinishedObservationDuration: %s",
    async (lateSettlement) => {
      const controller = new AbortController();
      const capture = deferred<Buffer>();
      const screenshot = vi
        .fn(async (): Promise<Buffer> => SCREENSHOT_BYTES)
        .mockImplementationOnce(() => capture.promise);
      const content = vi.fn(async () => DOM_HTML);
      const goto = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const { exec, artifactsDir } = await buildReal(
        fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION, screenshot, content, goto }),
        { evidence: { dom: true } },
        { close },
      );
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION),
        ctx(controller.signal),
      );
      await vi.advanceTimersByTimeAsync(125);
      expect(screenshot).toHaveBeenCalledTimes(1);
      controller.abort();
      const settled = await pending;
      const outcome = parsedURLWait(settled);
      expect(outcome.status).toBe("timeout");
      expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
      expect(outcome.raw.satisfied).toBe(false);
      expect(classifyURLWait(outcome)).toBe("stop");
      expect(outcome.raw.waitedMs).toBe(0);
      expect(outcome.evidence).toEqual([]);
      const later = await exec.execute(webExecutor.actions.goto("https://app.example/next"), ctx());
      expect(later.status).toBe("failed");
      expect(goto).not.toHaveBeenCalled();
      expect(content).not.toHaveBeenCalled();
      if (lateSettlement === "resolve") capture.resolve(SCREENSHOT_BYTES);
      else capture.reject(new Error("late screenshot failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome.raw.waitedMs).toBe(0);
      expect(parsedURLWait(settled)).toEqual(outcome);
      expect(close).toHaveBeenCalledTimes(1);
      expect(existsSync(join(artifactsDir, "web/001-waitForURL.png"))).toBe(false);
      expect(content).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("aLateScreenshotResultCannotCreateEvidenceEvenWhenItsTimerHasNotRun", async () => {
    const screenshot = vi
      .fn(async () => SCREENSHOT_BYTES)
      .mockImplementationOnce(async () => {
        // Move only the monotonic clock: the browser reply wins the event-loop
        // race against the overdue timer, but still missed its capture deadline.
        vi.spyOn(performance, "now").mockReturnValue(10_001);
        return SCREENSHOT_BYTES;
      });
    const close = vi.fn(async () => undefined);
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION, screenshot }),
      {},
      { close },
    );
    try {
      const outcome = parsedURLWait(
        await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw).toEqual({
        satisfied: true,
        url: "https://app.example/team/team_123",
        waitedMs: 0,
      });
      expect(outcome.evidence).toEqual([]);
      expect(outcome.diagnostics?.some((d) => d.code === "attest.web.evidence-write-failed")).toBe(
        true,
      );
      expect(existsSync(join(artifactsDir, "web/001-waitForURL.png"))).toBe(false);
      // The read really settled, so no outstanding browser operation can
      // overlap a later action; rejection alone must not invalidate the page.
      const later = await exec.execute(webExecutor.actions.goto("https://app.example/next"), ctx());
      expect(later.status).toBe("completed");
      expect(readFileSync(join(artifactsDir, "web/002-goto.png"))).toEqual(SCREENSHOT_BYTES);
      expect(close).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("anAbandonedEvidenceCapturePreservesTheMatchAndRefusesLaterBrowserReuse", async () => {
    const capture = deferred<Buffer>();
    const screenshot = vi
      .fn(async (): Promise<Buffer> => SCREENSHOT_BYTES)
      .mockImplementationOnce(() => capture.promise);
    const content = vi.fn(async () => DOM_HTML);
    const goto = vi.fn(async () => undefined);
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION, screenshot, content, goto }),
      { evidence: { dom: true } },
    );
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { timeoutMs: 500 }),
      ctx(),
    );
    // The existing evidence cap is independent of the observation deadline:
    // a failed screenshot cannot undo the URL match established at time zero.
    await vi.advanceTimersByTimeAsync(10_000 + URL_READ_DRAIN_MS);
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({
      satisfied: true,
      url: "https://app.example/team/team_123",
      waitedMs: 0,
    });
    expect(outcome.evidence).toEqual([]);
    expect(outcome.diagnostics?.some((d) => d.code === "attest.web.evidence-write-failed")).toBe(
      true,
    );
    expect(content).not.toHaveBeenCalled();
    const later = await exec.execute(webExecutor.actions.goto("https://app.example/next"), ctx());
    expect(later.status).toBe("failed");
    expect(goto).not.toHaveBeenCalled();
    capture.resolve(SCREENSHOT_BYTES);
    await vi.advanceTimersByTimeAsync(0);
    expect(existsSync(join(artifactsDir, "web/001-waitForURL.png"))).toBe(false);
    expect(content).not.toHaveBeenCalled();
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("anOversizedConfiguredTimeoutFailsBeforeCreatingTimersOrReadingThePage", async () => {
    const evaluate = vi.fn(async () => URL_WAIT_DESTINATION);
    const { exec } = await buildReal(fakeDriver({ evaluate }), { timeoutMs: 2_147_483_648 });
    const outcome = parsedURLWait(
      await exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, { label: "Await team" }),
        ctx(),
      ),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
    expect(outcome.subAction.label).toBe("Await team");
    expect(evaluate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("anAlreadyAbortedInvocationDoesNotReadOrCapture", async () => {
    const controller = new AbortController();
    controller.abort();
    const evaluate = vi.fn(async () => URL_WAIT_DESTINATION);
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const { exec } = await buildReal(fakeDriver({ evaluate, screenshot }));
    const outcome = parsedURLWait(
      await exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION),
        ctx(controller.signal),
      ),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 0 });
    expect(outcome.evidence).toEqual([]);
    expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
    expect(evaluate).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)(
    "abortMidReadRejectsALateMatchAndPreventsUnsafeSessionReuse: %s",
    async (lateSettlement) => {
      const controller = new AbortController();
      const held = deferred<string>();
      const evaluate = vi.fn(() => held.promise);
      const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
      const close = vi.fn(async () => undefined);
      const { exec } = await buildReal(fakeDriver({ evaluate, screenshot }), {}, { close });
      const pending = exec.execute(
        webExecutor.actions.waitForURL(URL_WAIT_DESTINATION),
        ctx(controller.signal),
      );
      await vi.advanceTimersByTimeAsync(125);
      controller.abort();
      const settled = await pending;
      const outcome = parsedURLWait(settled);
      expect(outcome.status).toBe("timeout");
      expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
      expect(outcome.raw).toEqual({ satisfied: false, url: "", waitedMs: 125 });
      if (lateSettlement === "resolve") held.resolve(URL_WAIT_DESTINATION);
      else held.reject(new Error("late read failure"));
      await vi.advanceTimersByTimeAsync(1_000);
      const next = parsedURLWait(
        await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx()),
      );
      expect(next.status).toBe("failed");
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(screenshot).not.toHaveBeenCalled();
      expect(outcome.evidence).toEqual([]);
      expect(parsedURLWait(settled)).toEqual(outcome);
      expect(close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("anAbortBetweenObservationsRetainsTheLastLiveURLAndLeavesNoObserver", async () => {
    const controller = new AbortController();
    const evaluate = vi.fn(async () => "https://app.example/last-observed?token=secret#private");
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const { exec } = await buildReal(fakeDriver({ evaluate, screenshot }));
    const pending = exec.execute(
      webExecutor.actions.waitForURL(URL_WAIT_DESTINATION),
      ctx(controller.signal),
    );
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    const outcome = parsedURLWait(await pending);
    expect(outcome.status).toBe("timeout");
    expect(urlWaitErrors(outcome)).toEqual(["attest.web.aborted"]);
    expect(outcome.raw).toEqual({
      satisfied: false,
      url: "https://app.example/last-observed",
      waitedMs: 50,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(screenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repeatedWaitsBypassCacheAndObserveTheCurrentPageAfterAnOrdinaryTimeout", async () => {
    let observed = URL_WAIT_DESTINATION;
    const { exec } = await buildReal(fakeDriver({ evaluate: async () => observed }));
    const action = webExecutor.actions.waitForURL(URL_WAIT_DESTINATION, {
      timeoutMs: 500,
      label: "Await team",
    });
    const first = parsedURLWait(await exec.execute(action, ctx()));
    observed = "https://app.example/decoy";
    const secondPending = exec.execute(action, ctx());
    await vi.advanceTimersByTimeAsync(500);
    const second = parsedURLWait(await secondPending);
    expect(urlWaitErrors(second)).toEqual(["attest.web.url-unmatched"]);
    observed = URL_WAIT_DESTINATION;
    const third = parsedURLWait(await exec.execute(action, ctx()));
    expect([first.status, second.status, third.status]).toEqual([
      "completed",
      "timeout",
      "completed",
    ]);
    for (const outcome of [first, second, third]) {
      const decision = detailOf(
        outcome.diagnostics,
        "attest.web.cache-decision",
        cacheDecisionDetail,
      );
      expect(decision.action).toBe("waitForURL");
      expect(decision.status).toBe("bypass");
      expect(decision.promoted).toBe(false);
      expect(outcome.subAction.label).toBe("Await team");
    }
  });

  it("captureFailureDoesNotRepeatOrUndoTheConditionAndDoesNotLeakBrowserErrors", async () => {
    const privateURL =
      "https://user:private-password@app.example/team/team_123?token=private-query#private-fragment";
    const evaluate = vi.fn(async () => privateURL);
    const { exec } = await buildReal(
      fakeDriver({
        evaluate,
        screenshot: async () => {
          throw new Error(`capture fault ${privateURL}`);
        },
      }),
    );
    const outcome = parsedURLWait(
      await exec.execute(webExecutor.actions.waitForURL(privateURL), ctx()),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.satisfied).toBe(true);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(outcome.evidence).toEqual([]);
    expect(outcome.diagnostics?.some((d) => d.code === "attest.web.evidence-write-failed")).toBe(
      true,
    );
    for (const text of textualLeaves(outcome)) {
      for (const secret of ["private-password", "private-query", "private-fragment"])
        expect(text).not.toContain(secret);
    }
  });

  it("validationAndObservationFailuresNeverEchoSecretBearingConditionsOrExceptions", async () => {
    const secret = "unregistered-credential-marker";
    for (const invalid of [
      `//app.example/path?token=${secret}`,
      { source: `[${secret}`, flags: "g" },
    ]) {
      let error: unknown;
      try {
        webExecutor.actions.waitForURL(invalid);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(secret);
    }
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => {
          throw new Error(`Protocol failure: https://app.example/?token=${secret}`);
        },
      }),
    );
    const outcome = parsedURLWait(
      await exec.execute(webExecutor.actions.waitForURL({ source: secret }), ctx()),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw.url).toBe("");
    for (const text of textualLeaves(outcome)) expect(text).not.toContain(secret);
  });
});

it("URLWaitTransportRedactsDeclaredAndLearnedSecretsAndPreservesNativeSubactions", async () => {
  const registered = "declared-secret-value";
  const learned = "learned-secret-value";
  const privateURL = `https://user:private-password@app.example/team/team_123/${registered}/${learned}?token=private-query#private-fragment`;
  const artifactsDir = evidenceDir();
  const daemon = await createDaemonSession({
    sessionId: "url-wait-redaction",
    manifest: makeManifest([{ id: "web" }]),
    modules: makeModules(
      {
        web: asFactory((config, resources) => {
          // Model the existing session registry, as a login/bootstrap executor
          // would: no URL-specific secret export channel is introduced.
          sessionSecrets(resources).add([learned]);
          return createWebExecutor(config, resources);
        }),
      },
      {
        surface: "web",
        module: "urls",
        verbs: {
          async observe(context) {
            const exact = await context.dispatch(webExecutor.actions.waitForURL(privateURL));
            const pattern = await context.dispatch(
              webExecutor.actions.waitForURL({
                source: "[?]token=private-query#private-fragment$",
              }),
            );
            return { exact: exact.raw, pattern: pattern.raw };
          },
        },
      },
    ),
    artifactsDir,
    secretNames: ["URL_WAIT_TEST_SECRET"],
    resolveSecret: () => registered,
    launchBrowser: async () => ({
      page: fakeDriver({ evaluate: async () => privateURL }),
      close: async () => undefined,
    }),
  });
  try {
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(
        JSON.stringify(await daemon.invoke({ surface: "web", module: "urls", verb: "observe" })),
      ),
    );
    const data = z
      .strictObject({ exact: webURLWaitRawSchema, pattern: webURLWaitRawSchema })
      .parse(envelope.data);
    expect(envelope.status).toBe("completed");
    for (const raw of [data.exact, data.pattern]) {
      expect(raw.satisfied).toBe(true);
      expect(raw.url).toBe("https://app.example/team/team_123/<redacted-secret>/<redacted-secret>");
    }
    expect(envelope.subActions).toHaveLength(2);
    for (const action of envelope.subActions) {
      expect(action.executor).toBe("web");
      expect(action.kind).toBe("waitForURL");
      expect(action.status).toBe("completed");
      expect(action.cacheStatus).toBe("bypass");
      expect(action.llm).toBeNull();
      expect(action.evidence.map((ref) => ref.kind)).toEqual(["screenshot"]);
      for (const ref of action.evidence)
        expect(readFileSync(join(artifactsDir, ref.path))).toEqual(SCREENSHOT_BYTES);
    }
    for (const text of textualLeaves(envelope)) {
      for (const secret of [
        registered,
        learned,
        "private-password",
        "private-query",
        "private-fragment",
      ])
        expect(text).not.toContain(secret);
    }
  } finally {
    await daemon.dispose();
  }
});

describe("URL wait terminal classifications through dispatch and envelopes", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }),
  );
  afterEach(() => vi.useRealTimers());

  it.each(["ordinary", "cancelled"] as const)(
    "preservesTerminalMeaningAndSecretMasking: %s",
    async (mode) => {
      const registered = "declared-url-secret";
      const learned = "learned-url-secret";
      const privateURL = `https://user:private-password@app.example/${registered}/${learned}?token=private-query#private-fragment`;
      const capture = deferred<Buffer>();
      const driverSettled = deferred<unknown>();
      const fallback = vi.fn();
      const scheduler = manualScheduler();
      const artifactsDir = evidenceDir();
      const screenshot = vi.fn(() => capture.promise);
      const evaluate = vi.fn(async () => privateURL);
      const close = vi.fn(async () => undefined);
      const daemon = await createDaemonSession({
        sessionId: `url-terminal-${mode}`,
        manifest: makeManifest([{ id: "web" }]),
        modules: makeModules(
          {
            web: asFactory((config, resources) => {
              sessionSecrets(resources).add([learned]);
              return createWebExecutor(config, resources);
            }),
          },
          {
            surface: "web",
            module: "urls",
            verbs: {
              async observe(context) {
                // Same portable action and classifier used by the transported
                // fixture; only this harness controls the precise evidence race.
                const outcome = await context.dispatch(
                  wireURLWait({
                    url: URL_WAIT_DESTINATION,
                    pattern: null,
                    timeoutMs: 50,
                    label: "Await destination",
                  }),
                );
                const branch = classifyURLWait(outcome);
                if (branch === "unmatched") fallback();
                driverSettled.resolve(outcome);
                if (branch === "stop") throw new Error("URL wait stopped");
                return outcome.raw;
              },
            },
          },
        ),
        artifactsDir,
        scheduler,
        secretNames: ["URL_TERMINAL_SECRET"],
        resolveSecret: () => registered,
        launchBrowser: async () => ({ page: fakeDriver({ evaluate, screenshot }), close }),
      });
      try {
        const pending = daemon.invoke({ surface: "web", module: "urls", verb: "observe" });
        await vi.advanceTimersByTimeAsync(50);
        expect(screenshot).toHaveBeenCalledTimes(1);
        if (mode === "cancelled") scheduler.fireAll();
        else capture.resolve(SCREENSHOT_BYTES);
        const envelope = runtimeEnvelopeSchema.parse(JSON.parse(JSON.stringify(await pending)));
        const dispatched = parsedURLWait(await driverSettled.promise);
        expect(dispatched.raw.waitedMs).toBe(50);
        expect(urlWaitErrors(dispatched)).toEqual([
          mode === "ordinary" ? "attest.web.url-unmatched" : "attest.web.aborted",
        ]);
        expect(fallback).toHaveBeenCalledTimes(mode === "ordinary" ? 1 : 0);
        if (mode === "ordinary") {
          expect(envelope.status).toBe("completed");
          expect(webURLWaitRawSchema.parse(envelope.data)).toEqual({
            satisfied: false,
            url: "https://app.example/<redacted-secret>/<redacted-secret>",
            waitedMs: 50,
          });
          expect(
            envelope.diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
          ).toEqual(["attest.web.url-unmatched"]);
          expect(envelope.subActions[0]?.status).toBe("timeout");
        } else {
          // The daemon responds before draining cancelled drivers. Its timeout
          // envelope has no raw result; its own stable code requires stopping.
          expect(envelope.status).toBe("timeout");
          expect(envelope.data).toBeNull();
          expect(
            envelope.diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
          ).toEqual(["attest.runtime.invocation-timeout"]);
          expect(envelope.evidence).toEqual([]);
        }
        for (const text of textualLeaves(envelope)) {
          for (const secret of [
            registered,
            learned,
            "private-password",
            "private-query",
            "private-fragment",
          ])
            expect(text).not.toContain(secret);
        }
        capture.resolve(SCREENSHOT_BYTES);
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluate).toHaveBeenCalledTimes(1);
        expect(screenshot).toHaveBeenCalledTimes(1);
        if (mode === "cancelled") {
          expect(existsSync(join(artifactsDir, "web/001-waitForURL.png"))).toBe(false);
          expect(close).toHaveBeenCalledTimes(1);
        }
      } finally {
        capture.resolve(SCREENSHOT_BYTES);
        await daemon.dispose();
      }
    },
  );
});

it("consumerBranchesFailClosedForUnknownMalformedAndInconsistentOutcomes", () => {
  const base = parsedURLWait({
    status: "timeout",
    raw: { satisfied: false, url: "https://app.example/last-observed", waitedMs: 500 },
    diagnostics: [{ severity: "error", code: "attest.web.url-unmatched", message: "opaque" }],
    evidence: [],
    subAction: { label: "Await destination", cacheStatus: "bypass" },
  });
  const completed = parsedURLWait({
    ...base,
    status: "completed",
    raw: { ...base.raw, satisfied: true },
    diagnostics: [],
  });
  const fallback = vi.fn();
  const retry = vi.fn();
  const next = vi.fn();
  const consume = (value: unknown) => {
    const branch = classifyURLWait(value);
    if (branch === "matched") next();
    if (branch === "unmatched") {
      fallback();
      retry();
    }
  };
  consume(base);
  consume(completed);
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledTimes(1);
  vi.clearAllMocks();
  const codeOutcomes = [
    "attest.web.aborted",
    "attest.web.timeout",
    "attest.web.action-failed",
    "attest.web.future-terminal",
  ].map((code) =>
    parsedURLWait({ ...base, diagnostics: [{ severity: "error", code, message: "opaque" }] }),
  );
  for (const outcome of [
    ...codeOutcomes,
    parsedURLWait({ ...base, status: "failed" }),
    parsedURLWait({ ...base, status: "completed" }),
    parsedURLWait({ ...base, raw: { ...base.raw, satisfied: true } }),
    parsedURLWait({ ...base, diagnostics: [] }),
    parsedURLWait({ ...completed, diagnostics: base.diagnostics }),
    parsedURLWait({
      ...completed,
      diagnostics: [{ severity: "warning", code: "attest.web.aborted", message: "opaque" }],
    }),
    parsedURLWait({
      ...base,
      diagnostics: [...(base.diagnostics ?? []), ...(codeOutcomes[0].diagnostics ?? [])],
    }),
    parsedURLWait({
      ...base,
      diagnostics: [...(base.diagnostics ?? []), ...(base.diagnostics ?? [])],
    }),
  ])
    consume(outcome);
  // Deliberately invalid candidates cannot pass the strict wire schema; the
  // portable driver's validator must also reject them without throwing.
  for (const invalid of [
    null,
    {},
    { ...base, raw: null },
    { ...base, status: "unknown" },
    { ...base, diagnostics: null },
    { ...base, diagnostics: [{ code: "attest.web.url-unmatched" }] },
    { ...base, diagnostics: [{ severity: "info", code: "", message: "opaque" }] },
    {
      ...base,
      diagnostics: [{ severity: "error", code: "attest.web.url-unmatched", message: "" }],
    },
    {
      ...base,
      diagnostics: [{ severity: "fatal", code: "attest.web.url-unmatched", message: "opaque" }],
    },
    { ...base, raw: { ...base.raw, waitedMs: "500" } },
    { ...base, raw: { ...base.raw, waitedMs: -1 } },
    { ...base, raw: { ...base.raw, extra: true } },
  ]) {
    const parsed = webURLWaitOutcomeSchema.safeParse(JSON.parse(JSON.stringify(invalid)));
    expect(parsed.success).toBe(false);
    consume(invalid);
  }
  consume(parsedURLWait({ ...base, raw: { ...base.raw, url: "" } }));
  expect(fallback).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

describe("web executor — run map page facts beside each screenshot", () => {
  const OUTLINE = "header:banner(a:link),main:main(h1:heading,input:textbox,button:button)";
  const ANSWER = JSON.stringify({
    href: "https://app.example/landed",
    title: "Verify email",
    width: 1280,
    height: 800,
    alert: false,
    outline: OUTLINE,
  });
  // The double hands this only the page-facts expression; asserting it keeps
  // a cell from passing on some other in-page poll's answer.
  const factsAnswer = async (expression: string) => {
    expect(expression).toBe(PAGE_FACTS_EXPRESSION);
    return ANSWER;
  };

  it("recordsTemplatedRouteTitleViewportAndOutlineHashOnTheSubAction", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        url: "https://app.example/stale-goto-url",
        pageFacts: async () =>
          JSON.stringify({
            ...JSON.parse(ANSWER),
            href: "https://app.example/teams/42/members/0190f3a2-5b6c-7d8e-9f01-23456789abcd?token=s3cret#code",
          }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/teams/42"), ctx());
    expect(outcome.status).toBe("completed");
    expect(
      z
        .array(evidenceRefSchema)
        .parse(outcome.evidence)
        .map((r) => r.kind),
    ).toEqual(["screenshot"]);
    expect(subActionPageSchema.parse(outcome.subAction?.page)).toEqual({
      route: "/teams/:id/members/:id",
      host: "app.example",
      title: "Verify email",
      viewport: { width: 1280, height: 800 },
      alert: false,
      structHash: createHash("sha256").update(OUTLINE).digest("hex").slice(0, 16),
    });
    expect(outcome.subAction?.label).toBe("/teams/42");
  });

  it("discardsFactsWhenThePageChangesAcrossScreenshotEvenWithinOneTemplatedRoute", async () => {
    let href = "https://app.example/teams/1";
    const { exec } = await buildReal(
      fakeDriver({
        pageFacts: async () => JSON.stringify({ ...JSON.parse(ANSWER), href }),
        screenshot: async () => {
          href = "https://app.example/teams/2";
          return SCREENSHOT_BYTES;
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/teams/1"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.page).toBeUndefined();
    expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
  });

  it("keepsCapturedFactsWhenADelayedRedirectOccursDuringTheDiskWrite", async () => {
    let href = "https://app.example/before-redirect";
    const { exec, resource } = await buildReal(
      fakeDriver({
        pageFacts: async () => JSON.stringify({ ...JSON.parse(ANSWER), href }),
      }),
    );
    const writer = resource.evidence;
    if (writer === undefined) throw new Error("missing evidence writer");
    const write = writer.write.bind(writer);
    const spy = vi.spyOn(writer, "write").mockImplementation(async (...args) => {
      href = "https://app.example/after-redirect";
      return write(...args);
    });
    try {
      const outcome = await exec.execute(webExecutor.actions.goto("/before-redirect"), ctx());
      expect(outcome.status).toBe("completed");
      expect(outcome.subAction?.page?.route).toBe("/before-redirect");
      expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("recordsFactsBesideAFailureScreenshotToo", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        act: async () => okActResult({ success: false, message: "could not find the field" }),
        pageFacts: factsAnswer,
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.act("fill the code"), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.subAction?.page?.route).toBe("/landed");
  });

  it("aFailingEvaluateLeavesFactsAbsentWhileTheScreenshotStillLandsSilently", async () => {
    const baseline = await buildReal(fakeDriver());
    const expected = await baseline.exec.execute(webExecutor.actions.goto("/home"), ctx());
    const { exec, artifactsDir } = await buildReal(
      fakeDriver({
        pageFacts: async () => {
          throw new Error("Execution context was destroyed");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.page).toBeUndefined();
    const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(refs.map((r) => r.kind)).toEqual(["screenshot"]);
    expect(readFileSync(join(artifactsDir, refs[0]?.path ?? "missing"))).toEqual(SCREENSHOT_BYTES);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toEqual(
      (expected.diagnostics ?? []).map((d) => d.code),
    );
  });

  it("dropsFactsWhenThePostCaptureReadFailsWithoutLosingTheScreenshot", async () => {
    let reads = 0;
    const { exec } = await buildReal(
      fakeDriver({
        pageFacts: async () => {
          if (++reads === 2) throw new Error("Execution context was destroyed");
          return ANSWER;
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.page).toBeUndefined();
    expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
  });

  it("doesNotStartAScreenshotAfterTheFactsReadIsAborted", async () => {
    const controller = new AbortController();
    const screenshot = vi.fn(async () => SCREENSHOT_BYTES);
    const { exec } = await buildReal(
      fakeDriver({
        pageFacts: async () => {
          controller.abort();
          return ANSWER;
        },
        screenshot,
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx(controller.signal));
    expect(outcome.status).toBe("timeout");
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("aHungEvaluateIsAbandonedAtItsShortDeadline", async () => {
    vi.useFakeTimers();
    try {
      let started: () => void = () => undefined;
      const evaluating = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { exec } = await buildReal(
        fakeDriver({
          pageFacts: () => {
            started();
            return new Promise<unknown>(() => undefined);
          },
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/home"), ctx());
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await evaluating;
      await vi.advanceTimersByTimeAsync(1_499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(outcome.subAction?.page).toBeUndefined();
      expect((outcome.evidence ?? []).map((r) => r.kind)).toEqual(["screenshot"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { before: "slow", after: "slow", metadata: true },
    { before: "hung", after: "ready", metadata: false },
    { before: "ready", after: "hung", metadata: false },
  ] as const)(
    "keepsSuccessfulScreenshotWith $before before facts and $after after facts",
    async ({ before, after, metadata }) => {
      vi.useFakeTimers();
      try {
        const evaluating = deferred<void>();
        let reads = 0;
        const { exec, artifactsDir } = await buildReal(
          fakeDriver({
            pageFacts: async () => {
              const mode = ++reads === 1 ? before : after;
              evaluating.resolve();
              if (mode === "hung") return new Promise<unknown>(() => undefined);
              if (mode === "slow") await new Promise<void>((resolve) => setTimeout(resolve, 1_400));
              return ANSWER;
            },
            // Below the screenshot's own 10s limit, but facts on either side
            // push the combined operation over it and must not cost its pixels.
            screenshot: async () => {
              await new Promise<void>((resolve) => setTimeout(resolve, 9_000));
              return SCREENSHOT_BYTES;
            },
          }),
        );
        const pending = exec.execute(webExecutor.actions.goto("/home"), ctx());
        await evaluating.promise;
        await vi.advanceTimersByTimeAsync(12_000);
        const outcome = await pending;
        expect(outcome.status).toBe("completed");
        const refs = z.array(evidenceRefSchema).parse(outcome.evidence);
        expect(refs.map((ref) => ref.kind)).toEqual(["screenshot"]);
        expect(readFileSync(join(artifactsDir, refs[0]?.path ?? "missing"))).toEqual(
          SCREENSHOT_BYTES,
        );
        expect(
          outcome.diagnostics?.filter(
            (diagnostic) => diagnostic.code === WEB_EVIDENCE_WRITE_FAILED,
          ) ?? [],
        ).toEqual([]);
        if (metadata) expect(outcome.subAction?.page?.route).toBe("/landed");
        else expect(outcome.subAction?.page).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keepsTheScreenshotDeadlineAtTenSecondsAfterSlowPreCaptureFacts", async () => {
    vi.useFakeTimers();
    try {
      const evaluating = deferred<void>();
      const capturing = deferred<void>();
      let reads = 0;
      const { exec } = await buildReal(
        fakeDriver({
          pageFacts: async () => {
            reads += 1;
            evaluating.resolve();
            await new Promise<void>((resolve) => setTimeout(resolve, 1_400));
            return ANSWER;
          },
          screenshot: () => {
            capturing.resolve();
            return new Promise<Buffer>(() => undefined);
          },
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/home"), ctx());
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await evaluating.promise;
      await vi.advanceTimersByTimeAsync(1_400);
      await capturing.promise;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome.evidence ?? []).toEqual([]);
      expect(reads).toBe(1);
      expect(
        outcome.diagnostics?.some((diagnostic) => diagnostic.code === WEB_EVIDENCE_WRITE_FAILED),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesNotWriteAScreenshotAfterThePostCaptureFactsReadIsAborted", async () => {
    const controller = new AbortController();
    let reads = 0;
    const { exec, resource } = await buildReal(
      fakeDriver({
        pageFacts: async () => {
          if (++reads === 2) controller.abort();
          return ANSWER;
        },
      }),
    );
    const writer = resource.evidence;
    if (writer === undefined) throw new Error("missing evidence writer");
    const write = vi.spyOn(writer, "write");
    try {
      const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx(controller.signal));
      expect(outcome.status).toBe("timeout");
      expect(write).not.toHaveBeenCalled();
      expect(outcome.evidence ?? []).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it("discardsFactsWhenNoScreenshotLanded", async () => {
    let evaluations = 0;
    const { exec } = await buildReal(
      fakeDriver({
        screenshot: async () => {
          throw new Error("screenshot target closed");
        },
        pageFacts: async () => {
          evaluations += 1;
          return ANSWER;
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(evaluations).toBe(1);
    expect(outcome.subAction?.page).toBeUndefined();
  });

  it("readsNoFactsForAPageThatIsNotTheSystemUnderTest", async () => {
    const { exec } = await buildReal(
      fakeDriver({
        pageFacts: async () => JSON.stringify({ ...JSON.parse(ANSWER), href: "about:blank" }),
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/home"), ctx());
    expect(outcome.subAction?.page).toBeUndefined();
    expect((outcome.evidence ?? []).map((r) => r.kind)).toEqual(["screenshot"]);
  });
});

describe("web executor — settled, overlay-free evidence screenshots", () => {
  interface Settle {
    ready?: boolean;
    busy?: number;
    animating?: number;
    long?: number;
  }
  /**
   * A page that answers the settle read from `states` in order (the last one
   * repeats), adopts and drops the overlay sheet, and logs each step.
   */
  function scriptedPage(states: Settle[], log: string[], restore?: () => Promise<unknown>) {
    let reads = 0;
    return async (expression: string): Promise<unknown> => {
      if (expression === RESTORE_OVERLAYS_EXPRESSION) {
        log.push("restore");
        return restore === undefined ? "restored" : restore();
      }
      if (expression.includes("insertRule")) {
        log.push("hide");
        return "hidden";
      }
      const state = states[Math.min(reads, states.length - 1)] ?? {};
      reads += 1;
      log.push("settle");
      return JSON.stringify({ ready: true, busy: 0, animating: 0, ...state });
    };
  }
  const shot = (log: string[]) => async () => {
    log.push("screenshot");
    return SCREENSHOT_BYTES;
  };
  const unsettled = (outcome: { diagnostics?: { code: string }[] }) =>
    (outcome.diagnostics ?? []).filter((d) => d.code === WEB_CAPTURE_UNSETTLED);
  const unsettledDetail = z.strictObject({
    capped: z.array(z.enum(["ready-state", "network", "busy", "animations", "long-animations"])),
    waitedMs: z.number().int().nonnegative(),
  });

  it("aSettledPageCostsOneReadAndRecordsNothing", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({ capture: scriptedPage([{}], log), screenshot: shot(log) }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/team"), ctx());
    expect(outcome.status).toBe("completed");
    expect(log).toEqual(["hide", "settle", "screenshot", "restore"]);
    expect(unsettled(outcome)).toEqual([]);
  });

  it("takesTheScreenshotOnlyAfterAFiniteAnimationEnds", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{ animating: 1 }, { animating: 1 }, { animating: 0 }], log),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.act("open the consent card"), ctx());
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(log).toEqual(["hide", "settle", "settle", "settle", "screenshot", "restore"]);
      expect(unsettled(outcome)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aGotoReportsTheUrlThePageSettledOnNotTheOneItLoaded", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      let url = "https://app.example/dashboard";
      let reads = 0;
      const page = scriptedPage([{}], log);
      const { exec } = await buildReal(
        fakeDriver({
          urlOf: () => url,
          capture: (expression) => {
            // The app's auth guard sends the visitor on while the goto is still settling.
            if (expression.includes("getAnimations") && ++reads === 2)
              url = "https://app.example/login";
            return page(expression);
          },
          networkQuietMs: () => (reads < 3 ? 0 : 1_000),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/dashboard"), ctx());
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(z.object({ url: z.string() }).parse(outcome.raw).url).toBe(
        "https://app.example/login",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("aGotoThatRanOutItsWaitDoesNotPayTheSameCapsAgainForItsScreenshot", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{}], log),
          networkQuietMs: () => 0,
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(5_200);
      const outcome = await pending;
      expect(log.slice(-3)).toEqual(["hide", "screenshot", "restore"]);
      expect(
        unsettled(outcome).map(
          (d) => unsettledDetail.parse((d as { detail?: unknown }).detail).capped,
        ),
      ).toEqual([["network"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aRequestThePreviousActionStartedHoldsThisOneAndAnOlderOneDoesNot", async () => {
    vi.useFakeTimers();
    try {
      const sinces: (number | undefined)[] = [];
      const begans: number[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{}], []),
          networkQuietMs: (since?: number) => {
            sinces.push(since);
            return 1_000;
          },
          networkActionBegan: () => {
            begans.push(Date.now());
          },
          screenshot: shot([]),
        }),
      );
      const step = async () => {
        const pending = exec.execute(webExecutor.actions.waitFor({ textContains: "x" }), ctx());
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;
      };
      await step();
      sinces.length = 0;
      await step();
      // The second step still answers for what the first one started.
      expect(begans).toHaveLength(2);
      expect(new Set(sinces)).toEqual(new Set([begans[0]]));
      sinces.length = 0;
      await step();
      expect(new Set(sinces)).toEqual(new Set([begans[1]]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitsForTheNetworkToGoQuietBeforeTheScreenshot", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      let quietReads = 0;
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{}], log),
          // In flight for the first two looks, then quiet well past the window.
          networkQuietMs: () => (++quietReads <= 2 ? 0 : 1_000),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.runAllTimersAsync();
      const outcome = await pending;
      // The goto waits before it reads where it landed; the screenshot then
      // looks once more under the overlay sheet.
      expect(log).toEqual([
        "settle",
        "settle",
        "settle",
        "hide",
        "settle",
        "screenshot",
        "restore",
      ]);
      expect(unsettled(outcome)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "a busy marker", states: [{ busy: 1 }], quiet: 1_000, capMs: 2_000, capped: ["busy"] },
    {
      name: "a load",
      states: [{ ready: false }],
      quiet: 1_000,
      // The action is a goto, which keeps the 5 s a navigation has always had.
      capMs: 5_000,
      capped: ["ready-state"],
    },
    { name: "the network", states: [{}], quiet: 0, capMs: 5_000, capped: ["network"] },
  ] as const)(
    "capsAWaitForNameThatNeverEndsAndRecordsItAsCapturedAnyway ($name)",
    async ({ states, quiet, capMs, capped }) => {
      vi.useFakeTimers();
      try {
        const log: string[] = [];
        const { exec } = await buildReal(
          fakeDriver({
            capture: scriptedPage([...states], log),
            networkQuietMs: () => quiet,
            screenshot: shot(log),
          }),
        );
        const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
        await vi.advanceTimersByTimeAsync(capMs - 50);
        expect(log).not.toContain("screenshot");
        await vi.advanceTimersByTimeAsync(50);
        const outcome = await pending;
        expect(outcome.status).toBe("completed");
        expect(log.filter((step) => step === "screenshot")).toHaveLength(1);
        const [diagnostic] = unsettled(outcome);
        expect(diagnostic).toMatchObject({ severity: "info", code: WEB_CAPTURE_UNSETTLED });
        expect(unsettledDetail.parse((diagnostic as { detail?: unknown }).detail)).toEqual({
          capped,
          waitedMs: capMs,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("givesFiniteAnimationsTheirOwnSecondAfterTheLoadWaitEnds", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      // Ten busy reads (0 to 450 ms), then content that animates forever.
      const states: Settle[] = [
        ...Array.from({ length: 10 }, () => ({ busy: 1 })),
        { animating: 1 },
      ];
      const { exec } = await buildReal(
        fakeDriver({ capture: scriptedPage(states, log), screenshot: shot(log) }),
      );
      const pending = exec.execute(webExecutor.actions.act("open the team"), ctx());
      // The skeleton cleared at 500 ms, so the animation cap ends at 1500 ms.
      await vi.advanceTimersByTimeAsync(1_450);
      expect(log).not.toContain("screenshot");
      await vi.advanceTimersByTimeAsync(50);
      const outcome = await pending;
      expect(unsettledDetail.parse((unsettled(outcome)[0] as { detail?: unknown }).detail)).toEqual(
        {
          capped: ["animations"],
          waitedMs: 1_500,
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesNotWaitForAnAnimationTooLongToFinishButReportsIt", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{ animating: 0, long: 2 }], log),
          screenshot: shot(log),
        }),
      );
      const outcome = await exec.execute(webExecutor.actions.goto("/team"), ctx());
      expect(outcome.status).toBe("completed");
      expect(log).toEqual(["hide", "settle", "screenshot", "restore"]);
      const [diagnostic] = unsettled(outcome);
      expect(diagnostic).toMatchObject({ severity: "info", code: WEB_CAPTURE_UNSETTLED });
      expect(unsettledDetail.parse((diagnostic as { detail?: unknown }).detail)).toEqual({
        capped: ["long-animations"],
        waitedMs: 0,
      });
      expect(diagnostic).toMatchObject({
        message:
          "web goto screenshot was taken while animations too long to wait for were still running",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("namesBothConditionsWhenAShortAnimationAlsoSpentTheCap", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{ animating: 1, long: 1 }], log),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await pending;
      const [diagnostic] = unsettled(outcome);
      expect(unsettledDetail.parse((diagnostic as { detail?: unknown }).detail)).toEqual({
        capped: ["animations", "long-animations"],
        waitedMs: 1_000,
      });
      expect(diagnostic).toMatchObject({
        message:
          "web goto screenshot was taken before the page settled: animations, long-animations still pending after 1000ms",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keepsTheGenericMessageWhenALongAnimationRunsBesideABusyCap", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{ busy: 1, long: 1 }], log),
          networkQuietMs: () => 1_000,
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(2_000);
      const outcome = await pending;
      const [diagnostic] = unsettled(outcome);
      expect(unsettledDetail.parse((diagnostic as { detail?: unknown }).detail)).toEqual({
        capped: ["busy", "long-animations"],
        waitedMs: 2_000,
      });
      expect(diagnostic).toMatchObject({
        message:
          "web goto screenshot was taken before the page settled: busy, long-animations still pending after 2000ms",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stillWaitsForShortAnimationsRunningBesideALongOne", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage(
            [
              { animating: 1, long: 1 },
              { animating: 1, long: 1 },
              { animating: 0, long: 1 },
            ],
            log,
          ),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(100);
      const outcome = await pending;
      expect(log).toEqual(["hide", "settle", "settle", "settle", "screenshot", "restore"]);
      expect(unsettledDetail.parse((unsettled(outcome)[0] as { detail?: unknown }).detail)).toEqual(
        { capped: ["long-animations"], waitedMs: 100 },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("asksThePageAboutTheConfiguredBusySelectors", async () => {
    const asked: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        capture: async (expression) => {
          asked.push(expression);
          return JSON.stringify({ ready: true, busy: 0, animating: 0 });
        },
      }),
      { capture: { busySelectors: [".animate-pulse"] } },
    );
    await exec.execute(webExecutor.actions.goto("/team"), ctx());
    const settleRead = asked.find((expression) => expression.includes("getAnimations"));
    expect(settleRead).toContain('[".animate-pulse"]');
    expect(settleRead).not.toContain("aria-busy");
  });

  it("hidesOverlaysForTheScreenshotAndItsFactsThenRestoresThePage", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        capture: scriptedPage([{}], log),
        pageFacts: async () => {
          log.push("facts");
          return undefined;
        },
        screenshot: shot(log),
      }),
    );
    await exec.execute(webExecutor.actions.goto("/team"), ctx());
    expect(log).toEqual(["hide", "settle", "facts", "screenshot", "restore"]);
  });

  it("restoresOverlaysEvenWhenTheScreenshotFails", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        capture: scriptedPage([{}], log),
        screenshot: async () => {
          log.push("screenshot");
          throw new Error("screenshot target closed");
        },
      }),
    );
    const outcome = await exec.execute(webExecutor.actions.goto("/team"), ctx());
    expect(outcome.evidence ?? []).toEqual([]);
    expect(log).toEqual(["hide", "settle", "screenshot", "restore"]);
  });

  it("hidesNothingWhenNoHideSelectorsAreConfigured", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({ capture: scriptedPage([{}], log), screenshot: shot(log) }),
      { capture: { hideSelectors: [] } },
    );
    await exec.execute(webExecutor.actions.goto("/team"), ctx());
    expect(log).toEqual(["settle", "screenshot"]);
  });

  it("warnsOnlyWhenTheOverlaySheetCannotBeRemovedFromALiveDocument", async () => {
    for (const [failure, warned] of [
      ["Runtime.evaluate failed: target crashed", true],
      // A document replaced mid-capture never held the sheet: nothing to restore.
      ["Execution context was destroyed.", false],
    ] as const) {
      const log: string[] = [];
      const { exec } = await buildReal(
        fakeDriver({
          capture: scriptedPage([{}], log, async () => {
            throw new Error(failure);
          }),
          screenshot: shot(log),
        }),
      );
      const outcome = await exec.execute(webExecutor.actions.goto("/team"), ctx());
      expect(outcome.status).toBe("completed");
      expect(
        (outcome.diagnostics ?? [])
          .filter((d) => d.code === WEB_CAPTURE_RESTORE_FAILED)
          .map((d) => d.severity),
      ).toEqual(warned ? ["warning"] : []);
    }
  });

  it("neverPreparesAUrlWaitScreenshot", async () => {
    const capture = vi.fn(async () => "hidden");
    const { exec } = await buildReal(
      fakeDriver({ evaluate: async () => URL_WAIT_DESTINATION, capture }),
    );
    const outcome = await exec.execute(webExecutor.actions.waitForURL(URL_WAIT_DESTINATION), ctx());
    expect(outcome.status).toBe("completed");
    expect(capture).not.toHaveBeenCalled();
  });

  it("stillRestoresWhenTheOverlayHideTimesOut", async () => {
    // A hide that never answers may still land in the page, so it is undone.
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const page = scriptedPage([{}], log);
      const { exec } = await buildReal(
        fakeDriver({
          capture: (expression) =>
            expression.includes("insertRule") ? new Promise(() => undefined) : page(expression),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(1_500);
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(log).toEqual(["settle", "screenshot", "restore"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "hangs", answer: () => new Promise<unknown>(() => undefined), waitMs: 2_000 },
    { name: "answers something else", answer: async () => "not a settle state", waitMs: 0 },
  ])("takesTheScreenshotWithNothingRecordedWhenTheSettleRead$name", async ({ answer, waitMs }) => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const page = scriptedPage([{}], log);
      const { exec } = await buildReal(
        fakeDriver({
          capture: (expression) =>
            expression.includes("getAnimations") ? answer() : page(expression),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx());
      await vi.advanceTimersByTimeAsync(waitMs);
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      expect(log).toEqual(["hide", "screenshot", "restore"]);
      expect(unsettled(outcome)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takesNoScreenshotButStillRestoresWhenTheInvocationAbortsMidSettle", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const log: string[] = [];
      const page = scriptedPage([{ busy: 1 }], log);
      let reads = 0;
      const { exec } = await buildReal(
        fakeDriver({
          capture: async (expression) => {
            if (expression.includes("getAnimations") && ++reads === 2) controller.abort();
            return page(expression);
          },
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(webExecutor.actions.goto("/team"), ctx(controller.signal));
      await vi.runAllTimersAsync();
      const outcome = await pending;
      // The aborted outcome returns at once; the abandoned capture path then
      // stops at its next look and still hands the page back.
      expect(log.at(-1)).toBe("restore");
      expect(log).not.toContain("screenshot");
      expect(outcome.evidence ?? []).toEqual([]);
      expect(unsettled(outcome)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("gotoCapabilityLinkFragmentAndQueryStayOutOfTheEnvelope", async () => {
  // A capability link carries its token in the fragment (`/keep#t=…`).
  const fragmentToken = "synthetic-capability-token-5c1e";
  const queryToken = "synthetic-invite-code-9a42";
  const daemon = await createDaemonSession({
    sessionId: "goto-fragment-redaction",
    manifest: makeManifest([{ id: "web" }]),
    modules: makeModules(
      { web: asFactory((config, resources) => createWebExecutor(config, resources)) },
      {
        surface: "web",
        module: "links",
        verbs: {
          async open(context) {
            await context.dispatch(webExecutor.actions.goto(`/keep#t=${fragmentToken}`));
            await context.dispatch(webExecutor.actions.goto(`/join?code=${queryToken}#x`));
            return {};
          },
        },
      },
    ),
    artifactsDir: evidenceDir(),
  });
  try {
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(
        JSON.stringify(await daemon.invoke({ surface: "web", module: "links", verb: "open" })),
      ),
    );
    expect(envelope.status).toBe("completed");
    expect(envelope.subActions.map((action) => action.label)).toEqual([
      "/keep#<redacted>",
      "/join?<redacted>",
    ]);
    expect(
      envelope.diagnostics.filter((d) => d.code === "attest.web.dispatch").map((d) => d.message),
    ).toEqual([
      expect.stringMatching(/^web goto → \/keep#<redacted> \(timeout/),
      expect.stringMatching(/^web goto → \/join\?<redacted> \(timeout/),
    ]);
    for (const text of textualLeaves(envelope)) {
      expect(text).not.toContain(fragmentToken);
      expect(text).not.toContain(queryToken);
    }
  } finally {
    await daemon.dispose();
  }
});

it("aFailedGotoToACapabilityLinkKeepsItsTokenOutOfTheEnvelope", async () => {
  // The browser's own error quotes the URL it could not open, token and all.
  const token = "synthetic-capability-token-77ad";
  const daemon = await createDaemonSession({
    sessionId: "goto-fragment-failure",
    manifest: makeManifest([{ id: "web" }]),
    modules: makeModules(
      { web: asFactory((config, resources) => createWebExecutor(config, resources)) },
      {
        surface: "web",
        module: "links",
        verbs: {
          async open(context) {
            return (await context.dispatch(webExecutor.actions.goto(`/team/@a/keep#t=${token}`)))
              .raw as never;
          },
        },
      },
    ),
    artifactsDir: evidenceDir(),
    launchBrowser: async () => ({
      page: fakeDriver({
        goto: async (url: string) => {
          throw new Error(`net::ERR_CONNECTION_REFUSED at ${url}`);
        },
      }),
      close: async () => undefined,
    }),
  });
  try {
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(
        JSON.stringify(await daemon.invoke({ surface: "web", module: "links", verb: "open" })),
      ),
    );
    const row = envelope.subActions[0];
    expect(row?.status).not.toBe("completed");
    expect(row?.label).toBe("/team/@a/keep#<redacted>");
    expect(envelope.diagnostics.find((d) => d.code === "attest.web.dispatch")?.message).toMatch(
      /^web goto → \/team\/@a\/keep#<redacted> \(timeout/,
    );
    for (const text of textualLeaves(envelope)) expect(text).not.toContain(token);
  } finally {
    await daemon.dispose();
  }
});

describe("a goto's query and fragment stay out of the envelope whatever its path holds", () => {
  const TOKEN = "synthetic-capability-token-9d4c";
  const targets = [
    `/wiki/Foo_(bar)/keep#t=${TOKEN}`,
    `/o'brien/keep#t=${TOKEN}`,
    `keep#t=${TOKEN}`,
    `x;/keep#t=${TOKEN}`,
    `/team/[id]/keep#t=${TOKEN}`,
    `/keep#t=${TOKEN})"tail`,
    `/keep?code=${TOKEN}&next=/x`,
    `/keep?note=o'brien&code=${TOKEN}`,
    `/keep?note=%2F x&code=${TOKEN}#section`,
    "/keep?note=%2F x&code=AbC123",
  ];

  async function envelopeFor(target: string, failing: boolean) {
    const daemon = await createDaemonSession({
      sessionId: `goto-target-${failing ? "fail" : "dry"}`,
      manifest: makeManifest([{ id: "web" }]),
      modules: makeModules(
        { web: asFactory((config, resources) => createWebExecutor(config, resources)) },
        {
          surface: "web",
          module: "links",
          verbs: {
            async open(context) {
              return (await context.dispatch(webExecutor.actions.goto(target))).raw as never;
            },
          },
        },
      ),
      artifactsDir: evidenceDir(),
      ...(failing
        ? {
            launchBrowser: async () => ({
              page: fakeDriver({
                goto: async (url: string) => {
                  // As browsers echo it: literally, percent-normalized, and only
                  // the token's own query pair.
                  const normalized = url.replace(/'/g, "%27").replace(/ /g, "%20");
                  const pair = /code=[^&#]*/.exec(url)?.[0] ?? "";
                  throw new Error(`net::ERR_CONNECTION_REFUSED at ${url} (${normalized}; ${pair})`);
                },
              }),
              close: async () => undefined,
            }),
          }
        : {}),
    });
    try {
      return runtimeEnvelopeSchema.parse(
        JSON.parse(
          JSON.stringify(await daemon.invoke({ surface: "web", module: "links", verb: "open" })),
        ),
      );
    } finally {
      await daemon.dispose();
    }
  }

  it.each(targets.flatMap((target) => [[target, false] as const, [target, true] as const]))(
    "%s (failing browser: %s)",
    async (target, failing) => {
      const envelope = await envelopeFor(target, failing);
      const token = target.includes(TOKEN) ? TOKEN : "AbC123";
      for (const text of textualLeaves(envelope)) expect(text).not.toContain(token);
      const head = target.slice(0, target.search(/[?#]/));
      expect(envelope.subActions[0]?.label).toBe(`${head}${target[head.length]}<redacted>`);
    },
  );
});

it("aGotoValueNeverCutsARegisteredSecretThatHoldsIt", async () => {
  // The goto's own query value is the start of a registered secret.
  const secret = "public-prefix-abc12345";
  const outcome = withoutGotoTarget(
    { raw: { url: `https://app.example/proof/${secret}` }, label: "/entry?mode=public-prefix-" },
    "/entry?mode=public-prefix-",
  );
  expect(outcome.raw.url).toBe(`https://app.example/proof/${secret}`);
  expect(outcome.label).toBe("/entry?<redacted>");
});

it("aPaddedFragmentQuotedWithoutItsHashIsMasked", () => {
  const fragment = "YWJjZGVmZ2hpamtsbW5vcA==";
  const outcome = withoutGotoTarget(
    { status: "failed", failure: `Invalid fragment: ${fragment}` },
    `/keep#${fragment}`,
  );
  expect(outcome).toEqual({ status: "failed", failure: "Invalid fragment: <redacted>" });
});

it("aGotoValueNeverRewritesTheOutcomeStatus", () => {
  const outcome = withoutGotoTarget({ status: "failed", label: "x" }, "/keep?code=failed");
  expect(outcome.status).toBe("failed");
});

it("aGotoFragmentNeverCutsARegisteredSecretThatStartsWithIt", () => {
  const secret = "public-prefix-abc12345";
  const outcome = withoutGotoTarget(
    { raw: { url: `https://app.example/proof/${secret}` } },
    "/entry#public-prefix-",
  );
  expect(outcome.raw.url).toBe(`https://app.example/proof/${secret}`);
});

it("aGotoFragmentThatIsAWordLeavesCredentialShapesToTheRedactor", () => {
  const outcome = withoutGotoTarget(
    { status: "failed", title: "password: hidden-credential-92a7" },
    "/keep#password",
  );
  expect(outcome.title).toBe("password: hidden-credential-92a7");
});

it("overlappingGotoCandidatesAreMaskedTogether", () => {
  // The query value starts with the fragment; an echo without the fragment
  // must still lose the whole value.
  const outcome = withoutGotoTarget(
    { status: "failed", failure: "at /keep?code=prefix1234-AbC123456789 refused" },
    "/keep?code=prefix1234-AbC123456789#prefix1234-",
  );
  expect(outcome.failure).toBe("at /keep?code=<redacted> refused");
});

describe("web inspect — highlight outlines what the step checked", () => {
  const schema = z.strictObject({ text: z.string() });
  const inspect = (highlight: string | string[], selector = "main") =>
    webExecutor.actions.inspect(selector, {
      project: "element => ({text: element.innerText})",
      schema: z.toJSONSchema(schema),
      highlight,
    });
  const read = async () => ({ ok: true, json: JSON.stringify({ text: "Room" }) });
  const record = z.array(
    z.strictObject({ selector: z.string().min(1), matched: z.number().int().nonnegative() }),
  );

  /**
   * A page that answers the highlight with `matched` (or `answer`, when
   * scripted), settles at once, and logs every capture step in order.
   */
  function page(log: string[], answer: (selectors: string[]) => Promise<unknown>) {
    return async (expression: string): Promise<unknown> => {
      if (expression === REMOVE_HIGHLIGHT_EXPRESSION) {
        log.push("unhighlight");
        return "removed";
      }
      if (expression === RESTORE_OVERLAYS_EXPRESSION) {
        log.push("restore");
        return "restored";
      }
      if (expression.includes("outline:")) {
        const selectors = z
          .array(z.string())
          .parse(JSON.parse(/var SELECTORS = (\[.*?\]);/.exec(expression)?.[1] ?? "null"));
        log.push(`highlight ${selectors.join(" | ")}`);
        return answer(selectors);
      }
      if (expression.includes("insertRule")) {
        log.push("hide");
        return "hidden";
      }
      log.push("settle");
      return JSON.stringify({ ready: true, busy: 0, animating: 0, long: 0 });
    };
  }
  const matched = (counts: number[]) => async () => JSON.stringify({ matched: counts });
  const shot = (log: string[]) => async () => {
    log.push("screenshot");
    return SCREENSHOT_BYTES;
  };

  it("outlinesBeforeTheSettleAndScreenshotAndRemovesTheOutlineRightAfter", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({ evaluate: read, capture: page(log, matched([1])), screenshot: shot(log) }),
    );
    const outcome = await exec.execute(inspect("#role"), ctx());
    expect(outcome.status).toBe("completed");
    expect(log).toEqual([
      "hide",
      "highlight #role",
      "settle",
      "screenshot",
      "unhighlight",
      "restore",
    ]);
    expect(record.parse(outcome.subAction?.highlight)).toEqual([{ selector: "#role", matched: 1 }]);
  });

  it("aSelectorThatMatchesNothingStillTakesTheScreenshotAndRecordsZero", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({ evaluate: read, capture: page(log, matched([0])), screenshot: shot(log) }),
    );
    const outcome = await exec.execute(inspect("#nobody-here"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
    expect(record.parse(outcome.subAction?.highlight)).toEqual([
      { selector: "#nobody-here", matched: 0 },
    ]);
    expect((outcome.diagnostics ?? []).filter((d) => d.severity !== "info")).toEqual([]);
  });

  it("recordsEverySelectorOfAListInTheOrderGiven", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({ evaluate: read, capture: page(log, matched([1, 3, 0])), screenshot: shot(log) }),
    );
    const outcome = await exec.execute(inspect(["#role", ".agent", "#admin-controls"]), ctx());
    expect(outcome.status).toBe("completed");
    expect(log).toContain("highlight #role | .agent | #admin-controls");
    expect(record.parse(outcome.subAction?.highlight)).toEqual([
      { selector: "#role", matched: 1 },
      { selector: ".agent", matched: 3 },
      { selector: "#admin-controls", matched: 0 },
    ]);
  });

  it("outlinesTheFailureScreenshotOfAnInspectionThatFailed", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: async () => ({ ok: false, reason: "missing" }),
        capture: page(log, matched([0])),
        screenshot: shot(log),
      }),
    );
    const outcome = await exec.execute(inspect("#role", "#role"), ctx());
    expect(outcome.status).toBe("failed");
    expect(log).toEqual([
      "hide",
      "highlight #role",
      "settle",
      "screenshot",
      "unhighlight",
      "restore",
    ]);
    expect(record.parse(outcome.subAction?.highlight)).toEqual([{ selector: "#role", matched: 0 }]);
  });

  it("aPageThatCannotAnswerTheHighlightCostsOnlyTheOutline", async () => {
    const log: string[] = [];
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: read,
        capture: page(log, async () => {
          throw new Error("Execution context was destroyed");
        }),
        screenshot: shot(log),
      }),
    );
    const outcome = await exec.execute(inspect("#role"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.highlight).toBeUndefined();
    expect(log).toEqual(["hide", "highlight #role", "settle", "screenshot", "restore"]);
  });

  it("warnsWhenTheOutlineCannotBeRemovedAfterTheScreenshot", async () => {
    const log: string[] = [];
    const answer = page(log, matched([1]));
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: read,
        capture: async (expression) => {
          if (expression === REMOVE_HIGHLIGHT_EXPRESSION) throw new Error("page wedged");
          return answer(expression);
        },
        screenshot: shot(log),
      }),
    );
    const outcome = await exec.execute(inspect("#role"), ctx());
    expect(outcome.status).toBe("completed");
    const warnings = (outcome.diagnostics ?? []).filter(
      (d) => d.code === WEB_CAPTURE_RESTORE_FAILED,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.detail).toBeUndefined();
    // A removal that could not confirm the outline cannot vouch for the counts.
    expect(outcome.subAction?.highlight).toBeUndefined();
  });

  it("dropsTheCountsWhenThePageReplacedItsDocumentBeforeTheScreenshot", async () => {
    const log: string[] = [];
    const answer = page(log, matched([1]));
    const { exec } = await buildReal(
      fakeDriver({
        evaluate: read,
        // The outline sheet went with the old document, so removal finds none.
        capture: async (expression) =>
          expression === REMOVE_HIGHLIGHT_EXPRESSION ? "absent" : answer(expression),
        screenshot: shot(log),
      }),
    );
    const outcome = await exec.execute(inspect("#role"), ctx());
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
    expect(outcome.subAction?.highlight).toBeUndefined();
    expect((outcome.diagnostics ?? []).filter((d) => d.severity !== "info")).toEqual([]);
  });

  it("aHighlightPastItsDeadlineStillGetsItsScreenshotAndItsRemoval", async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      let answerLate!: (answer: unknown) => void;
      const { exec } = await buildReal(
        fakeDriver({
          evaluate: read,
          capture: page(
            log,
            () =>
              new Promise((resolve) => {
                answerLate = resolve;
              }),
          ),
          screenshot: shot(log),
        }),
      );
      const pending = exec.execute(inspect("#role"), ctx());
      await vi.advanceTimersByTimeAsync(1_499);
      expect(log).toEqual(["hide", "highlight #role"]);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome.status).toBe("completed");
      // A timed-out outline may still land, so its removal is sent after it:
      // a page runs evaluations in order, so the late one cannot outlive it.
      expect(log).toEqual([
        "hide",
        "highlight #role",
        "settle",
        "screenshot",
        "unhighlight",
        "restore",
      ]);
      expect(outcome.subAction?.highlight).toBeUndefined();
      expect((outcome.diagnostics ?? []).filter((d) => d.severity !== "info")).toEqual([]);
      answerLate(JSON.stringify({ matched: [1] }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(outcome.subAction?.highlight).toBeUndefined();
      expect(log).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refusesAnEmptyOrOversizedHighlightWhenTheActionIsBuilt", () => {
    for (const highlight of ["", "   ", [], Array.from({ length: 9 }, (_, i) => `#s${i}`)]) {
      expect(() => inspect(highlight), JSON.stringify(highlight)).toThrow(z.ZodError);
    }
  });
});

describe("web executor — views", () => {
  const FACTS = JSON.stringify({
    href: "https://app.example/landed",
    title: "Home",
    width: 1280,
    height: 800,
    alert: false,
    outline: "main:main(h1:heading)",
  });

  it("eachViewStartsFromTheDeviceProfileNotFromTheViewBeforeIt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const calls: Array<string | null> = [];
      const { exec } = await buildReal(
        fakeDriver({
          emulateView: async (view) => {
            calls.push(view);
          },
          pageFacts: async () => FACTS,
          evaluate: async () => true,
        }),
        { browser: { runOn: ["desktop"], views: ["dark", "wide"] } },
      );
      let done = false;
      const pending = exec.execute(webExecutor.actions.goto("/home"), ctx()).finally(() => {
        done = true;
      });
      while (!done) {
        if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(200);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await pending;
      // a restore between the views keeps "wide" from inheriting "dark", whatever the array order
      expect(calls).toEqual(["dark", null, "wide", null]);
    } finally {
      vi.useRealTimers();
    }
  });
});
