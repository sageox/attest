import { describe, expect, it } from "vitest";
import { must } from "../helpers/must.js";

import type { ScenarioOutcome } from "../../src/contracts/index.js";
import type {
  RunPageModel,
  RunPageScenario,
  ScenarioPageModel,
} from "../../src/dashboard/run-page.js";
import {
  INDEX_FAILURE_SUMMARY_MAX_CHARS,
  renderRunPageHtml,
  renderScenarioPageHtml,
  renderScenarioRowBody,
  scenarioPageModel,
} from "../../src/dashboard/run-page.js";
import type { ScenarioViewModel } from "../../src/dashboard/scenario-view.js";
import type { RunFinalizeStatus } from "../../src/runtime/index.js";

function scenarioVm(opts: {
  name: string;
  outcome: ScenarioOutcome;
  status?: "active" | "ended" | "failed";
  failureReason?: string;
  verbCalls?: number;
  llmTotals?: {
    costUsd: number;
    verbCallCount: number;
    meteredCallCount?: number;
    llmCallCount: number;
  };
}): ScenarioViewModel {
  return {
    header: {
      sessionId: `sid_${opts.name}`,
      scenarioName: opts.name,
      status: opts.status ?? "ended",
      outcome: opts.outcome,
      createdAt: "2026-08-26T09:00:00.000Z",
      durationMs: 1_000,
      llmTotals: opts.llmTotals ?? { costUsd: 0, verbCallCount: 0, llmCallCount: 0 },
      ...(opts.failureReason !== undefined ? { failureReason: opts.failureReason } : {}),
    },
    gherkinSteps: [],
    orphanVerbCalls: [],
    orphanBundles: [],
    hasGherkin: false,
    allVerbCalls: Array.from({ length: opts.verbCalls ?? 0 }, (_, i) => ({
      seq: String(i + 1).padStart(3, "0"),
      ts: "2026-08-26T09:00:00.000Z",
      method: "cli",
      path: `tools/step-${i + 1}`,
      status: "passed" as const,
      durationMs: 4,
    })),
  };
}

function scenario(opts: {
  name: string;
  outcome: ScenarioOutcome;
  status?: "active" | "ended" | "failed";
  failureReason?: string;
  feature?: string;
  rule?: string | null;
  verbCalls?: number;
  llmTotals?: {
    costUsd: number;
    verbCallCount: number;
    meteredCallCount?: number;
    llmCallCount: number;
  };
  sessionStatus?: RunPageScenario["sessionStatus"];
  featureTitle?: string;
  pageHref?: string;
  diagnostics?: RunPageScenario["diagnostics"];
}): RunPageScenario {
  const slot: RunPageScenario = {
    scenarioInstanceId: opts.name,
    feature: opts.feature ?? "checkout/cart.feature",
    rule: opts.rule ?? null,
    model: scenarioVm(opts),
    diagnostics: opts.diagnostics ?? [],
  };
  if (opts.sessionStatus !== undefined) slot.sessionStatus = opts.sessionStatus;
  if (opts.featureTitle !== undefined) slot.featureTitle = opts.featureTitle;
  if (opts.pageHref !== undefined) slot.pageHref = opts.pageHref;
  return slot;
}

function model(overrides: Partial<RunPageModel> = {}): RunPageModel {
  return {
    runId: "run_chrome",
    createdAt: "2026-08-26T09:00:00.000Z",
    features: [],
    diagnostics: [],
    llmTotals: {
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
    scenarios: [scenario({ name: "Add a widget", outcome: "passed" })],
    version: "0.0.0-test",
    ...overrides,
  };
}

function scenarioPage(
  slot: RunPageScenario,
  runOverrides: Partial<RunPageModel> = {},
  runPageHref?: string,
): ScenarioPageModel {
  return scenarioPageModel(model({ scenarios: [slot], ...runOverrides }), slot, runPageHref);
}

// Scoped to the run-level <header>: scenario rows render badges of their own,
// so an unscoped assertion would pass on a scenario's chrome.
function headerOf(html: string): string {
  const match = /<header>[\s\S]*?<\/header>/.exec(html);
  expect(match, "the page rendered no run header at all").not.toBeNull();
  return (match as RegExpExecArray)[0];
}

function headlineOf(html: string): string {
  const match = /<h1>[\s\S]*?<\/h1>/.exec(html);
  expect(match, "the page rendered no run headline at all").not.toBeNull();
  return (match as RegExpExecArray)[0];
}

describe("the run headline states the verdict the run actually made", () => {
  const cases: ReadonlyArray<readonly [RunFinalizeStatus | undefined, string]> = [
    ["passed", ">PASSED</span>"],
    ["failed", ">FAILED</span>"],
    ["mixed", ">MIXED</span>"],
    ["aborted", ">ABORTED</span>"],
    [undefined, ">UNFINISHED</span>"],
  ];
  for (const [status, badge] of cases) {
    it(`theBadgeFor_${status ?? "noFinalizeStatus"}_IsItsOwnWord`, () => {
      const headline = headlineOf(
        renderRunPageHtml(model(status === undefined ? {} : { finalizeStatus: status })),
      );
      expect(headline).toContain(badge);
      for (const [, other] of cases) {
        if (other !== badge) expect(headline).not.toContain(other);
      }
    });
  }
});

describe("the header states the posture a green run rests on", () => {
  it("aSimulatedBrowserRunSaysNoRealBrowserDecidedItsWebOutcomes", () => {
    const header = headerOf(
      renderRunPageHtml(model({ finalizeStatus: "passed", browser: { mode: "simulated" } })),
    );
    expect(header).toContain("<dt>Browser</dt>");
    expect(header).toContain("no real browser: outcomes were decided deterministically");
  });

  it("aRealBrowserRunNamesTheModeAndAddsNoWarningItHasNotEarned", () => {
    const header = headerOf(renderRunPageHtml(model({ browser: { mode: "real" } })));
    expect(header).toContain("<dt>Browser</dt><dd>real</dd>");
    expect(header).not.toContain("no real browser");
  });

  const postures: ReadonlyArray<readonly [string, RunPageModel["network"] & object, string]> = [
    [
      "unrestrictedEgressSaysItWasExplicitlyGrantedAndBackendEnforced",
      { allowHosts: [], enforced: true, unrestricted: true },
      "unrestricted egress (explicitly granted, backend-enforced)",
    ],
    [
      "anEmptyAllowlistTheBackendEnforcedIsAClosedBoundary",
      { allowHosts: [], enforced: true, unrestricted: false },
      "no hosts allowed (backend-enforced)",
    ],
    [
      "anEmptyAllowlistNobodyEnforcedIsNotABoundaryAndSaysSo",
      { allowHosts: [], enforced: false, unrestricted: false },
      "no restriction declared, and the backend enforced none",
    ],
    [
      "namedHostsAreListedWithTheEnforcementThatBacksThem",
      { allowHosts: ["shop.example.test"], enforced: true, unrestricted: false },
      "<code>shop.example.test</code> (backend-enforced)",
    ],
  ];
  for (const [name, network, sentence] of postures) {
    it(name, () => {
      const header = headerOf(renderRunPageHtml(model({ network })));
      expect(header).toContain("<dt>Network</dt>");
      expect(header).toContain(sentence);
    });
  }

  it("theEngineRowNamesTheProducerAndItsCorpusAndIsAbsentOnAPartialPageWithoutIt", () => {
    const corpusHash = `sha256:${"a".repeat(64)}`;
    const stamped = headerOf(
      renderRunPageHtml(
        model({
          engine: {
            name: "@sageox/attest",
            version: "0.1.0",
            corpusHash,
            corpusRoot: "acceptance",
          },
        }),
      ),
    );
    expect(stamped).toContain("<dt>Engine</dt>");
    expect(stamped).toContain("<code>@sageox/attest 0.1.0</code>");
    expect(stamped).toContain(`<code>${corpusHash}</code> under <code>acceptance/</code>`);
    const bare = headerOf(
      renderRunPageHtml(
        model({
          engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
        }),
      ),
    );
    expect(bare).toContain("<code>@sageox/attest 0.1.0</code>");
    expect(bare).toContain("no committed corpus");
    const partial = headerOf(
      renderRunPageHtml(
        model({ partial: { lastSeq: 3, stepsFinished: 1, journalComplete: false } }),
      ),
    );
    expect(partial).not.toContain("<dt>Engine</dt>");
  });

  it("featuresAreListedAndAModelWithNoPostureAtAllRendersNoEmptyBlock", () => {
    expect(headerOf(renderRunPageHtml(model({ features: ["checkout/cart.feature"] })))).toContain(
      "<dt>Features</dt><dd><code>checkout/cart.feature</code></dd>",
    );
    expect(headerOf(renderRunPageHtml(model()))).not.toContain('<dl class="kv">');
  });
});

describe("the failure count agrees with the badge beside it", () => {
  it("aGangThatNeverBootedCountsAsFailedEvenWithNoBusinessOutcome", () => {
    // Nothing ran, so the scenario finishes `unknown` with a failed session status.
    // Counting only `outcome === "failed"` would print "Failed 0" beside a red badge.
    const html = renderRunPageHtml(
      model({
        finalizeStatus: "failed",
        scenarios: [scenario({ name: "Add a widget", outcome: "unknown", status: "failed" })],
      }),
    );
    expect(html).toContain('<span class="v">1</span><span class="l">Failed</span>');
    expect(html).toContain('<span class="v">0 / 1</span><span class="l">Scenarios</span>');
    expect(html).toContain('<li class="scenario-index-row fail">');
  });

  it("aPassedScenarioIsNotCountedFailedAndItsRowIsNotMarkedFailed", () => {
    const html = renderRunPageHtml(model({ finalizeStatus: "passed" }));
    expect(html).toContain('<span class="v">1 / 1</span><span class="l">Scenarios</span>');
    expect(html).toContain('<span class="v">0</span><span class="l">Failed</span>');
    expect(html).toContain('<li class="scenario-index-row">');
  });

  it("aScenarioStillRunningWhenTheRunDiedIsCountedNeitherPassedNorFailed", () => {
    // A scenario that was mid-walk when the run died has no verdict: it is neither
    // failed nor passed, so passed cannot be computed as `total - failed`.
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({ name: "Add a widget", outcome: "passed" }),
          scenario({ name: "Remove a widget", outcome: "unknown", status: "active" }),
        ],
        partial: { lastSeq: 17, stepsFinished: 3, journalComplete: false },
      }),
    );
    expect(html).toContain('<span class="v">1 / 2</span><span class="l">Scenarios</span>');
    expect(html).toContain('<span class="v">0</span><span class="l">Failed</span>');
  });
});

describe("the header rail and the scenario rows state one truth about one run", () => {
  it("theVerbCallRailCountsTheOperationsTheRunDispatchedNotTheLlmCapableSubset", () => {
    // `llmTotals.verbCallCount` counts LLM-capable calls only, so `cli` and `rest`
    // verbs are absent from it.
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({ name: "Add a widget", outcome: "passed", verbCalls: 2 }),
          scenario({ name: "Sign in", outcome: "passed", verbCalls: 1 }),
        ],
      }),
    );
    expect(html).toContain('<span class="v">3</span><span class="l">Verb calls</span>');
  });

  it("theLlmRailSaysNoActivityForARunThatMeteredNothingNotAPerfectCacheHitRate", () => {
    // A dry-run or fake-provider run dispatches act/extract calls and meters none
    // of them, so there is no cache rate to state.
    const html = renderRunPageHtml(
      model({
        llmTotals: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 2,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
        scenarios: [
          scenario({
            name: "Add a widget",
            outcome: "passed",
            llmTotals: { costUsd: 0, verbCallCount: 2, meteredCallCount: 0, llmCallCount: 0 },
          }),
        ],
      }),
    );
    expect(html).toContain('<span class="v">no LLM activity</span><span class="l">LLM</span>');
    expect(html).not.toContain("cache hits");
  });

  it("theLlmRailStillReportsARealPlanCacheHitTheZeroTokenRecordWitnesses", () => {
    // A metered call that spent nothing is a cache hit.
    const html = renderRunPageHtml(
      model({
        llmTotals: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 2,
          meteredCallCount: 2,
          llmCallCount: 0,
        },
      }),
    );
    expect(html).toContain(
      '<span class="v">0 LLM calls · 100% cache hits</span><span class="l">LLM</span>',
    );
  });

  it("aScenarioThatReachedAModelHeadlinesUnpricedNeverAFreeSoundingZero", () => {
    // `costUsd` is zero when the rate table does not price the model that was
    // reached.
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({
            name: "Add a widget",
            outcome: "passed",
            llmTotals: { costUsd: 0, verbCallCount: 2, llmCallCount: 1 },
          }),
        ],
      }),
    );
    expect(html).toContain('<span class="meta">unpriced</span>');
    expect(html).not.toContain('<span class="meta">$0.00</span>');
  });

  it("aScenarioThatReachedNoModelKeepsTheHonestZero", () => {
    const html = renderRunPageHtml(
      model({ scenarios: [scenario({ name: "Add a widget", outcome: "passed" })] }),
    );
    expect(html).toContain('<span class="meta">$0.00</span>');
    expect(html).not.toContain('<span class="meta">unpriced</span>');
  });
});

describe("the Feature → Rule → Scenario hierarchy mirrors the walk", () => {
  it("scenariosGroupUnderTheirFeatureAndRuleInFirstAppearanceOrder", () => {
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({
            name: "Add a widget",
            outcome: "passed",
            feature: "checkout/cart.feature",
            rule: "Carts hold what was added",
          }),
          scenario({
            name: "Remove a widget",
            outcome: "passed",
            feature: "checkout/cart.feature",
            rule: "Carts hold what was added",
          }),
          scenario({ name: "Sign in", outcome: "passed", feature: "auth/login.feature" }),
        ],
      }),
    );
    expect(html).toContain('<h2 class="feature-title">Feature: checkout/cart.feature</h2>');
    expect(html).toContain('<h3 class="rule-title">Rule: Carts hold what was added</h3>');
    expect(html).toContain('<h2 class="feature-title">Feature: auth/login.feature</h2>');
    expect(html.indexOf("checkout/cart.feature")).toBeLessThan(html.indexOf("auth/login.feature"));
    expect(html.split('<h3 class="rule-title">').length - 1).toBe(1);
  });

  it("aScenarioWithNoFeaturePathIsFiledUnderAdHocRatherThanAnEmptyHeading", () => {
    const html = renderRunPageHtml(
      model({ scenarios: [scenario({ name: "smoke", outcome: "passed", feature: "" })] }),
    );
    expect(html).toContain('<h2 class="feature-title">Ad-hoc scenarios</h2>');
    expect(html).not.toContain("Feature: </h2>");
  });

  it("aRunWithNoScenariosSaysSoInsteadOfRenderingAnEmptyPage", () => {
    const html = renderRunPageHtml(model({ scenarios: [] }));
    expect(html).toContain('<p class="empty">This run has no scenarios.</p>');
    expect(html).toContain('<span class="v">0 / 0</span><span class="l">Scenarios</span>');
  });
});

describe("a scenario's own page states the scenario, and the run it ran in", () => {
  it("theScenarioPageHeadlinesTheScenarioNameWithItsRowsBadgeVocabulary", () => {
    const html = renderScenarioPageHtml(
      scenarioPage(scenario({ name: "Add a widget", outcome: "failed", status: "ended" })),
    );
    const headline = headlineOf(html);
    expect(headline).toContain("Scenario: Add a widget");
    expect(headline).toContain('<span class="badge fail">FAILED</span>');
    expect(html).toContain("<title>Attest run run_chrome · Add a widget</title>");
    expect(html).toContain("Attest run run_chrome");
    expect(
      headerOf(
        renderScenarioPageHtml(
          scenarioPage(scenario({ name: "x", outcome: "passed" }), { finalizeStatus: "passed" }),
        ),
      ),
    ).toContain(">PASSED</span>");
  });

  it("theFeatureTitleLeadsAndThePathFollowsOnlyWhenTheSnapshotNamedOne", () => {
    const titled = headerOf(
      renderScenarioPageHtml(
        scenarioPage(
          scenario({
            name: "Add a widget",
            outcome: "passed",
            feature: "checkout/cart.feature",
            featureTitle: "Shopping cart",
          }),
        ),
      ),
    );
    expect(titled).toContain(
      "<dt>Feature</dt><dd>Shopping cart <code>checkout/cart.feature</code></dd>",
    );
    const untitled = headerOf(
      renderScenarioPageHtml(
        scenarioPage(
          scenario({ name: "Add a widget", outcome: "passed", feature: "checkout/cart.feature" }),
        ),
      ),
    );
    expect(untitled).toContain("<dt>Feature</dt><dd><code>checkout/cart.feature</code></dd>");
    expect(untitled).not.toContain("Shopping cart");
    expect(untitled).not.toContain("<dt>Rule</dt>");
    expect(
      headerOf(
        renderScenarioPageHtml(
          scenarioPage(
            scenario({
              name: "Add a widget",
              outcome: "passed",
              rule: "Carts hold what was added",
            }),
          ),
        ),
      ),
    ).toContain("<dt>Rule</dt><dd>Carts hold what was added</dd>");
  });

  it("outcomeAndSessionStatusAreTwoRowsNotOneBadge", () => {
    const never = renderScenarioPageHtml(
      scenarioPage(
        scenario({
          name: "Add a widget",
          outcome: "unknown",
          status: "failed",
          sessionStatus: "failed",
        }),
      ),
    );
    expect(headlineOf(never)).toContain('<span class="badge fail">FAILED</span>');
    const rows = headerOf(never);
    expect(rows).toContain(
      '<dt>Outcome</dt><dd>unknown <span class="subtle">(caller-asserted, ADR-003)</span></dd>',
    );
    expect(rows).toContain("<dt>Session</dt><dd>failed</dd>");

    const unfinished = headerOf(
      renderScenarioPageHtml(
        scenarioPage(scenario({ name: "Add a widget", outcome: "unknown", status: "active" })),
      ),
    );
    expect(unfinished).toContain("<dt>Session</dt><dd>no terminal event in the journal</dd>");
  });

  it("theScenarioPageStatesBrowserAndNetworkPostureInTheRunHeadersExactWords", () => {
    const posture: Partial<RunPageModel> = {
      finalizeStatus: "passed",
      browser: { mode: "simulated" },
      network: { allowHosts: ["shop.example.test"], enforced: true, unrestricted: false },
      engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
    };
    const slot = scenario({ name: "Add a widget", outcome: "passed" });
    const runHeader = headerOf(renderRunPageHtml(model({ scenarios: [slot], ...posture })));
    const pageHeader = headerOf(renderScenarioPageHtml(scenarioPage(slot, posture)));
    for (const sentence of [
      '<dt>Browser</dt><dd>simulated <span class="subtle">(no real browser: outcomes were decided deterministically)</span></dd>',
      "<dt>Network</dt><dd><code>shop.example.test</code> (backend-enforced)</dd>",
      '<dt>Engine</dt><dd><code>@sageox/attest 0.1.0</code> <span class="subtle">· no committed corpus</span></dd>',
    ]) {
      expect(runHeader).toContain(sentence);
      expect(pageHeader).toContain(sentence);
    }
  });

  it("aJournalOnlyRunsScenarioPageLeadsWithThePartialBanner", () => {
    const html = renderScenarioPageHtml(
      scenarioPage(scenario({ name: "Add a widget", outcome: "unknown", status: "active" }), {
        partial: {
          lastSeq: 17,
          stepsFinished: 3,
          journalComplete: false,
          lastStepText: "When tina adds a widget",
        },
      }),
    );
    expect(html).toContain("Partial report · folded from the event journal");
    expect(html).toContain("stopped after 3 completed steps");
    expect(html).toContain("<code>When tina adds a widget</code>");
    expect(html.indexOf("Partial report")).toBeLessThan(html.indexOf("<header>"));
    expect(html).toContain(">UNFINISHED</span>");
    expect(
      renderScenarioPageHtml(
        scenarioPage(scenario({ name: "Add a widget", outcome: "passed" }), {
          finalizeStatus: "passed",
        }),
      ),
    ).not.toContain("Partial report");
  });

  it("theScenarioPageEmbedsTheBodyAndTheRunPageOnlyIndexesIt", () => {
    const slot = scenario({
      name: "Add a widget",
      outcome: "passed",
      verbCalls: 2,
      llmTotals: { costUsd: 0, verbCallCount: 2, llmCallCount: 1 },
    });
    const body = renderScenarioRowBody(slot);
    // An empty body would be a substring of anything.
    expect(body).toContain("<h3>Step trace</h3>");
    expect(renderScenarioPageHtml(scenarioPage(slot))).toContain(body);
    const index = renderRunPageHtml(model({ scenarios: [slot] }));
    expect(index).not.toContain(body);
    expect(index).not.toContain("<h3>Step trace</h3>");
    expect(index).toContain("Scenario: Add a widget");
  });

  it("theIndexRowCarriesTheFirstFailureLineCappedNeverTheWholeReason", () => {
    // An uncapped reason (a stack, a quoted response body) would let the index
    // grow with evidence.
    const long = "x".repeat(INDEX_FAILURE_SUMMARY_MAX_CHARS + 50);
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({
            name: "Short",
            outcome: "failed",
            failureReason: "the cart badge shows 1: .badge == 1 but got 0",
          }),
          scenario({
            name: "Multi-line",
            outcome: "failed",
            failureReason: "boom: the queue is gone\n    at enqueue (queue.ts:12)",
          }),
          scenario({ name: "Long", outcome: "failed", failureReason: long }),
        ],
      }),
    );
    expect(html).toContain(
      '<div class="failure-summary">the cart badge shows 1: .badge == 1 but got 0</div>',
    );
    expect(html).toContain('<div class="failure-summary">boom: the queue is gone…</div>');
    expect(html).not.toContain("queue.ts:12");
    expect(html).toContain(
      `<div class="failure-summary">${"x".repeat(INDEX_FAILURE_SUMMARY_MAX_CHARS)}…</div>`,
    );
    expect(html).not.toContain("x".repeat(INDEX_FAILURE_SUMMARY_MAX_CHARS + 1));
    expect(renderRunPageHtml(model())).not.toContain('class="failure-summary"');
  });

  it("theIndexRowCountsTheScenariosDiagnosticsWithoutRenderingThem", () => {
    const html = renderRunPageHtml(
      model({
        scenarios: [
          scenario({
            name: "Add a widget",
            outcome: "passed",
            diagnostics: [
              {
                severity: "warning",
                code: "attest.runner.substrate-unreaped",
                message: "DIAG-ONE",
              },
              { severity: "info", code: "attest.example.note", message: "DIAG-TWO" },
            ],
          }),
        ],
      }),
    );
    expect(html).toContain('<span class="meta">2 diagnostics</span>');
    expect(html).not.toContain("DIAG-ONE");
  });

  it("theRunPageRowLinksToItsScenarioPageOnlyWhenTheBuildNamedOne", () => {
    const linked = renderRunPageHtml(
      model({
        scenarios: [
          scenario({
            name: "Add a widget",
            outcome: "passed",
            pageHref: "scenarios/add-a-widget.html",
          }),
        ],
      }),
    );
    expect(linked).toContain(
      '<a class="scenario-page" href="scenarios/add-a-widget.html">Scenario: Add a widget</a>',
    );
    const unlinked = renderRunPageHtml(model());
    expect(unlinked).not.toContain('class="scenario-page"');
    expect(unlinked).toContain('<span class="grow">Scenario: Add a widget</span>');
    const slot = scenario({ name: "Add a widget", outcome: "passed" });
    expect(renderScenarioPageHtml(scenarioPage(slot, {}, "../index.html"))).toContain(
      '<a href="../index.html">run page</a>',
    );
    expect(renderScenarioPageHtml(scenarioPage(slot))).not.toContain("run page</a>");
  });

  it("theScenarioPageIsSelfContainedAndCarriesTheVersionFooter", () => {
    const html = renderScenarioPageHtml(
      scenarioPage(scenario({ name: "Add a widget", outcome: "passed" })),
    );
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<style>");
    expect(html).not.toContain("<script");
    expect(html).toContain(
      '<footer class="subtle">Generated by @sageox/attest 0.0.0-test</footer>',
    );
  });
});

describe("the static report runs no script at all", () => {
  // The report renders strings captured from the system under test and has no
  // script of its own, so its policy allows none.
  it.each([
    ["the run page", () => renderRunPageHtml(model({ finalizeStatus: "passed" }))],
    [
      "a scenario page",
      () =>
        renderScenarioPageHtml(
          scenarioPage(scenario({ name: "x", outcome: "failed", status: "ended" })),
        ),
    ],
  ])("declaresAPolicyThatAllowsNoScriptOn: %s", (_name, render) => {
    const entries = must(
      // A browser honours a CSP meta only inside <head>.
      /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(
        // A commented-out meta is no policy.
        must(/<head>([\s\S]*?)<\/head>/.exec(render())?.[1]).replace(/<!--[\s\S]*?-->/g, ""),
      )?.[1],
    )
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .map(([name, ...sources]) => [name, sources] as const);
    // CSP honours the FIRST of duplicate directives, so a duplicate could hide
    // a weaker policy behind the one this test reads.
    const names = entries.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
    const policy = new Map(entries);
    // No script directive at all: scripts fall back to `default-src 'none'`.
    expect(policy.get("default-src")).toEqual(["'none'"]);
    for (const script of ["script-src", "script-src-elem", "script-src-attr"]) {
      expect(policy.has(script)).toBe(false);
    }
    expect(policy.get("img-src")).toEqual(["'self'"]);
  });
});
