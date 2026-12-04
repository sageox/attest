// The fixtures are inputs: nothing here execs or writes to the run directories.
// Assertions anchor on rendered markup (a class, a panel key, a badge), not on
// prose.

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { type ScenarioPageOutput, renderStaticReport } from "../../src/dashboard/report-build.js";
import { type RunReport, parseRunReport } from "../../src/index.js";
import {
  GOLDEN_ENGINE_VERSION,
  GOLDEN_RUNS_DIR,
  GOLDEN_RUN_CLASSES,
} from "../fixtures/golden-runs/generate.js";

interface Rendered {
  html: string;
  detail: string;
  scenarioPages: readonly (Omit<ScenarioPageOutput, "render"> & { html: string })[];
  report: RunReport;
}

const DRAWN_SHOT = '<img class="screenshot" loading="lazy" src="../../scenarios/';

const rendered = new Map<string, Rendered>();

function page(classId: string): Rendered {
  const found = rendered.get(classId);
  if (found === undefined) throw new Error(`no rendered fixture for class "${classId}"`);
  return found;
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeAll(() => {
  for (const cls of GOLDEN_RUN_CLASSES) {
    const runDir = join(GOLDEN_RUNS_DIR, cls.runId);
    const built = renderStaticReport({ runDir });
    expect(built.partial, `${cls.runId} renders from its published report`).toBe(false);
    const scenarioPages = built.scenarioPages.map(({ scenarioInstanceId, path, render }) => ({
      scenarioInstanceId,
      path,
      html: render(),
    }));
    rendered.set(cls.id, {
      html: built.html,
      detail: scenarioPages.map((p) => p.html).join("\n"),
      scenarioPages,
      report: parseRunReport(JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8"))),
    });
  }
});

describe("every golden run report", () => {
  it.each(GOLDEN_RUN_CLASSES.map((c) => [c.id, c.runId] as const))(
    "%s: statesItsRunIdentityAndTheCostRailWithADryRunsHonestZeros",
    (classId, runId) => {
      const { html, report } = page(classId);
      expect(report.runId).toBe(runId);
      expect(report.version).toBe(4);
      expect(html).toContain(`<h1>Attest run ${runId} `);

      expect(report.engine.name).toBe("@sageox/attest");
      expect(report.engine.version).toBe(GOLDEN_ENGINE_VERSION);
      expect(report.engine.corpusRoot).toBe("acceptance");
      expect(report.engine.corpusHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(html).toContain("<dt>Engine</dt>");
      expect(html).toContain(`@sageox/attest ${GOLDEN_ENGINE_VERSION}`);

      expect(report.llmTotals.costUsd).toBe(0);
      expect(report.llmTotals.llmCallCount).toBe(0);
      expect(html).toContain('<span class="l">Total cost</span>');
      expect(html).toContain('<span class="l">Inference time</span>');
      expect(html).toContain('<span class="l">Verb calls</span>');
      expect(html).toContain('<span class="l">LLM</span>');
      expect(html).toContain('<div class="metric"><span class="v">$0.00</span>');
      // Asserted unconditionally, not branched on the rollup field the renderer
      // reads: such a branch passes for any producer and renderer that agree.
      expect(report.llmTotals.meteredCallCount).toBe(0);
      expect(html).toContain("no LLM activity");
      expect(html).not.toContain("cache hits");

      expect(html).toContain("no restriction declared, and the backend enforced none");
    },
  );

  it.each(GOLDEN_RUN_CLASSES.map((c) => [c.id] as const))(
    "%s: isSelfContainedAndBindsToNoAuthoringMachinePath",
    (classId) => {
      const { html: index, detail } = page(classId);
      const html = `${index}\n${detail}`;
      expect(html).not.toContain("<script");
      expect(html).not.toContain('src="http');
      expect(html).not.toContain('href="http');
      expect(html).not.toContain("file://");
      // The exact directory the renderer was handed, not only `/Users/`: on
      // Linux CI a leaked path starts with `/home/`.
      expect(html).not.toContain(GOLDEN_RUNS_DIR);
      expect(html).not.toContain("/Users/");
    },
  );

  it.each(GOLDEN_RUN_CLASSES.map((c) => [c.id] as const))(
    "%s: claimsNoEvidenceThatDidNotLand",
    (classId) => {
      const { detail: html, report } = page(classId);
      expect(html).not.toContain("recorded but did not land");
      const codes = report.scenarios.flatMap((s) => s.report.diagnostics.map((d) => d.code));
      expect(codes).not.toContain("attest.runner.evidence-pull-failed");
    },
  );

  it.each(GOLDEN_RUN_CLASSES.map((c) => [c.id] as const))(
    "%s: rendersOneScenarioPagePerInstanceThatTravelsAndStatesThePosture",
    (classId) => {
      const { scenarioPages, report } = page(classId);
      expect(scenarioPages.map((p) => p.scenarioInstanceId)).toEqual(
        report.scenarios.map((s) => s.scenarioInstanceId),
      );
      for (const [i, scenarioPage] of scenarioPages.entries()) {
        const result = report.scenarios[i];
        expect(basename(scenarioPage.path)).toBe(`${scenarioPage.scenarioInstanceId}.html`);
        expect(scenarioPage.html).not.toContain("<script");
        expect(scenarioPage.html).not.toContain(GOLDEN_RUNS_DIR);
        expect(scenarioPage.html).not.toContain("/Users/");
        expect(scenarioPage.html).toContain(`<h1>Scenario: ${result?.report.scenario} `);
        expect(scenarioPage.html).toContain(
          "no restriction declared, and the backend enforced none",
        );
        expect(scenarioPage.html).toContain('<a href="../index.html">run page</a>');
      }
    },
  );

  it.each(GOLDEN_RUN_CLASSES.map((c) => [c.id] as const))(
    "%s: drawsADomPanelExactlyWhenADomCaptureLanded",
    (classId) => {
      const { detail: html, report } = page(classId);
      const captured = report.scenarios.some((s) =>
        s.report.steps.some((step) =>
          step.operations.some((op) => op.evidence.some((e) => e.kind === "dom")),
        ),
      );
      expect(html.includes('data-log-kind="dom"')).toBe(captured);
    },
  );
});

describe("every golden run names the same compiled corpus", () => {
  it("allSixClassesCarryOneCorpusHash: one compile, one manifest, one identity", () => {
    const hashes = new Set(GOLDEN_RUN_CLASSES.map((c) => page(c.id).report.engine.corpusHash));
    expect(hashes.size).toBe(1);
    expect([...hashes][0]).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("exit class: success", () => {
  it("rendersThePassedHeadlineWithNoFailureCalloutAnywhere", () => {
    const { html, detail, report } = page("success");
    expect(report.finalizeStatus).toBe("passed");
    expect(html).toContain('<span class="badge pass">PASSED</span>');
    expect(html).toContain('<div class="metric"><span class="v">1 / 1</span>');
    expect(html).not.toContain('<span class="badge fail">');
    expect(html).not.toContain('<div class="failure-summary">');
    expect(detail).not.toContain('<span class="badge fail">');
    expect(detail).not.toContain('<span class="l">Failure</span>');
    expect(detail).not.toContain('class="scenario-diagnostics"');
    expect(detail).not.toContain('<li class="check fail">');
  });

  it("groupsTheScenarioUnderItsFeatureAndGherkinRule", () => {
    const { html, report } = page("success");
    expect(report.scenarios[0]?.report.rule).toBe("A shopper can always see what is for sale");
    expect(html).toContain('<h2 class="feature-title">Feature: features/success.feature</h2>');
    expect(html).toContain(
      '<h3 class="rule-title">Rule: A shopper can always see what is for sale</h3>',
    );
  });

  it("showsBothStepsPassedWithTheirCapturedScreenshotsDrawn", () => {
    const { detail: html } = page("success");
    expect(occurrences(html, '<span class="badge pass">PASS</span>')).toBe(2);
    expect(html).not.toContain("data:image");
    expect(occurrences(html, DRAWN_SHOT)).toBe(2);
    expect(occurrences(html, '<li class="check pass">')).toBe(2);
    expect(occurrences(html, '<p class="subaction-file">')).toBeGreaterThanOrEqual(2);
  });

  it("theScenarioPageDrawsBothScreenshotsFromTwoDirectoriesUp", () => {
    const { scenarioPages, report } = page("success");
    const id = report.scenarios[0]?.scenarioInstanceId;
    const scenarioPage = scenarioPages[0];
    expect(scenarioPage?.scenarioInstanceId).toBe(id);
    expect(occurrences(scenarioPage?.html ?? "", DRAWN_SHOT)).toBe(2);
    expect(scenarioPage?.html).toContain(`href="../../scenarios/${id}/tina/web/001-goto.png"`);
    expect(scenarioPage?.html).not.toContain(`href="../scenarios/${id}/`);
  });
});

describe("exit class: assertion failure", () => {
  it("headlinesTheAuthoredCheckAndRecordsTheActualValue", () => {
    const { detail: html, report } = page("assertion-failure");
    expect(report.finalizeStatus).toBe("failed");
    expect(html).toContain('<span class="badge fail">FAILED</span>');
    expect(html).toContain('<div class="alert"><span class="l">Failure</span>');
    expect(html).toContain("the cart badge shows two items: .data.itemCount == 2 but got 1");
    expect(html).toContain('<li class="check fail">');
    expect(html).toContain('<span class="check-actual">→ 1</span>');
    expect(html).toContain("<code>.data.itemCount == 2</code>");
  });

  it("keepsTheCompletedEnvelopeVisibleBesideTheFailedBusinessVerdict", () => {
    const { detail: html, report } = page("assertion-failure");
    const op = report.scenarios[0]?.report.steps[1]?.operations[0];
    expect(op?.status).toBe("failed");
    expect(op?.envelope?.status).toBe("completed");
    expect(html).toContain('<details class="step-envelope"><summary>envelope</summary>');
    expect(html).toContain("&quot;status&quot;: &quot;completed&quot;");
    expect(occurrences(html, '<span class="badge pass">PASS</span>')).toBe(1);
    expect(occurrences(html, '<span class="badge fail">FAIL</span>')).toBe(1);
  });
});

describe("exit class: timeout", () => {
  it("headlinesTheInvocationTimeoutAndFailsTheImplicitCompletionGate", () => {
    const { detail: html, report } = page("timeout");
    const op = report.scenarios[0]?.report.steps[0]?.operations[0];
    expect(op?.envelope?.status).toBe("timeout");
    expect(op?.diagnostics.map((d) => d.code)).toContain("attest.runtime.invocation-timeout");

    expect(html).toContain('<span class="badge fail">FAILED</span>');
    expect(html).toContain('<div class="alert"><span class="l">Failure</span>');
    expect(html).toContain("verb did not complete (status=timeout)");
    expect(html).toContain("invocation of ops/reports/fetch exceeded its 20ms timeout");
    expect(html).toContain("<code>status == &quot;completed&quot;</code>");
    expect(html).toContain('<span class="check-actual">→ &quot;timeout&quot;</span>');
  });

  it("saysNoEvidenceWasCapturedRatherThanShowingAnEmptyPanel", () => {
    const { detail: html, report } = page("timeout");
    expect(report.scenarios[0]?.report.pulledEvidence).toEqual([]);
    expect(html).toContain('<p class="no-artifact">No evidence captured for this operation.');
    expect(html).not.toContain('<img class="screenshot"');
  });
});

describe("exit class: executor error", () => {
  it("headlinesTheExecutorsOwnMessageRatherThanABusinessExpectation", () => {
    const { detail: html, report } = page("executor-error");
    const op = report.scenarios[0]?.report.steps[0]?.operations[0];
    expect(op?.envelope?.status).toBe("failed");
    expect(op?.diagnostics.map((d) => d.code)).toContain("attest.runtime.verb-threw");

    expect(html).toContain('<span class="badge fail">FAILED</span>');
    expect(html).toContain('<div class="alert"><span class="l">Failure</span>');
    expect(html).toContain("verb ops/orders/submit threw");
    expect(html).toContain("the queue connection is gone");
    expect(html).toContain('<span class="check-actual">→ &quot;failed&quot;</span>');
  });

  it("carriesTheThrowInTheScenarioDiagnosticsStripWithItsCode", () => {
    const { detail: html } = page("executor-error");
    expect(html).toContain('class="scenario-diagnostics"');
    expect(html).toContain("Scenario diagnostic · error · attest.runner.scenario-failed");
  });

  it("drawsTheSubprocessTranscriptAsATerminalBlockWithStderrAndTheExitLine", () => {
    const { detail: html, report } = page("executor-error");
    const pulled = report.scenarios[0]?.report.pulledEvidence.map((p) => p.path) ?? [];
    expect(pulled).toContain("subproc/2026-08-26T12-00-00-000Z-000001-orders-submit.log");
    expect(html).toContain("landed with the session — recorded by no operation");

    expect(html).toContain("<h4>Commands</h4>");
    expect(html).toContain('<details class="subproc-entry fail" open>');
    expect(html).toContain('<span class="badge fail">EXIT 3</span>');
    expect(html).toContain(
      '<span class="prompt">$</span> <span class="cmd">node ./tools/enqueue-order.mjs --sku sku-1001</span>',
    );
    expect(html).toContain("enqueue: connecting to queue at amqp://queue.invalid:5672");
    expect(html).toContain('<span class="stream-divider">─── stderr ───</span>');
    expect(html).toContain('<span class="stderr">warn: queue handshake retried once');
    expect(html).toContain("error: the queue connection is gone");
    expect(html).toContain('<span class="exit-line fail">[exit 3 · 1.24 s]</span>');
    expect(html).not.toContain("linked (the report renders no panel for this capture)");
  });
});

describe("exit class: REST ladder", () => {
  it("passesTheRunAndRendersTheApiVerbRowWithItsCheckedAssertions", () => {
    const { detail: html, report } = page("rest-ladder");
    expect(report.finalizeStatus).toBe("passed");
    expect(html).toContain('<span class="badge pass">PASSED</span>');
    expect(html).toContain('<span class="action-title">List orders (GET /orders)</span>');
    expect(html).toContain("<code>orders/list</code>");
    expect(html).toContain("<code>.data.status == 200</code>");
    expect(html).toContain("<code>.data.redirects == 1</code>");
    expect(occurrences(html, '<li class="check pass">')).toBe(2);
  });

  it("recordsTheTwoHopRequestResponseLadderAsTheOperationsEvidence", () => {
    const { detail: html, report } = page("rest-ladder");
    const op = report.scenarios[0]?.report.steps[0]?.operations[0];
    const ladder = op?.diagnostics.find((d) => d.code === "attest.rest.request-ladder");
    expect(ladder?.message).toBe("GET http://127.0.0.1:8420/orders → 200 (2 hops)");
    const entries = (ladder?.detail as { entries?: Array<Record<string, unknown>> } | undefined)
      ?.entries;
    expect(entries?.map((e) => e.status)).toEqual([302, 200]);
    expect(entries?.map((e) => e.url)).toEqual([
      "http://127.0.0.1:8420/orders",
      "http://127.0.0.1:8420/orders/",
    ]);

    expect(html).toContain('<details class="log-section" data-log-kind="network">');
    // Cell order is the column mapping: the `.netlog .req` grid binds tracks by
    // DOM position.
    expect(html).toContain(
      '<span class="s s2">302</span><span class="u"><span class="subtle">[hop 1]</span> http://127.0.0.1:8420/orders</span>',
    );
    expect(html).toContain(
      '<span class="s s2">200</span><span class="u"><span class="subtle">[hop 2]</span> http://127.0.0.1:8420/orders/</span>',
    );
    // A whitespace-tolerant regex, not a literal with the template's current
    // indentation: a needle that stops matching when the renderer reflows makes
    // this negative pass vacuously. The duration is deliberately not pinned.
    expect(html).not.toMatch(
      /<span class="action-title">orders\/list<\/span>\s*<span class="dur">[^<]*<\/span>\s*<span class="hint"><\/span>/,
    );
    expect(html).not.toContain("No evidence captured for this operation.");
  });
});

describe("exit class: browser diagnostics", () => {
  it("drawsEveryBrowserCapturePanelFromBytesThatReallyLanded", () => {
    const { detail: html, report } = page("browser-diagnostics");
    expect(report.finalizeStatus).toBe("failed");
    expect(html).toContain('<span class="badge fail">FAILED</span>');
    expect(html).toContain('<div class="alert"><span class="l">Failure</span>');
    expect(html).toContain("the checkout button was clicked: .data.acted == true but got false");

    expect(occurrences(html, DRAWN_SHOT)).toBe(2);

    expect(html).toContain('<details class="log-section" data-log-kind="console" open>');
    expect(html).toContain(
      '<span class="log-section-label">Console</span> <span class="subtle">(4)</span>',
    );
    expect(html).toContain('<div class="console-line error">');
    expect(html).toContain('<div class="console-line warn">');
    expect(html).toContain("Uncaught TypeError: cannot read properties of null");

    const domRef = report.scenarios[0]?.report.steps[1]?.operations[0]?.evidence.find(
      (e) => e.kind === "dom",
    );
    expect(domRef?.path).toBe("web/002-act.html");
    expect(html).toContain('<p class="subaction-file"><code>dom</code> → ');
    expect(html).toContain("<code>tina/web/002-act.html</code>");
    expect(html).toContain('<details class="log-section" data-log-kind="dom">');
    expect(html).toContain('<span class="log-section-label">DOM snapshot</span>');
    expect(html).toContain('<pre class="dom-source">');
    expect(html).toContain("&lt;section id=&quot;checkout&quot; hidden&gt;&lt;/section&gt;");
    expect(html).toContain("Captured markup, shown as source");
    expect(html).not.toContain("linked (the report renders no dom panel)");
  });

  it("rendersTheAmbientNetworkCaptureTruthfullyIncludingItsCoverageMarker", () => {
    const { detail: html, report } = page("browser-diagnostics");
    expect(report.scenarios[0]?.report.pulledEvidence.map((p) => p.path)).toContain(
      "web/network.jsonl",
    );
    expect(html).toContain("landed with the session — recorded by no operation");
    expect(html).toContain('<details class="log-section" data-log-kind="network">');

    expect(html).toContain('<span class="s s2">200</span>');
    expect(html).toContain('<span class="s s5">503</span>');
    expect(html).toContain("✗ net::ERR_CONNECTION_REFUSED");

    expect(html).toContain('<div class="req coverage">');
    expect(html).toContain(
      "coverage: synthetic capture written by the Attest golden-run fixture generator (no browser ran)",
    );
  });

  it("theScenarioPageLinksTheNetworkCaptureFromItsOwnDirectory", () => {
    const { scenarioPages, report } = page("browser-diagnostics");
    const id = report.scenarios[0]?.scenarioInstanceId;
    const html = scenarioPages[0]?.html ?? "";
    expect(html).toContain('<details class="log-section" data-log-kind="network">');
    expect(html).toContain(`href="../../scenarios/${id}/tina/web/network.jsonl"`);
    expect(html).toContain('<div class="req coverage">');
  });
});
