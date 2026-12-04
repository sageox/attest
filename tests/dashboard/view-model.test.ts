import { describe, expect, it } from "vitest";

import type {
  CheckResult,
  Operation,
  RunEvent,
  RunScenarioResult,
} from "../../src/contracts/index.js";
import {
  renderScenarioBodyHtml,
  scenarioHeadlineBadge,
} from "../../src/dashboard/scenario-view.js";
import {
  type EvidenceContentResolver,
  NETWORK_ELIDED_KIND,
  buildConsoleLogHtml,
  buildDomSnapshotHtml,
  buildNetworkLogHtml,
  buildRestLadderHtml,
  buildSubprocLogHtml,
  evidencePanelFor,
  renderRunDiagnosticsHtml,
  renderScenarioDiagnosticsHtml,
  scenarioDiagnosticsFromFold,
  scenarioInstanceIdForSession,
  scenarioViewModelFromFold,
  scenarioViewModelFromReport,
  sessionRowStats,
} from "../../src/dashboard/view-model.js";
import {
  RunEventEmitter,
  applyRunEvent,
  buildRunReport,
  foldRunEvents,
  initialRunFold,
} from "../../src/events/index.js";
import type { Diagnostic, LlmUsage, RuntimeEnvelope } from "../../src/index.js";
import { must } from "../helpers/must.js";

const T0 = Date.UTC(2026, 7, 26, 12, 0, 0);
const INSTANCE = "checkout-cart--add-a-widget";

function usage(over: Partial<LlmUsage> = {}): LlmUsage {
  return {
    promptTokens: 120,
    completionTokens: 40,
    reasoningTokens: 0,
    cachedInputTokens: 800,
    inferenceTimeMs: 950,
    model: "anthropic/claude-sonnet-5",
    ...over,
  };
}

function envelope(over: Partial<RuntimeEnvelope> = {}): RuntimeEnvelope {
  return {
    version: 1,
    status: "completed",
    data: { ok: true },
    diagnostics: [],
    evidence: [],
    llm: [],
    subActions: [],
    timing: { startedAt: new Date(T0).toISOString(), durationMs: 40 },
    ...over,
  };
}

const OPEN_CART: Operation = {
  call: { surface: "web", module: "cart", verb: "openCart" },
  status: "passed",
  durationMs: 40,
  diagnostics: [],
  // A web verb's `collectEvidence` refs screenshot, dom and console only. The
  // session's `web/network.jsonl` has no ref and reaches the fixture through
  // `evidence-pulled`.
  evidence: [
    { kind: "screenshot", path: "web/001-openCart.png", label: "openCart after-screenshot" },
  ],
  envelope: envelope({ evidence: [], llm: [usage()] }),
  checks: [{ check: "the cart is empty", expr: ".count == 0", outcome: "passed", actual: null }],
};

const ADD_ITEM: Operation = {
  call: { surface: "web", module: "cart", verb: "addItem" },
  status: "failed",
  durationMs: 55,
  diagnostics: [],
  evidence: [
    { kind: "screenshot", path: "web/002-addItem.png" },
    { kind: "dom", path: "web/002-addItem.dom.html" },
  ],
  // A plan-cache hit: the model was never reached, so the usage record is all
  // zero.
  envelope: envelope({
    data: { badge: 0 },
    llm: [
      usage({ promptTokens: 0, completionTokens: 0, cachedInputTokens: 0, inferenceTimeMs: 3 }),
    ],
  }),
  checks: [{ check: "the cart badge shows 1", expr: ".badge == 1", outcome: "failed", actual: 0 }],
};

function fixtureEvents(): RunEvent[] {
  let now = T0 - 100;
  const emitter = new RunEventEmitter({
    clock: {
      now: () => {
        now += 100;
        return now;
      },
    },
  });
  emitter.emit({
    kind: "run-started",
    runId: "run-fixture",
    features: ["checkout/cart.feature"],
    network: { allowHosts: [], enforced: true, unrestricted: false },
    engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
  });
  emitter.emit({
    kind: "scenario-started",
    scenarioInstanceId: INSTANCE,
    feature: "checkout/cart.feature",
    scenario: "Add a widget",
    rule: null,
    personas: ["tina", "marcus"],
  });
  emitter.emit({
    kind: "session-ready",
    scenarioInstanceId: INSTANCE,
    persona: "tina",
    sessionId: "sid_tina",
    baseRelease: "attest-base-2026.08",
  });
  emitter.emit({
    kind: "session-ready",
    scenarioInstanceId: INSTANCE,
    persona: "marcus",
    sessionId: "sid_marcus",
    baseRelease: "attest-base-2026.08",
  });
  emitter.emit({
    kind: "step-started",
    scenarioInstanceId: INSTANCE,
    stepText: "Given tina has an empty cart",
    phase: "given",
    persona: "tina",
    source: { l2File: "business-actions/cart.md", kind: "action" },
  });
  emitter.emit({ kind: "operation-finished", scenarioInstanceId: INSTANCE, operation: OPEN_CART });
  emitter.emit({
    kind: "step-finished",
    scenarioInstanceId: INSTANCE,
    status: "passed",
    durationMs: 120,
  });
  emitter.emit({
    kind: "step-started",
    scenarioInstanceId: INSTANCE,
    stepText: "When tina adds a widget",
    phase: "when",
    persona: "tina",
    source: { l2File: "business-actions/cart.md", kind: "action" },
  });
  emitter.emit({ kind: "operation-finished", scenarioInstanceId: INSTANCE, operation: ADD_ITEM });
  emitter.emit({
    kind: "step-finished",
    scenarioInstanceId: INSTANCE,
    status: "failed",
    durationMs: 90,
  });
  // Only op 1's evidence landed — op 2's screenshot and DOM are named gaps.
  emitter.emit({
    kind: "evidence-pulled",
    scenarioInstanceId: INSTANCE,
    refs: [
      { persona: "tina", path: "web/001-openCart.png" },
      { persona: "tina", path: "web/network.jsonl" },
    ],
  });
  emitter.emit({
    kind: "scenario-finished",
    scenarioInstanceId: INSTANCE,
    outcome: "failed",
    sessionStatus: "completed",
    // As the runner stamps them: the business failure is error severity, and a
    // lost capture is a warning because a pull gap never decides a verdict.
    diagnostics: [
      {
        severity: "error",
        code: "attest.runner.scenario-failed",
        message: "the cart badge shows 1: .badge == 1 but got 0",
      },
      {
        severity: "warning",
        code: "attest.runner.evidence-pull-failed",
        message: "2 evidence file(s) could not be pulled into the run directory",
      },
    ],
  });
  emitter.emit({
    kind: "run-finished",
    finalizeStatus: "failed",
    durationMs: 1200,
    browser: { mode: "real" },
    diagnostics: [
      {
        severity: "warning",
        code: "attest.runner.journal-write-failed",
        message: "journal append failed: ENOSPC",
      },
    ],
  });
  return [...emitter.events];
}

describe("live fold (mid-run): the SPA's incremental view", () => {
  // The first step has closed and the second is open. There is no
  // `evidence-pulled` yet: the runner emits it once, at scenario teardown.
  function midRunFold(upToSeq = 8): ReturnType<typeof initialRunFold> {
    const fold = initialRunFold();
    for (const event of fixtureEvents().slice(0, upToSeq)) applyRunEvent(fold, event);
    return fold;
  }

  it("an open step renders as RUNNING with outcome still unknown", () => {
    const model = must(scenarioViewModelFromFold(midRunFold(), INSTANCE));
    expect(model.header.outcome).toBe("unknown");
    expect(model.header.status).toBe("active");
    expect(model.header.endedAt).toBeUndefined();
    expect(model.gherkinSteps.at(-1)?.status).toBe("running");
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain(">RUNNING</span>");
  });

  it("aNotYetPulledEvidenceRefIsNeverRenderedAsACaptureFailure", () => {
    const model = must(scenarioViewModelFromFold(midRunFold(), INSTANCE));
    const bundle = must(must(model.gherkinSteps[0]).verbCalls[0]).bundle;
    expect(bundle?.fileCount).toBe(1);
    const evidenceHtml = bundle?.evidenceHtml ?? "";
    expect(evidenceHtml).not.toContain("did not land");
    expect(evidenceHtml).not.toContain("attest.runner.evidence-pull-failed");
    expect(evidenceHtml).not.toContain("check fail");
    expect(evidenceHtml).not.toContain("✗");
    expect(evidenceHtml).toContain('<li class="check pending">');
    expect(evidenceHtml).toContain(
      "bytes are pulled into the run directory when the scenario ends",
    );
    expect(evidenceHtml).toContain("tina/web/001-openCart.png");
    expect(bundle?.screenshotSrc).toBeUndefined();
    expect(bundle?.screenshotFilename).toBeUndefined();
    expect(bundle?.networkHtml).toBeUndefined();
    expect(model.orphanBundles).toEqual([]);

    const html = renderScenarioBodyHtml(model);
    expect(html).toContain("<h4>Evidence</h4>");
    expect(html).not.toContain("did not land");
  });

  it("theSameRefFlipsToLandedTheMomentTheTeardownPullFolds", () => {
    const pulledFold = foldRunEvents(fixtureEvents());
    const after = must(scenarioViewModelFromFold(pulledFold, INSTANCE));
    expect(must(must(after.gherkinSteps[0]).verbCalls[0]).bundle?.evidenceHtml).toContain(
      '<li class="check pass">',
    );
    expect(must(must(after.gherkinSteps[1]).verbCalls[0]).bundle?.evidenceHtml).toContain(
      "recorded but did not land",
    );
    const before = must(scenarioViewModelFromFold(midRunFold(10), INSTANCE));
    expect(must(must(before.gherkinSteps[1]).verbCalls[0]).bundle?.evidenceHtml).toContain(
      '<li class="check pending">',
    );
  });
});

describe("terminal fold: the detail view over the full fixture journal", () => {
  const fold = foldRunEvents(fixtureEvents());
  const model = must(scenarioViewModelFromFold(fold, INSTANCE));

  it("maps the header: verdict, timing, personas, provenance, failure headline", () => {
    expect(model.header.sessionId).toBe("sid_tina");
    expect(model.header.scenarioName).toBe("Add a widget");
    expect(model.header.feature).toBe("checkout/cart.feature");
    expect(model.header.outcome).toBe("failed");
    expect(model.header.status).toBe("ended"); // sessionStatus completed
    expect(model.header.durationMs).toBeGreaterThan(0);
    expect(model.header.personaMap).toEqual([
      ["tina", "sid_tina"],
      ["marcus", "sid_marcus"],
    ]);
    expect(model.header.baseReleases).toBe("attest-base-2026.08");
    // The error diagnostic outranks the first failed check because it carries the
    // evaluated reason.
    expect(model.header.failureReason).toBe("the cart badge shows 1: .badge == 1 but got 0");
  });

  it("maps steps and operations: statuses, seqs, reasons, the failing envelope", () => {
    expect(model.hasGherkin).toBe(true);
    expect(model.gherkinSteps.map((s) => s.status)).toEqual(["pass", "fail"]);
    expect(model.allVerbCalls.map((v) => v.seq)).toEqual(["001", "002"]);
    const failStep = must(model.gherkinSteps[1]);
    expect(failStep.reason).toBe("the cart badge shows 1");
    expect(failStep.envelope).toBeDefined();
    expect(failStep.persona).toBe("tina");
    expect(failStep.source).toEqual({ l2File: "business-actions/cart.md", variant: "action" });
    const call = must(failStep.verbCalls[0]);
    expect(call.method).toBe("web");
    expect(call.path).toBe("cart/addItem");
    expect(call.status).toBe("failed");
  });

  it("maps checks: failure-only actuals, and the implicit completion gate expr", () => {
    const passChecks = must(must(model.gherkinSteps[0]).verbCalls[0]).checks;
    expect(passChecks).toEqual([
      { expr: ".count == 0", check: "the cart is empty", outcome: "pass" },
    ]);
    const failChecks = must(must(model.gherkinSteps[1]).verbCalls[0]).checks;
    expect(failChecks).toEqual([
      { expr: ".badge == 1", check: "the cart badge shows 1", outcome: "fail", actual: 0 },
    ]);
    // A null expr is the implicit no-assertions gate — named, not blank.
    const implicit = scenarioViewModelFromReport({
      scenarioInstanceId: "x--y",
      feature: "f.feature",
      report: {
        version: 2,
        scenario: "y",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: new Date(T0).toISOString(),
        durationMs: 10,
        sessions: [{ persona: "p", sessionId: "sid_p", baseRelease: null }],
        steps: [
          {
            stepText: "Given a thing",
            phase: "given",
            persona: "p",
            source: { l2File: "l2.md", kind: "action" },
            status: "passed",
            startedAt: new Date(T0).toISOString(),
            durationMs: 5,
            operations: [
              {
                call: { surface: "cli", module: "shell", verb: "run" },
                status: "passed",
                durationMs: 5,
                diagnostics: [],
                evidence: [],
                checks: [{ check: "completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: [],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      },
    });
    expect(must(must(implicit.gherkinSteps[0]).verbCalls[0]).checks?.[0]?.expr).toBe(
      'status == "completed"',
    );
  });

  it("pulledEvidence drives landed vs named-gap rendering", () => {
    const landedBundle = must(must(model.gherkinSteps[0]).verbCalls[0]).bundle;
    expect(landedBundle?.fileCount).toBe(1);
    expect(landedBundle?.evidenceHtml).toContain("✓");
    expect(landedBundle?.evidenceHtml).toContain("tina/web/001-openCart.png");
    expect(landedBundle?.screenshotFilename).toBe("tina/web/001-openCart.png");
    expect(landedBundle?.screenshotNote).toBe("this view reads no files from disk");

    const gapBundle = must(must(model.gherkinSteps[1]).verbCalls[0]).bundle;
    expect(gapBundle?.evidenceHtml).toContain("recorded but did not land");
    expect(gapBundle?.evidenceHtml).toContain("attest.runner.evidence-pull-failed");
    expect(gapBundle?.evidenceHtml).not.toContain("<a ");
    expect(gapBundle?.screenshotFilename).toBeUndefined();
    expect(gapBundle?.screenshotSrc).toBeUndefined();
  });

  it("the full render carries the panels: steps, evidence, priced cost", () => {
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain("Given tina has an empty cart");
    expect(html).toContain("When tina adds a widget");
    expect(html).toContain("<h4>Evidence</h4>");
    expect(html).toContain("Personas in this scenario:");
    // The fold prices the fixture's sonnet-5 records: 120 x $2/M + 800 x $0.20/M
    // cache read + 40 x $10/M = $0.0008.
    expect(html).toContain("$0.0008");
    // Never fmtUsd's zero form — a run that spent tokens must not read "free".
    expect(html).not.toContain("$0.00 ");
    expect(html).toContain("1 LLM calls · 50% cache hits");
  });

  it("an evidence resolver lights the panels up (screenshot, network, console, TUI)", () => {
    const networkJsonl = [
      JSON.stringify({ kind: "truncated", dropped: 3, cap: 2000, note: "cap hit" }),
      JSON.stringify({
        kind: "coverage",
        mainEnable: "confirmed",
        mainSpansPresent: true,
        childTargetsSeen: 1,
        childTargetsSubscribed: 0,
        childTargetsWithSpans: 0,
        note: "1 announced child target was never subscribed",
      }),
      JSON.stringify({
        ts: new Date(T0).toISOString(),
        requestId: "1",
        method: "GET",
        url: "https://app.example.com/cart",
        status: 200,
        durationMs: 31,
        outcome: "complete",
      }),
      JSON.stringify({
        ts: new Date(T0).toISOString(),
        requestId: "2",
        method: "POST",
        url: "https://app.example.com/api/cart",
        status: 500,
        durationMs: 87,
        outcome: "complete",
      }),
      JSON.stringify({
        ts: new Date(T0).toISOString(),
        requestId: "3",
        method: "GET",
        url: "https://cdn.example.com/x.js",
        failed: true,
        errorText: "net::ERR_NAME_NOT_RESOLVED",
        outcome: "failed",
      }),
    ].join("\n");
    const asked: string[] = [];
    const resolve: EvidenceContentResolver = (persona, path, kind) => {
      asked.push(`${persona} ${path} ${kind}`);
      if (persona !== "tina") return undefined;
      if (path === "web/001-openCart.png")
        return { imageSrc: "../../scenarios/i/tina/web/001-openCart.png" };
      if (path === "web/network.jsonl") return { text: networkJsonl };
      return undefined;
    };
    const lit = must(scenarioViewModelFromFold(fold, INSTANCE, { evidence: resolve }));
    const bundle = must(must(lit.gherkinSteps[0]).verbCalls[0]).bundle;
    expect(bundle?.screenshotSrc).toBe("../../scenarios/i/tina/web/001-openCart.png");
    // The network ladder comes off the session's ambient capture, which no
    // operation holds a ref for, so it renders in the ambient bundle, not on a verb.
    expect(asked).toContain("tina web/network.jsonl web-network");
    const ambient = must(lit.orphanBundles[0]);
    expect(ambient.fileCount).toBe(1);
    const net = ambient.networkHtml ?? "";
    expect(net).toContain("truncated: 3 request(s) evicted beyond the 2000-request cap");
    expect(net).toContain("coverage: 1 announced child target was never subscribed");
    expect(net).toContain('<span class="s s2">200</span>');
    expect(net).toContain('<span class="s s5">500</span>');
    expect(net).toContain("✗ net::ERR_NAME_NOT_RESOLVED");
  });

  it("aLandedCaptureNoOperationRecordedIsStillNamedOnThePage", () => {
    // `pulledEvidence` is not a subset of the operations' refs: the sink pulls
    // `web/network.jsonl`, which no EvidenceRef names. No resolver here, as in the
    // live dashboard, which reads no files.
    const html = renderScenarioBodyHtml(model);
    expect(model.orphanBundles.map((b) => b.fileCount)).toEqual([1]);
    expect(html).toContain("landed with the session — recorded by no operation");
    expect(html).toContain("<code>tina/web/network.jsonl</code>");
    expect(must(model.orphanBundles[0]).evidenceHtml).not.toContain("did not land");
    expect(must(model.orphanBundles[0]).evidenceHtml).not.toContain("<a ");
  });

  it("aGangMembersPageStatesTheSessionTheRouteAddressesNotTheFirstPersonas", () => {
    // One scenario body serves two sessions, so the header's session id must come
    // from the route, not `sessions[0]`.
    const marcus = must(scenarioViewModelFromFold(fold, INSTANCE, { sessionId: "sid_marcus" }));
    expect(marcus.header.sessionId).toBe("sid_marcus");
    expect(renderScenarioBodyHtml(marcus)).toContain(
      "<dt>Session id</dt><dd><code>sid_marcus</code></dd>",
    );
    expect(
      must(scenarioViewModelFromFold(fold, INSTANCE, { sessionId: "sid_ghost" })).header.sessionId,
    ).toBe("sid_tina");
    expect(model.header.sessionId).toBe("sid_tina");
  });
});

describe("a surface that records no evidence refs at all", () => {
  // `cliExecutor` declares `evidence: {}`, so every operation has no evidence
  // refs while the runner still routes the redacted transcript into the run
  // directory.
  function cliScenario(): RunScenarioResult {
    return {
      scenarioInstanceId: "cli--build",
      feature: "build/cli.feature",
      report: {
        version: 2,
        scenario: "the build runs",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: new Date(T0).toISOString(),
        durationMs: 10,
        sessions: [{ persona: "dev", sessionId: "sid_dev", baseRelease: null }],
        steps: [
          {
            stepText: "When dev runs the build",
            phase: "when",
            persona: "dev",
            source: { l2File: "l2.md", kind: "action" },
            status: "passed",
            startedAt: new Date(T0).toISOString(),
            durationMs: 5,
            operations: [
              {
                call: { surface: "cli", module: "shell", verb: "run" },
                status: "passed",
                durationMs: 5,
                diagnostics: [],
                evidence: [],
                checks: [{ check: "completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: [{ persona: "dev", path: "subproc/001-build.log" }],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      },
    };
  }

  it("theTranscriptOnDiskIsNamedEvenThoughNoOperationRefsIt", () => {
    const model = scenarioViewModelFromReport(cliScenario());
    expect(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle).toBeUndefined();
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain("<code>dev/subproc/001-build.log</code>");
    expect(html).toContain("<h4>Evidence</h4>");
  });

  it("aConsumerThatCanReadTheBytesLinksThemFromThatSameRow", () => {
    const model = scenarioViewModelFromReport(cliScenario(), {
      evidence: (persona, path, kind) =>
        // A transcript lands with no kind, so a consumer routes it by path.
        persona === "dev" && path === "subproc/001-build.log" && kind === ""
          ? { href: "../scenarios/cli--build/dev/subproc/001-build.log", note: "2.0 KB · linked" }
          : undefined,
    });
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain(
      '<a href="../scenarios/cli--build/dev/subproc/001-build.log"><code>dev/subproc/001-build.log</code></a>',
    );
    expect(html).toContain("2.0 KB · linked");
  });
});

describe("cli transcript attribution by invocation ordinal", () => {
  // The cli executor's command-result diagnostic carries the runner's
  // invocation ordinal, and the runner stamps the same ordinal into the
  // transcript filename.
  const LOG_PATH = "subproc/2026-08-27T19-00-10-135Z-000001-sanity.log";

  function commandResult(ordinal: number): Diagnostic {
    return {
      severity: "info",
      code: "attest.cli.command-result",
      message: "uname -sm → exit 0 in 3ms",
      detail: { command: "uname", exitCode: 0, durationMs: 3, ordinal },
    };
  }

  function cliRunScenario(over: {
    ordinal?: number;
    pulled?: Array<{ persona: string; path: string }>;
  }): RunScenarioResult {
    return {
      scenarioInstanceId: "cli--sanity",
      feature: "smoke/sanity.feature",
      report: {
        version: 2,
        scenario: "the sanity command runs",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: new Date(T0).toISOString(),
        durationMs: 10,
        sessions: [{ persona: "robin", sessionId: "sid_robin", baseRelease: null }],
        steps: [
          {
            stepText: "When robin runs the sanity command",
            phase: "when",
            persona: "robin",
            source: { l2File: "l2.md", kind: "action" },
            status: "passed",
            startedAt: new Date(T0).toISOString(),
            durationMs: 5,
            operations: [
              {
                call: { surface: "smoke", module: "session", verb: "run" },
                status: "passed",
                durationMs: 5,
                diagnostics: [commandResult(over.ordinal ?? 1)],
                evidence: [],
                checks: [{ check: "completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: over.pulled ?? [{ persona: "robin", path: LOG_PATH }],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      },
    };
  }

  it("aMatchedTranscriptRendersUnderItsOperationNotTheAmbientBundle", () => {
    const model = scenarioViewModelFromReport(cliRunScenario({}), {
      evidence: (persona, path) =>
        persona === "robin" && path === LOG_PATH
          ? { text: subprocLog(), href: `../scenarios/cli--sanity/robin/${path}` }
          : undefined,
    });
    const bundle = must(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle);
    expect(bundle.fileCount).toBe(1);
    expect(bundle.subprocHtml).toContain('<span class="cmd">npm run build</span>');
    expect(model.orphanBundles).toEqual([]);
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain("command transcript — matched by invocation ordinal");
    expect(html).toContain(`<a href="../scenarios/cli--sanity/robin/${LOG_PATH}">`);
    expect(html).not.toContain("recorded by no operation");
    expect(html).not.toContain("No evidence captured for this operation.");
  });

  it("aConsumerWithNoResolverStillNamesTheAttributedFile", () => {
    const model = scenarioViewModelFromReport(cliRunScenario({}));
    const bundle = must(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle);
    expect(bundle.fileCount).toBe(1);
    expect(bundle.subprocHtml).toBeUndefined();
    expect(bundle.evidenceHtml).toContain(`<code>robin/${LOG_PATH}</code>`);
    expect(model.orphanBundles).toEqual([]);
  });

  it("anOrdinalWithNoLandedTranscriptClaimsNothing", () => {
    const model = scenarioViewModelFromReport(cliRunScenario({ pulled: [] }));
    expect(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle).toBeUndefined();
  });

  it("theMatchIsKeyedByPersonaAsWellAsOrdinal", () => {
    // Ordinals are session-scoped.
    const model = scenarioViewModelFromReport(
      cliRunScenario({ pulled: [{ persona: "marcus", path: LOG_PATH }] }),
    );
    expect(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle).toBeUndefined();
    expect(model.orphanBundles).toHaveLength(1);
    expect(must(model.orphanBundles[0]).label).toBe("marcus");
  });

  it("aTranscriptWhoseFilenameCarriesADifferentOrdinalStaysAmbient", () => {
    const model = scenarioViewModelFromReport(cliRunScenario({ ordinal: 2 }));
    expect(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle).toBeUndefined();
    expect(model.orphanBundles).toHaveLength(1);
  });
});

describe("the recorded request body renders in the Driver API call panel", () => {
  function bodyScenario(body?: Record<string, string>): RunScenarioResult {
    return {
      scenarioInstanceId: "signup--violet",
      feature: "signup/violet.feature",
      report: {
        version: 2,
        scenario: "Violet signs up",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: new Date(T0).toISOString(),
        durationMs: 10,
        sessions: [{ persona: "violet", sessionId: "sid_violet", baseRelease: null }],
        steps: [
          {
            stepText: "When Violet signs up",
            phase: "when",
            persona: "violet",
            source: { l2File: "l2.md", kind: "action" },
            status: "passed",
            startedAt: new Date(T0).toISOString(),
            durationMs: 5,
            operations: [
              {
                call: { surface: "web", module: "signup", verb: "createAccount" },
                status: "passed",
                durationMs: 5,
                ...(body !== undefined ? { body } : {}),
                diagnostics: [],
                evidence: [],
                checks: [{ check: "completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: [],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      },
    };
  }

  it("aRecordedBodyBecomesAParamsBlockInThePanel", () => {
    const model = scenarioViewModelFromReport(
      bodyScenario({ email: "<email>", password: "<redacted>", plan: "starter" }),
    );
    const bundle = must(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle);
    expect(bundle.paramsJson).toContain('"plan": "starter"');
    const html = renderScenarioBodyHtml(model);
    expect(html).toContain('<pre class="call-params">');
    expect(html).toContain("&quot;password&quot;: &quot;&lt;redacted&gt;&quot;");
    expect(html).not.toContain("No evidence captured for this operation.");
  });

  it("anOperationWithoutARecordedBodyRendersNoParamsBlock", () => {
    const model = scenarioViewModelFromReport(bodyScenario());
    expect(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle).toBeUndefined();
    expect(renderScenarioBodyHtml(model)).not.toContain('<pre class="call-params">');
  });
});

describe("one operation, two landed screenshots", () => {
  function twoShotReport(): RunScenarioResult {
    return {
      scenarioInstanceId: "shots--two",
      feature: "shots/two.feature",
      report: {
        version: 2,
        scenario: "two shots",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: new Date(T0).toISOString(),
        durationMs: 10,
        sessions: [{ persona: "p", sessionId: "sid_p", baseRelease: null }],
        steps: [
          {
            stepText: "When p opens the cart",
            phase: "when",
            persona: "p",
            source: { l2File: "l2.md", kind: "action" },
            status: "passed",
            startedAt: new Date(T0).toISOString(),
            durationMs: 5,
            operations: [
              {
                call: { surface: "web", module: "cart", verb: "openCart" },
                status: "passed",
                durationMs: 5,
                diagnostics: [],
                evidence: [
                  { kind: "screenshot", path: "web/001-before.png" },
                  { kind: "screenshot", path: "web/002-after.png" },
                ],
                checks: [{ check: "completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: [
          { persona: "p", path: "web/001-before.png" },
          { persona: "p", path: "web/002-after.png" },
        ],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      },
    };
  }

  function bundleWith(resolve: EvidenceContentResolver) {
    const model = scenarioViewModelFromReport(twoShotReport(), { evidence: resolve });
    return must(must(must(model.gherkinSteps[0]).verbCalls[0]).bundle);
  }

  const NOT_A_PNG = "900 B · not a readable PNG";
  const IMAGE_SRC = "../../scenarios/i/p/web/002-after.png";

  it("aLaterDrawableScreenshotLeavesNoOmissionNoteBehindIt", () => {
    // The first ref resolves without bytes and the second supplies an image. The
    // bundle must not state both that the screenshot is drawn and that it is only
    // named.
    const bundle = bundleWith((_persona, path) =>
      path === "web/002-after.png" ? { imageSrc: IMAGE_SRC } : { note: NOT_A_PNG },
    );
    expect(bundle.screenshotSrc).toBe(IMAGE_SRC);
    expect(bundle.screenshotFilename).toBeUndefined();
    expect(bundle.screenshotNote).toBeUndefined();
    const html = renderScenarioBodyHtml(
      scenarioViewModelFromReport(twoShotReport(), {
        evidence: (_persona, path) =>
          path === "web/002-after.png" ? { imageSrc: IMAGE_SRC } : { note: NOT_A_PNG },
      }),
    );
    expect(html).not.toContain("Screenshot not shown here");
    expect(html).toContain("web/001-before.png");
    expect(html).toContain(NOT_A_PNG);
  });

  it("aScreenshotNoRefCouldDrawIsStillNamedWithItsReason", () => {
    // With nothing drawable, the filename and note must still be there.
    const bundle = bundleWith(() => ({ note: NOT_A_PNG }));
    expect(bundle.screenshotSrc).toBeUndefined();
    expect(bundle.screenshotFilename).toBe("p/web/001-before.png");
    expect(bundle.screenshotNote).toBe(NOT_A_PNG);
  });
});

function reportWithCheck(check: CheckResult): RunScenarioResult {
  return {
    scenarioInstanceId: "x--y",
    feature: "f.feature",
    report: {
      version: 2,
      scenario: "y",
      rule: null,
      outcome: check.outcome === "failed" ? "failed" : "passed",
      sessionStatus: "completed",
      startedAt: new Date(T0).toISOString(),
      durationMs: 10,
      sessions: [{ persona: "p", sessionId: "sid_p", baseRelease: null }],
      steps: [
        {
          stepText: "Then the user email is a@example.com",
          phase: "then",
          persona: "p",
          source: { l2File: "l2.md", kind: "verification" },
          status: check.outcome === "failed" ? "failed" : "passed",
          startedAt: new Date(T0).toISOString(),
          durationMs: 5,
          operations: [
            {
              call: { surface: "api", module: "users", verb: "get" },
              status: check.outcome === "failed" ? "failed" : "passed",
              durationMs: 5,
              diagnostics: [],
              evidence: [],
              checks: [check],
            },
          ],
        },
      ],
      pulledEvidence: [],
      diagnostics: [],
      llm: {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        costUsd: 0,
        verbCallCount: 0,
        meteredCallCount: 0,
        llmCallCount: 0,
      },
    },
  };
}

describe("a failed check's actual survives to the panel, null included", () => {
  it("aSelectorThatResolvedToNothingRendersItsNullRatherThanNoActualAtAll", () => {
    // `actual: null` is the runner's encoding for "the selector did not resolve"
    // (a JSON `null` shares it), and it must still render.
    const model = scenarioViewModelFromReport(
      reportWithCheck({
        check: "the user email is a@example.com",
        expr: '.body.user.email == "a@example.com"',
        outcome: "failed",
        actual: null,
      }),
    );
    const checks = must(must(must(model.gherkinSteps[0]).verbCalls[0]).checks);
    expect(checks).toEqual([
      {
        expr: '.body.user.email == "a@example.com"',
        check: "the user email is a@example.com",
        outcome: "fail",
        actual: null,
      },
    ]);
    expect(renderScenarioBodyHtml(model)).toContain('<span class="check-actual">→ null</span>');
  });

  it("aPassedChecksNullByContractActualIsStillNeverPrinted", () => {
    // A passing check's stored `actual` is `null` by contract (the CheckResult
    // refine enforces it).
    const model = scenarioViewModelFromReport(
      reportWithCheck({
        check: "the response is ok",
        expr: ".status == 200",
        outcome: "passed",
        actual: null,
      }),
    );
    const checks = must(must(must(model.gherkinSteps[0]).verbCalls[0]).checks);
    expect(checks).toEqual([
      { expr: ".status == 200", check: "the response is ok", outcome: "pass" },
    ]);
    expect(renderScenarioBodyHtml(model)).not.toContain("check-actual");
  });
});

describe("failure headline: it only ever explains a verdict the badge shows", () => {
  // Leak diagnostics ride `scenario-finished` regardless of the verdict.
  function passingScenarioEvents(diagnostics: Diagnostic[]): RunEvent[] {
    let now = T0 - 100;
    const emitter = new RunEventEmitter({
      clock: {
        now: () => {
          now += 100;
          return now;
        },
      },
    });
    emitter.emit({
      kind: "run-started",
      runId: "run-leak",
      features: ["checkout/cart.feature"],
      network: { allowHosts: [], enforced: true, unrestricted: false },
      engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
    });
    emitter.emit({
      kind: "scenario-started",
      scenarioInstanceId: INSTANCE,
      feature: "checkout/cart.feature",
      scenario: "Add a widget",
      rule: null,
      personas: ["tina"],
    });
    emitter.emit({
      kind: "session-ready",
      scenarioInstanceId: INSTANCE,
      persona: "tina",
      sessionId: "sid_tina",
      baseRelease: "attest-base-2026.08",
    });
    emitter.emit({
      kind: "step-started",
      scenarioInstanceId: INSTANCE,
      stepText: "Given tina has an empty cart",
      phase: "given",
      persona: "tina",
      source: { l2File: "business-actions/cart.md", kind: "action" },
    });
    emitter.emit({
      kind: "operation-finished",
      scenarioInstanceId: INSTANCE,
      operation: OPEN_CART,
    });
    emitter.emit({
      kind: "step-finished",
      scenarioInstanceId: INSTANCE,
      status: "passed",
      durationMs: 40,
    });
    emitter.emit({
      kind: "scenario-finished",
      scenarioInstanceId: INSTANCE,
      outcome: "passed",
      // ADR-003's two axes: the session failed while the business verdict passed.
      sessionStatus: "failed",
      diagnostics,
    });
    return [...emitter.events];
  }

  const UNREAPED: Diagnostic = {
    severity: "error",
    code: "attest.runner.substrate-unreaped",
    message:
      "session sid_tina could not be reclaimed: it was still standing after 3 teardown attempts. remedy: once nothing else is running, reclaim the leftovers with `attest prune`.",
  };

  it("anErrorDiagnosticOverAPassingVerdictIsNeverRenderedAsAFailure", () => {
    // `attest.runner.substrate-unreaped` is error severity and emitted regardless
    // of the business verdict, so it must not headline a passed scenario.
    const model = must(
      scenarioViewModelFromFold(foldRunEvents(passingScenarioEvents([UNREAPED])), INSTANCE),
    );
    expect(model.header.outcome).toBe("passed");
    expect(model.header.failureReason).toBeUndefined();
    const html = renderScenarioBodyHtml(model);
    expect(html).not.toContain('<span class="l">Failure</span>');
    expect(scenarioHeadlineBadge(model.header)).toContain(">PASSED<");
  });

  it("theLeakThatCannotBeAHeadlineIsStillNamedInTheDiagnosticsStrip", () => {
    const fold = foldRunEvents(passingScenarioEvents([UNREAPED]));
    const html = renderScenarioDiagnosticsHtml(scenarioDiagnosticsFromFold(fold, INSTANCE));
    expect(html).toContain("Scenario diagnostic · error · attest.runner.substrate-unreaped");
    expect(html).toContain("could not be reclaimed");
  });

  it("aGangThatNeverBootedKeepsItsHeadlineThoughNoVerdictWasAsserted", () => {
    // A bootstrap fault finishes the scenario `unknown` with sessionStatus
    // `failed`, so there the headline must survive.
    const events = passingScenarioEvents([]).map((event) =>
      event.kind === "scenario-finished"
        ? {
            ...event,
            outcome: "unknown" as const,
            diagnostics: [
              {
                severity: "error" as const,
                code: "attest.runner.gang-bootstrap-failed",
                message:
                  'gang for "Add a widget" could not be admitted (boot-timeout): vm never came up',
              },
            ],
          }
        : event,
    );
    const model = must(scenarioViewModelFromFold(foldRunEvents(events), INSTANCE));
    expect(model.header.failureReason).toContain("could not be admitted");
    expect(scenarioHeadlineBadge(model.header)).toContain(">FAILED<");
    expect(renderScenarioBodyHtml(model)).toContain('<span class="l">Failure</span>');
  });
});

describe("scenario-level diagnostics strip", () => {
  it("aWarningOnAPassedScenarioIsSurfacedThoughTheHeadlineFiltersToErrors", () => {
    // `attest.runner.evidence-pull-failed` is a warning when the scenario
    // otherwise passed, so the error-only failure headline never carries it.
    const html = renderScenarioDiagnosticsHtml([
      {
        severity: "warning",
        code: "attest.runner.evidence-pull-failed",
        message:
          "evidence ref web/003-checkout.png has no bytes under the run directory — the pull failed: ENOSPC",
      },
    ]);
    expect(html).toContain("Scenario diagnostic · warning · attest.runner.evidence-pull-failed");
    expect(html).toContain("the pull failed: ENOSPC");
    expect(html).toContain("web/003-checkout.png");
  });

  it("escapesTheDiagnosticMessageItRendersVerbatim", () => {
    const html = renderScenarioDiagnosticsHtml([
      { severity: "error", code: "attest.runner.teardown-failed", message: "<script>x</script>" },
    ]);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("is empty (and so invisible) when the scenario recorded no faults", () => {
    expect(renderScenarioDiagnosticsHtml([])).toBe("");
  });

  it("stylesInfoNeutralAndWarningAmberSoInfoNeverLooksLikeAnError", () => {
    const html = renderScenarioDiagnosticsHtml([
      {
        severity: "info",
        code: "attest.backend.shuru.substrate-version",
        message: "session substrate: shuru 0.11.0",
      },
      {
        severity: "warning",
        code: "attest.runner.evidence-pull-failed",
        message: "missing screenshot",
      },
      {
        severity: "error",
        code: "attest.runner.teardown-failed",
        message: "vm wedged",
      },
    ]);
    expect(html).toContain(
      '<div class="alert alert-info"><span class="l">Scenario diagnostic · info · attest.backend.shuru.substrate-version</span>',
    );
    expect(html).toContain(
      '<div class="alert alert-warn"><span class="l">Scenario diagnostic · warning · attest.runner.evidence-pull-failed</span>',
    );
    expect(html).toContain(
      '<div class="alert"><span class="l">Scenario diagnostic · error · attest.runner.teardown-failed</span>',
    );

    const runHtml = renderRunDiagnosticsHtml([
      { severity: "info", code: "attest.info", message: "fyi" },
    ]);
    expect(runHtml).toContain(
      '<div class="alert alert-info"><span class="l">Run diagnostic · info · attest.info</span>',
    );
  });

  it("readsTheScenariosOwnDiagnosticsOffTheFoldOnlyOnceItHasFinished", () => {
    const events = fixtureEvents();
    const midRun = foldRunEvents(events.slice(0, 6));
    expect(scenarioDiagnosticsFromFold(midRun, INSTANCE)).toEqual([]);
    expect(scenarioDiagnosticsFromFold(foldRunEvents(events), "nope--nope")).toEqual([]);

    const terminal = foldRunEvents(events);
    const diagnostics = scenarioDiagnosticsFromFold(terminal, INSTANCE);
    expect(diagnostics.map((d) => d.code)).toEqual([
      "attest.runner.scenario-failed",
      "attest.runner.evidence-pull-failed",
    ]);
    expect(renderScenarioDiagnosticsHtml(diagnostics)).toContain(
      "2 evidence file(s) could not be pulled into the run directory",
    );
  });
});

describe("sessions list stats off the fold (the table's Steps/Cost columns)", () => {
  const fold = foldRunEvents(fixtureEvents());

  it("counts the persona's operations and derives its LLM rollup", () => {
    const tina = sessionRowStats(fold, "sid_tina");
    expect(tina.operationCount).toBe(2);
    expect(tina.llm.verbCallCount).toBe(2); // both LLM-capable calls
    expect(tina.llm.meteredCallCount).toBe(2); // both wrote a usage record
    expect(tina.llm.llmCallCount).toBe(1); // one reached the model
    expect(tina.llm.costUsd).toBeCloseTo(0.0008, 12); // priced by the fold
    const marcus = sessionRowStats(fold, "sid_marcus");
    expect(marcus.operationCount).toBe(0);
  });

  it("a session the fold has not seen reads as zeros, not a crash", () => {
    expect(sessionRowStats(fold, "sid_ghost")).toEqual({
      operationCount: 0,
      llm: { costUsd: 0, verbCallCount: 0, meteredCallCount: 0, llmCallCount: 0 },
    });
  });

  it("routes a session id to its scenario instance", () => {
    expect(scenarioInstanceIdForSession(fold, "sid_marcus")).toBe(INSTANCE);
    expect(scenarioInstanceIdForSession(fold, "sid_ghost")).toBeUndefined();
  });
});

describe("run-level diagnostics strip", () => {
  it("renders each diagnostic, with the journal-degradation prefix note", () => {
    const fold = foldRunEvents(fixtureEvents());
    const html = renderRunDiagnosticsHtml(fold.finished?.diagnostics ?? []);
    expect(html).toContain("Run diagnostic · warning · attest.runner.journal-write-failed");
    expect(html).toContain("journal append failed: ENOSPC");
    expect(html).toContain("strict prefix of this run");
    expect(html).toContain("run-report.json is the complete record");
  });

  it("is empty (and so invisible) when the run recorded no machinery faults", () => {
    expect(renderRunDiagnosticsHtml([])).toBe("");
  });
});

describe("report path: the same adapter renders the materialized report (cj2)", () => {
  it("scenarioViewModelFromReport shows the same landed/gap facts as the fold", () => {
    const report = buildRunReport(foldRunEvents(fixtureEvents()));
    const result = must(report.scenarios[0]);
    expect(result.report.pulledEvidence).toHaveLength(2);
    const model = scenarioViewModelFromReport(result);
    expect(model.header.outcome).toBe("failed");
    expect(model.header.endedAt).toBeDefined();
    const gapBundle = must(must(model.gherkinSteps[1]).verbCalls[0]).bundle;
    expect(gapBundle?.evidenceHtml).toContain("recorded but did not land");
    const landed = must(must(model.gherkinSteps[0]).verbCalls[0]).bundle;
    expect(landed?.evidenceHtml).toContain("✓");
    const foldModel = must(scenarioViewModelFromFold(foldRunEvents(fixtureEvents()), INSTANCE));
    expect(renderScenarioBodyHtml(model)).toBe(renderScenarioBodyHtml(foldModel));
  });
});

describe("pre-rendered log panels", () => {
  it("buildConsoleLogHtml parses the formatted line shape and colors levels", () => {
    const html = buildConsoleLogHtml(
      [
        "[2026-08-26T12:00:00.000Z] log https://app.example.com/cart:12: loaded",
        "[2026-08-26T12:00:01.000Z] error https://app.example.com/cart:99: boom <tag>",
        "[attest: 5 earlier console line(s) dropped by the ring buffer]",
      ].join("\n"),
    );
    expect(html).toContain('<div class="console-line">');
    expect(html).toContain('<div class="console-line error">');
    expect(html).toContain("boom &lt;tag&gt;");
    expect(html).toContain("dropped by the ring buffer");
  });

  it("buildNetworkLogHtml surfaces the unavailable marker and skips blank lines", () => {
    const html = buildNetworkLogHtml(
      `${JSON.stringify({ kind: "unavailable", note: "no CDP session" })}\n\nnot-json\n`,
    );
    expect(html).toContain("capture unavailable: no CDP session");
    expect(html).toContain("<pre>not-json</pre>");
  });

  it("netlogCellsFollowTheGridTracksMethodStatusUrlDuration", () => {
    // The `.netlog .req` grid binds tracks by DOM position (`50px 80px 1fr 70px`,
    // scenario-view.ts), so cells must be emitted in the order m, s, u, t.
    const html = buildNetworkLogHtml(
      `${JSON.stringify({ method: "GET", url: "https://app.example.com/cart", status: 200, durationMs: 12 })}\n`,
    );
    expect(html).toContain(
      '<div class="req"><span class="m">GET</span><span class="s s2">200</span><span class="u">https://app.example.com/cart</span><span class="t">12ms</span></div>',
    );
  });

  it("netlogMarkerRowsPutTheirMessageInTheFlexibleUrlTrackNotTheStatusTrack", () => {
    // The note must sit third, in the 1fr track, not in the 80px status track.
    const html = buildNetworkLogHtml(
      `${JSON.stringify({ kind: "coverage", note: "synthetic capture" })}\n`,
    );
    expect(html).toContain(
      '<div class="req coverage"><span class="m">ℹ</span><span class="s"></span><span class="u">coverage: synthetic capture</span><span class="t"></span></div>',
    );
  });

  it("buildNetworkLogHtml renders a consumer's own elision as a row, not as a request", () => {
    // Without its own row the record would render as a blank request line.
    const html = buildNetworkLogHtml(
      `${JSON.stringify({ kind: NETWORK_ELIDED_KIND, note: "only the last 64.0 KB is here" })}\n`,
    );
    expect(html).toContain('<div class="req elided">');
    expect(html).toContain("elided: only the last 64.0 KB is here");
    expect(html).not.toContain('<span class="m">—</span>');
  });
});

// `writeLogFile`'s on-disk shape (src/runtime/subproc.ts).
function subprocLog(
  over: { exitCode?: number; timedOut?: boolean; stdout?: string; stderr?: string } = {},
): string {
  return [
    "# subproc invocation",
    "tag: build",
    "command: npm run build",
    "cwd: /workspace/app",
    "env_keys: PATH",
    `exit_code: ${over.exitCode ?? 0}`,
    `timed_out: ${over.timedOut ?? false}`,
    "duration_ms: 2400",
    "",
    "--- stdout ---",
    over.stdout ?? "built 12 modules",
    "--- stderr ---",
    over.stderr ?? "",
  ].join("\n");
}

describe("the subprocess transcript panel (stderr coloring + exit line)", () => {
  it("routesATranscriptToItsPanelByTheChannelDirectoryEvenWithNoDeclaredKind", () => {
    // A transcript reaches a report with no kind, so it is routed by path.
    expect(evidencePanelFor("", "subproc/001-build.log")).toBe("subproc");
    expect(evidencePanelFor("subproc-log", "subproc/001-build.log")).toBe("subproc");
    // A browser console capture is also a `.log`; only the subproc directory
    // routes to the transcript panel.
    expect(evidencePanelFor("console", "web/002-act.log")).toBe("console");
    expect(evidencePanelFor("", "web/002-act.log")).toBeUndefined();
  });

  it("rendersStdoutThenTheDividerThenStderrColoredWithTheExitLine", () => {
    const html = buildSubprocLogHtml(
      subprocLog({ exitCode: 3, stdout: "step one <ok>", stderr: "error: gone" }),
    );
    expect(html).toContain('<details class="subproc-entry fail" open>');
    expect(html).toContain('<span class="badge fail">EXIT 3</span>');
    expect(html).toContain('<span class="cmd">npm run build</span>');
    expect(html).toContain("step one &lt;ok&gt;");
    expect(html).toContain('<span class="stream-divider">─── stderr ───</span>');
    expect(html).toContain('<span class="stderr">error: gone</span>');
    expect(html).toContain('<span class="exit-line fail">[exit 3 · 2.40 s]</span>');
  });

  it("aCleanRunKeepsItsExitLineAndSkipsTheDividerWhenStderrIsEmpty", () => {
    const html = buildSubprocLogHtml(subprocLog());
    expect(html).toContain('<span class="badge pass">EXIT 0</span>');
    expect(html).toContain('<details class="subproc-entry">');
    expect(html).not.toContain("stream-divider");
    expect(html).not.toContain('<span class="stderr">');
    expect(html).toContain('<span class="exit-line">[exit 0 · 2.40 s]</span>');
  });

  it("aTimedOutInvocationSaysTimeoutRatherThanBorrowingAnExitCode", () => {
    const html = buildSubprocLogHtml(subprocLog({ exitCode: 124, timedOut: true }));
    expect(html).toContain('<span class="badge fail">TIMEOUT</span>');
    expect(html).toContain("timed out");
  });

  it("aTailedFragmentRendersItsOwnTextRatherThanSwallowingItAsHeaderLines", () => {
    // The static report embeds only the tail of an over-cap capture, which cuts
    // the header and the `--- stdout ---` marker. Parsing the tail as a header
    // would drop its stdout lines.
    const tail = ["module 998 built", "module 999 built", "--- stderr ---", "warn: slow"].join(
      "\n",
    );
    const html = buildSubprocLogHtml(tail);
    expect(html).toContain("module 998 built");
    expect(html).toContain("warn: slow");
    expect(html).not.toContain("subproc-entry");
  });
});

describe("the DOM snapshot panel", () => {
  it("showsTheCapturedMarkupAsEscapedSourceAndNeverInjectsIt", () => {
    const html = buildDomSnapshotHtml(
      '<!doctype html>\n<body><script>fetch("https://evil.example")</script></body>\n',
    );
    expect(html).toContain('<pre class="dom-source">');
    expect(html).toContain("Captured markup, shown as source (3 lines)");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(evidencePanelFor("dom", "web/002-act.html")).toBe("dom");
  });
});

describe("the REST request/response ladder panel", () => {
  const ladder = (entries: unknown[]): Diagnostic[] => [
    {
      severity: "info",
      code: "attest.rest.request-ladder",
      message: "GET https://api.example/orders → 200 (2 hops)",
      detail: { entries } as never,
    },
  ];

  it("drawsEachHopInOrderWithItsMethodUrlStatusAndDuration", () => {
    const html = buildRestLadderHtml(
      ladder([
        { method: "GET", url: "https://api.example/orders", status: 302, durationMs: 4 },
        { method: "GET", url: "https://api.example/orders/", status: 200, durationMs: 11 },
      ]),
    );
    expect(html).toContain('<span class="subtle">[hop 1]</span> https://api.example/orders');
    expect(html).toContain('<span class="subtle">[hop 2]</span> https://api.example/orders/');
    expect(html).toContain('<span class="s s2">200</span>');
    expect(html).toContain('<span class="t">11ms</span>');
  });

  it("ladderCellsFollowTheGridTracksMethodStatusUrlDuration", () => {
    const html = buildRestLadderHtml(
      ladder([{ method: "GET", url: "https://api.example/orders", status: 302, durationMs: 4 }]),
    );
    expect(html).toContain(
      '<div class="req"><span class="m">GET</span><span class="s s2">302</span><span class="u"><span class="subtle">[hop 1]</span> https://api.example/orders</span><span class="t">4ms</span></div>',
    );
  });

  it("aHopThatNeverGotAResponseSaysSoInsteadOfShowingStatusZero", () => {
    const html = buildRestLadderHtml(
      ladder([{ method: "GET", url: "https://api.example/gone", status: 0, durationMs: 2 }]),
    );
    expect(html).toContain("✗ no response");
    expect(html).not.toContain(">0</span>");
  });

  it("aDiagnosticWithNoReadableHopsDrawsNothingRatherThanAnEmptyLadder", () => {
    // An empty ladder frame would read as "this call made no requests".
    expect(buildRestLadderHtml(ladder([]))).toBeUndefined();
    expect(buildRestLadderHtml([])).toBeUndefined();
  });
});
