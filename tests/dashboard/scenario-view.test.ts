import { describe, expect, it } from "vitest";

import {
  type ArtifactBundleViewModel,
  type GherkinStepViewModel,
  SCENARIO_INLINE_CSS,
  type ScenarioHeaderViewModel,
  type ScenarioViewModel,
  type SubActionRowViewModel,
  type VerbCallViewModel,
  ansiToHtml,
  escapeHtml,
  fmtLlmCacheHits,
  fmtLlmCost,
  fmtMs,
  fmtUsd,
  formatBytes,
  renderArtifactBundleBody,
  renderCheckpointDd,
  renderScenarioBodyHtml,
  scenarioHeadlineBadge,
} from "../../src/dashboard/scenario-view.js";

function header(over: Partial<ScenarioHeaderViewModel> = {}): ScenarioHeaderViewModel {
  return {
    sessionId: "sid_1",
    status: "ended",
    outcome: "passed",
    createdAt: "2026-08-26T12:00:00.000Z",
    llmTotals: { costUsd: 0, verbCallCount: 0, llmCallCount: 0 },
    ...over,
  };
}

function verb(over: Partial<VerbCallViewModel> = {}): VerbCallViewModel {
  return {
    seq: "001",
    ts: "2026-08-26T12:00:00.000Z",
    method: "web",
    path: "cart/addItem",
    status: "passed",
    durationMs: 42,
    ...over,
  };
}

function step(over: Partial<GherkinStepViewModel> = {}): GherkinStepViewModel {
  return {
    stepText: "the cart holds one widget",
    phase: "then",
    status: "pass",
    verbCalls: [],
    bundles: [],
    ...over,
  };
}

function model(over: Partial<ScenarioViewModel> = {}): ScenarioViewModel {
  const steps = over.gherkinSteps ?? [step()];
  return {
    header: header(),
    gherkinSteps: steps,
    orphanVerbCalls: [],
    orphanBundles: [],
    hasGherkin: true,
    allVerbCalls: steps.flatMap((s) => s.verbCalls),
    ...over,
  };
}

describe("formatting helpers", () => {
  it("fmtMs covers dash / ms / s / m+s", () => {
    expect(fmtMs(undefined)).toBe("—");
    expect(fmtMs(Number.NaN)).toBe("—");
    expect(fmtMs(999)).toBe("999 ms");
    expect(fmtMs(1500)).toBe("1.50 s");
    expect(fmtMs(61_000)).toBe("1m 1s");
  });

  it("fmtUsd covers zero / sub-cent / dollars", () => {
    expect(fmtUsd(0)).toBe("$0.00");
    expect(fmtUsd(0.0042)).toBe("$0.0042");
    expect(fmtUsd(1.2345)).toBe("$1.234");
  });

  it("formatBytes uses binary units", () => {
    expect(formatBytes(340)).toBe("340 B");
    expect(formatBytes(1234)).toBe("1.2 KB");
    expect(formatBytes(3.4 * 1024 * 1024)).toBe("3.4 MB");
  });

  it("escapeHtml escapes the five specials", () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;",
    );
  });

  it("fmtLlmCost: a stated-0 cost with model calls is 'unpriced', never '$0.00'", () => {
    expect(fmtLlmCost({ costUsd: 0, llmCallCount: 3 })).toBe("unpriced");
    expect(fmtLlmCost({ costUsd: 0, llmCallCount: 0 })).toBe("$0.00");
    expect(fmtLlmCost({ costUsd: 0.02, llmCallCount: 3 })).toBe("$0.020");
  });

  it("fmtLlmCacheHits derives the rate over the METERED calls and never NaNs", () => {
    expect(fmtLlmCacheHits({ verbCallCount: 0, meteredCallCount: 0, llmCallCount: 0 })).toBe(
      "no LLM activity",
    );
    expect(fmtLlmCacheHits({ verbCallCount: 10, meteredCallCount: 10, llmCallCount: 4 })).toBe(
      "4 LLM calls · 60% cache hits",
    );
    expect(fmtLlmCacheHits({ verbCallCount: 2, meteredCallCount: 2, llmCallCount: 2 })).toBe(
      "2 LLM calls · 0% cache hits",
    );
  });

  it("fmtLlmCacheHits calls a dry run's unmetered verbs what they are, not cache hits", () => {
    // A dry run or fake provider dispatches act/extract calls and meters none of
    // them, so there is no rate to state.
    expect(fmtLlmCacheHits({ verbCallCount: 2, meteredCallCount: 0, llmCallCount: 0 })).toBe(
      "no LLM activity",
    );
    expect(fmtLlmCacheHits({ verbCallCount: 3, llmCallCount: 0 })).toBe("no LLM activity");
    expect(fmtLlmCacheHits({ verbCallCount: 2, meteredCallCount: 2, llmCallCount: 0 })).toBe(
      "0 LLM calls · 100% cache hits",
    );
    expect(fmtLlmCacheHits({ verbCallCount: 4, meteredCallCount: 2, llmCallCount: 1 })).toBe(
      "1 LLM calls · 50% cache hits",
    );
  });
});

describe("headline status badge", () => {
  it("outcome takes precedence over lifecycle", () => {
    expect(scenarioHeadlineBadge(header({ outcome: "passed", status: "active" }))).toContain(
      "PASSED",
    );
    expect(scenarioHeadlineBadge(header({ outcome: "failed", status: "ended" }))).toContain(
      'badge fail">FAILED',
    );
    expect(scenarioHeadlineBadge(header({ outcome: "skipped" }))).toContain("SKIPPED");
  });

  it("falls through to lifecycle, including pending, and never renders 'undefined'", () => {
    expect(scenarioHeadlineBadge(header({ outcome: "unknown", status: "active" }))).toContain(
      "RUNNING",
    );
    expect(scenarioHeadlineBadge(header({ outcome: "unknown", status: "pending" }))).toContain(
      "PENDING",
    );
    const weird = scenarioHeadlineBadge(
      header({ outcome: "unknown", status: "draining" as never }),
    );
    expect(weird).toContain("DRAINING");
    expect(weird).not.toContain("undefined");
  });
});

describe("scenario body: header panels", () => {
  it("failure callout leads the body", () => {
    const html = renderScenarioBodyHtml(
      model({ header: header({ failureReason: "gang bootstrap died" }) }),
    );
    expect(html).toContain(
      '<div class="alert"><span class="l">Failure</span>gang bootstrap died</div>',
    );
  });

  it("metadata KV renders identity, timing, and the unpriced-aware LLM row", () => {
    const html = renderScenarioBodyHtml(
      model({
        header: header({
          scenarioName: "Add a widget",
          feature: "checkout/cart",
          endedAt: "2026-08-26T12:00:05.000Z",
          durationMs: 5000,
          llmTotals: { costUsd: 0, verbCallCount: 4, meteredCallCount: 4, llmCallCount: 1 },
        }),
      }),
    );
    expect(html).toContain("<dt>Scenario</dt><dd>Add a widget</dd>");
    expect(html).toContain("<dt>Feature</dt><dd>checkout/cart</dd>");
    expect(html).toContain("<dt>Session id</dt><dd><code>sid_1</code></dd>");
    expect(html).toContain("<dt>Ended</dt>");
    expect(html).toContain("5.00 s");
    expect(html).toContain("unpriced");
    expect(html).toContain("1 LLM calls · 75% cache hits");
  });

  it("the LLM row of a dry run states its verbs and no LLM activity, never a hit rate", () => {
    const html = renderScenarioBodyHtml(
      model({
        header: header({
          llmTotals: { costUsd: 0, verbCallCount: 2, meteredCallCount: 0, llmCallCount: 0 },
        }),
      }),
    );
    expect(html).toContain("<dt>LLM cost</dt><dd>$0.00 · 2 verbs · no LLM activity</dd>");
    expect(html).not.toContain("cache hits");
  });

  it("suppressIdentity and suppressCheckpoint drop their rows (report surface)", () => {
    const m = model({
      header: header({
        scenarioName: "Add a widget",
        feature: "checkout/cart",
        checkpointManifest: { claude_code_version: "2.0.1" },
      }),
    });
    const html = renderScenarioBodyHtml(m, { suppressIdentity: true, suppressCheckpoint: true });
    expect(html).not.toContain("<dt>Scenario</dt>");
    expect(html).not.toContain("<dt>Checkpoint</dt>");
    const full = renderScenarioBodyHtml(m);
    expect(full).toContain("<dt>Scenario</dt>");
    expect(full).toContain("<dt>Checkpoint</dt>");
  });

  it("checkpoint dd formats known manifest keys and returns null otherwise", () => {
    expect(
      renderCheckpointDd({
        claude_code_version: "2.0.1",
        agent_tui_version: "1.0.1",
        built_at: "2026-08-01",
      }),
    ).toBe(
      'claude <code>2.0.1</code> · agent-tui <code>1.0.1</code> <span class="subtle">(baked 2026-08-01)</span>',
    );
    expect(renderCheckpointDd({ irrelevant: true })).toBeNull();
    expect(renderCheckpointDd(undefined)).toBeNull();
  });

  it("base release row (Attest-native provenance) renders when present", () => {
    const html = renderScenarioBodyHtml(
      model({ header: header({ baseReleases: "attest-base-2026.08" }) }),
    );
    expect(html).toContain("<dt>Base release</dt><dd><code>attest-base-2026.08</code></dd>");
  });

  it("multi-persona header renders only for >1 persona, with per-step tags", () => {
    const multi = renderScenarioBodyHtml(
      model({
        header: header({
          personaMap: [
            ["tina", "sid_1"],
            ["marcus", "sid_2"],
          ],
        }),
        gherkinSteps: [step({ persona: "marcus" })],
      }),
    );
    expect(multi).toContain("Personas in this scenario:");
    expect(multi).toContain('<span class="step-persona">[marcus]</span>');
    const single = renderScenarioBodyHtml(
      model({
        header: header({ personaMap: [["tina", "sid_1"]] }),
        gherkinSteps: [step({ persona: "tina" })],
      }),
    );
    expect(single).not.toContain("Personas in this scenario:");
    expect(single).not.toContain("step-persona");
  });
});

describe("gherkin rows", () => {
  it("statuses map to badges; fail and running rows default open", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({ status: "pass" }),
          step({ stepText: "boom", status: "fail", reason: "expected 1, got 0" }),
          step({ stepText: "later", status: "blocked" }),
          step({ stepText: "skipped one", status: "skipped" }),
          step({ stepText: "live", status: "running" }),
          step({ stepText: "queued", status: "pending" }),
        ],
      }),
    );
    expect(html).toContain('class="gherkin-row fail-row" open');
    expect(html).toContain('class="gherkin-row running-row" open');
    expect(html).toContain('class="gherkin-row blocked-row"');
    for (const badge of ["PASS", "FAIL", "BLOCKED", "SKIPPED", "RUNNING", "PENDING"]) {
      expect(html).toContain(`>${badge}</span>`);
    }
    expect(html).toContain('<div class="alert"><span class="l">FAIL</span>expected 1, got 0</div>');
  });

  it("hint counts verbs and captures; no-verb steps explain themselves", () => {
    const bundle: ArtifactBundleViewModel = { seq: "002", kind: "capture-state", fileCount: 3 };
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({ verbCalls: [verb(), verb({ seq: "002" })], bundles: [bundle] }),
          step({ stepText: "quiet", phase: "given" }),
        ],
      }),
    );
    expect(html).toContain("2 verb calls · 1 capture");
    expect(html).toContain("No verb calls during this step. Given steps");
  });

  it("anInFlightStepsEmptyStateSaysNotYetInsteadOfTheSettledVerdict", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({ stepText: "live", status: "running" }),
          step({ stepText: "queued", status: "pending" }),
        ],
      }),
    );
    expect(html).toContain("Step in progress — no verb calls dispatched yet");
    expect(html).toContain("Step not started yet — verb calls appear here when it runs");
    expect(html).not.toContain("No verb calls during this step.");

    const settled = renderScenarioBodyHtml(
      model({ gherkinSteps: [step({ stepText: "quiet", phase: "given" })] }),
    );
    expect(settled).toContain("No verb calls during this step. Given steps");
    expect(settled).not.toContain("Step in progress");
  });

  it("v12 source tag renders the L2 file with Attest's variant vocabulary", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({ source: { l2File: "business-actions/cart.md", variant: "verification" } }),
        ],
      }),
    );
    expect(html).toContain("via business-actions/cart.md");
    expect(html).toContain("<em>[verification]</em>");
  });

  it("failed steps carry the collapsed raw envelope, capped at 8 KiB", () => {
    const failHtml = renderScenarioBodyHtml(
      model({
        gherkinSteps: [step({ status: "fail", envelope: { data: { big: "x".repeat(9000) } } })],
      }),
    );
    expect(failHtml).toContain('<details class="step-envelope"><summary>envelope</summary>');
    expect(failHtml).toContain("… (truncated)");
    const passHtml = renderScenarioBodyHtml(
      model({ gherkinSteps: [step({ status: "pass", envelope: { data: 1 } })] }),
    );
    expect(passHtml).not.toContain("step-envelope");
  });

  it("step-level fallback checks bucket renders when present (never silently lost)", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({
            checks: [{ expr: ".ok == true", outcome: "fail", actual: false }],
          }),
        ],
      }),
    );
    expect(html).toContain("<h4>Checks</h4>");
    expect(html).toContain('<span class="check-mark">✗</span>');
  });

  it("orphan verb calls stay in the default-open orphan row while ambient bundles move to Session captures", () => {
    const html = renderScenarioBodyHtml(
      model({
        orphanVerbCalls: [verb({ seq: "007" })],
        orphanBundles: [{ seq: "—", kind: "session capture", label: "sam", fileCount: 1 }],
      }),
    );
    expect(html).toContain('<details class="orphan" open>');
    expect(html).toContain("1 verb call(s) outside any Gherkin step's time range");
    expect(html).not.toContain("recorded by no operation");
    expect(html).toContain("<h3>Session captures</h3>");
    expect(html).toContain('<div class="step-list session-captures">');
    expect(html.indexOf("<h3>Gherkin steps</h3>")).toBeLessThan(
      html.indexOf("<h3>Session captures</h3>"),
    );
  });

  it("ambient session captures render in their own collapsed section with no orphan warning row", () => {
    const html = renderScenarioBodyHtml(
      model({ orphanBundles: [{ seq: "—", kind: "session capture", label: "sam", fileCount: 2 }] }),
    );
    expect(html).toContain("<h3>Session captures</h3>");
    expect(html).toContain('<details class="standalone-bundle">');
    expect(html).not.toContain('<details class="orphan"');
    expect(html).not.toContain('<span class="seq">!</span>');
    expect(html).not.toContain("outside any Gherkin step");
  });

  it("omits the Session captures section when no ambient captures landed", () => {
    const html = renderScenarioBodyHtml(model({ orphanBundles: [] }));
    expect(html).not.toContain("<h3>Session captures</h3>");
  });
});

describe("assertion checks list", () => {
  it("renders semantics-first with the jq as secondary, actuals truncated at 120", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({
            verbCalls: [
              verb({
                checks: [
                  { expr: ".count == 1", check: "cart holds one item", outcome: "pass" },
                  { expr: ".title", outcome: "fail", actual: "y".repeat(200) },
                ],
              }),
            ],
          }),
        ],
      }),
    );
    expect(html).toContain('<span class="check-desc">cart holds one item</span>');
    expect(html).toContain('<span class="check-expr"><code>.count == 1</code></span>');
    expect(html).toContain("<code>.title</code>");
    expect(html).toContain("…</span>");
    expect(html).toContain('<span class="check-mark">✓</span>');
    expect(html).toContain('<span class="check-mark">✗</span>');
  });
});

describe("verb-call rows", () => {
  it("operation outcome labels drive fail styling (numeric HTTP still works)", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({
            verbCalls: [
              verb({ status: "failed", seq: "001" }),
              verb({ status: "passed", seq: "002" }),
              verb({ status: 500, seq: "003" }),
              verb({ status: 200, seq: "004" }),
            ],
          }),
        ],
      }),
    );
    const failRows = html.match(/class="fail-row no-artifact-row" open/g) ?? [];
    expect(failRows.length).toBe(2);
  });

  it("empty artifact body names the endpoint and states Attest's evidence posture", () => {
    const html = renderScenarioBodyHtml(model({ gherkinSteps: [step({ verbCalls: [verb()] })] }));
    expect(html).toContain("<dt>Endpoint</dt><dd><code>cart/addItem</code></dd>");
    expect(html).toContain("No evidence captured for this operation.");
    expect(html).not.toContain("BDD_DIAGNOSTICS");
  });

  it("bundle rows lead with displayName over the raw path and count files", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({
            verbCalls: [
              verb({
                bundle: {
                  seq: "001",
                  kind: "",
                  module: "cart",
                  verb: "addItem",
                  displayName: "Add a widget to the cart",
                  fileCount: 2,
                },
              }),
            ],
          }),
        ],
      }),
    );
    expect(html).toContain('<span class="action-title">Add a widget to the cart</span>');
    expect(html).toContain("📎 2");
  });

  it("standalone bundle rows keep the asserted class order", () => {
    const html = renderScenarioBodyHtml(
      model({
        gherkinSteps: [
          step({
            status: "fail",
            bundles: [{ seq: "005", kind: "capture-state", label: "smoke-fail", fileCount: 4 }],
          }),
        ],
      }),
    );
    expect(html).toContain('class="fail-row standalone-bundle" open');
    expect(html).toContain('capture-state · <span class="subtle">smoke-fail</span>');
  });
});

describe("artifact bundle body", () => {
  const fullBundle: ArtifactBundleViewModel = {
    seq: "001",
    kind: "verb",
    module: "cart",
    verb: "addItem",
    url: "http://127.0.0.1:9999/v1/x",
    fileCount: 6,
    failure: {
      check: "the cart badge shows 1",
      expr: ".badge == 1",
      actual: 0,
      verb: "cart/addItem",
      stepText: "the cart holds one widget",
      phase: "then",
      l2File: "business-actions/cart.md",
    },
    screenshotSrc: "../../scenarios/i/tina/web/001-shot.png",
    tuiScreen: "[31mFAIL[0m done",
    subprocHtml: '<pre class="terminal">$ run</pre>',
    consoleHtml: '<div class="console-line error"><span class="level">error</span>boom</div>',
    networkHtml: '<div class="netlog"><div class="req"><span class="m">GET</span></div></div>',
    errorsHtml: "<pre>stack</pre>",
    evidenceHtml: '<ul class="checks evidence-refs"><li class="check pass">x</li></ul>',
  };

  it("orders: why-captured, captures, evidence, checks, diagnostics, driver call", () => {
    const html = renderArtifactBundleBody(
      fullBundle,
      true,
      { method: "web", status: "failed", path: "cart/addItem" },
      '<h4>Checks</h4><ul class="checks"></ul>',
    );
    const order = [
      "Captured because</span>the cart badge shows 1",
      '<img class="screenshot"',
      "<h4>Evidence</h4>",
      "<h4>TUI screen</h4>",
      "<h4>Commands</h4>",
      "<h4>Checks</h4>",
      'data-log-kind="console"',
      'data-log-kind="network"',
      "<h4>Errors</h4>",
      "Driver API call",
    ];
    let at = -1;
    for (const marker of order) {
      const next = html.indexOf(marker);
      expect(next, `missing or out of order: ${marker}`).toBeGreaterThan(at);
      at = next;
    }
    expect(html).toContain("<code>.badge == 1</code>");
    expect(html).toContain("via <code>business-actions/cart.md</code>");
    expect(html).toContain('<dt>Status</dt><dd><span class="api-status err">failed</span></dd>');
    expect(html).toContain("<dt>Method</dt><dd>web</dd>");
    expect(html).not.toContain("BDD_ORCH_URL");
  });

  it("a screenshot that could not be drawn is named, with the reason it was not", () => {
    const html = renderArtifactBundleBody(
      {
        seq: "002",
        kind: "",
        fileCount: 1,
        screenshotFilename: "tina/web/002-shot.png",
        screenshotNote: "900 B · not a readable PNG",
      },
      false,
    );
    expect(html).toContain(
      "Screenshot not shown here — 900 B · not a readable PNG. Recorded at <code>tina/web/002-shot.png</code>.",
    );
  });

  it("a screenshot with no stated reason claims no cause, only a location", () => {
    const html = renderArtifactBundleBody(
      { seq: "002", kind: "", fileCount: 1, screenshotFilename: "tina/web/002-shot.png" },
      false,
    );
    expect(html).toContain(
      "Screenshot not shown here. Recorded at <code>tina/web/002-shot.png</code>.",
    );
    expect(html).not.toContain("too large");
  });

  it("log sections count entries and default open only on failure", () => {
    const consoleHtml =
      '<div class="console-line"><span class="level">log</span>a</div>' +
      '<div class="console-line error"><span class="level">error</span>b</div>';
    const closed = renderArtifactBundleBody(
      { seq: "003", kind: "", fileCount: 0, consoleHtml },
      false,
    );
    expect(closed).toContain('<details class="log-section" data-log-kind="console">');
    expect(closed).toContain('<span class="subtle">(2)</span>');
    const open = renderArtifactBundleBody(
      { seq: "003", kind: "", fileCount: 0, consoleHtml },
      true,
    );
    expect(open).toContain('<details class="log-section" data-log-kind="console" open>');
  });

  it("numeric HTTP statuses keep their 2xx/4xx/5xx chip classes", () => {
    const html = renderArtifactBundleBody({ seq: "004", kind: "", fileCount: 0 }, false, {
      method: "POST",
      status: 404,
      path: "web/x",
    });
    expect(html).toContain('<span class="api-status warn">404</span>');
  });
});

describe("sub-action timeline", () => {
  it("retains Stagehand attribution for web and labels other LLM executors accurately", () => {
    const html = renderArtifactBundleBody(
      {
        seq: "001",
        kind: "",
        fileCount: 0,
        subActions: [
          {
            label: "Extract heading",
            surface: "web",
            status: "ok",
            durationMs: 10,
            prompt: "Read the heading",
            actionDescription: "Heading extracted",
          },
          {
            label: "Judge",
            surface: "judge",
            status: "ok",
            durationMs: 20,
            prompt: "Compare",
            llmProvider: "anthropic",
            llmModel: "claude-haiku-4-5",
            actionDescription: "Score 7; passed",
          },
        ],
      },
      false,
    );
    expect(html).toContain("Stagehand LLM</span>");
    expect(html).toContain("prompt to Stagehand:</span> Read the heading");
    expect(html).toContain("Stagehand action:</span> Heading extracted");
    expect(html).toContain("judge LLM · anthropic · claude-haiku-4-5");
    expect(html).toContain("prompt to judge:</span> Compare");
    expect(html).toContain("LLM result:</span> Score 7; passed");
  });

  it("renders glyphs, cache/http chips, byte counts, selectors, and failure detail", () => {
    const rows: SubActionRowViewModel[] = [
      {
        label: "Open the cart",
        surface: "web",
        status: "ok",
        durationMs: 812,
        cacheStatus: "HIT",
        actionDescription: "Clicked the link 'Cart'",
        selectors: ["a[href='/cart']"],
        screenshotDataUrls: ["data:image/png;base64,REVG"],
      },
      {
        label: "Check out",
        surface: "api",
        status: "error",
        durationMs: 90,
        httpMethod: "POST",
        httpPath: "/api/checkout",
        httpStatus: 500,
        bytesIn: 2048,
        bytesOut: 340,
        failureMessage: "server exploded",
        screenshotFilenames: ["tina/web/009-after.png"],
      },
      { label: "Wait", surface: "web", status: "timeout", durationMs: 30_000 },
    ];
    const html = renderArtifactBundleBody(
      { seq: "001", kind: "", fileCount: 0, subActions: rows },
      true,
    );
    expect(html).toContain('<details class="subactions" open>');
    expect(html).toContain("Sub-actions (3)");
    expect(html).toContain('<span class="subaction-glyph ok">✓</span>');
    expect(html).toContain('<span class="subaction-glyph fail">✗</span>');
    expect(html).toContain("⧖");
    expect(html).toContain('<span class="subaction-cache">HIT</span>');
    expect(html).toContain('<span class="api-status err">500</span>');
    expect(html).toContain("<code>POST /api/checkout</code>");
    expect(html).toContain("↑340 B ↓2.0 KB");
    expect(html).toContain("Stagehand action:</span> Clicked the link &#39;Cart&#39;");
    expect(html).toContain("selector: <code>a[href=&#39;/cart&#39;]</code>");
    expect(html).toContain('<p class="subaction-error">server exploded</p>');
    expect(html).toContain(
      '<img class="screenshot subaction-shot" src="data:image/png;base64,REVG"',
    );
    expect(html).toContain("Screenshot on disk: <code>tina/web/009-after.png</code>");
  });
});

describe("flat fallback (hasGherkin=false)", () => {
  it("renders the step trace list, or its empty state", () => {
    const withCalls = renderScenarioBodyHtml(
      model({ hasGherkin: false, gherkinSteps: [], allVerbCalls: [verb()] }),
    );
    expect(withCalls).toContain("<h3>Step trace</h3>");
    expect(withCalls).toContain("cart/addItem");
    const empty = renderScenarioBodyHtml(
      model({ hasGherkin: false, gherkinSteps: [], allVerbCalls: [] }),
    );
    expect(empty).toContain("No verb-proxy calls recorded for this scenario yet.");
  });
});

describe("ansiToHtml (TUI screen panel)", () => {
  it("renders 16-color, bright, 256-color, and truecolor SGR as styled spans", () => {
    expect(ansiToHtml("[31mred[0m")).toBe('<span style="color:#cd3131">red</span>');
    expect(ansiToHtml("[93mbright[0m")).toContain("color:#f5f543");
    expect(ansiToHtml("[38;5;196mx[0m")).toContain("color:#ff0000");
    expect(ansiToHtml("[38;2;1;2;3mx[0m")).toContain("color:#010203");
    expect(ansiToHtml("[48;5;232mx[0m")).toContain("background:#080808");
  });

  it("bold/italic/underline and reverse video map to styles", () => {
    expect(ansiToHtml("[1mb[22m")).toContain("font-weight:600");
    expect(ansiToHtml("[3mi[0m")).toContain("font-style:italic");
    expect(ansiToHtml("[4mu[0m")).toContain("text-decoration:underline");
    expect(ansiToHtml("[7mrev[0m")).toBe(
      '<span style="color:#0b0b0e;background:#e8e8ec">rev</span>',
    );
  });

  it("strips clear-screen prefixes and non-SGR CSI, collapses CRLF, trims padding", () => {
    expect(ansiToHtml("[2J[1;1Hhello")).toBe("hello");
    expect(ansiToHtml("a[5Cb")).toBe("ab"); // cursor-forward dropped
    expect(ansiToHtml("line1\r\nline2\rline3")).toBe("line1\nline2\nline3");
    expect(ansiToHtml("art\n   \n   \n")).toBe("art\n");
  });

  it("escapes markup inside styled segments", () => {
    expect(ansiToHtml("[31m<script>[0m")).toBe('<span style="color:#cd3131">&lt;script&gt;</span>');
  });
});

describe("shared CSS contract", () => {
  it("carries the class contracts the pre-rendered panels rely on", () => {
    for (const cls of [
      ".netlog .req",
      ".console-line",
      "pre.terminal",
      "pre.tui-screen",
      ".subaction-list",
      ".gherkin-list",
      ".step-list",
      ".checks",
      ".alert",
      ".persona-header",
      ".badge.pass",
    ]) {
      expect(SCENARIO_INLINE_CSS, `missing CSS block: ${cls}`).toContain(cls);
    }
  });
});
