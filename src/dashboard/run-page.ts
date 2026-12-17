/**
 * The run index page `attest report` writes, and the per-scenario page beside
 * it. View models come from the shared adapter over the shared reducer
 * (view-model.ts, ADR-007); this module is only the chrome.
 *
 * Pure and isomorphic: no `node:*` import, no disk read, no clock. Everything
 * that touches a filesystem lives in report-build.ts.
 */

import type { Diagnostic } from "../contracts/diagnostic.js";
import { CHROME_PAGE, type RunDevices } from "../contracts/inventory.js";
import type {
  LlmRollup,
  RunBrowserMode,
  RunEngine,
  RunFinalizeStatus,
  RunNetworkRestriction,
} from "../contracts/report.js";
import type { RuntimeEnvelopeStatus } from "../contracts/runtime-envelope.js";
import {
  SCENARIO_INLINE_CSS,
  type ScenarioViewModel,
  escapeHtml,
  fmtLlmCacheHits,
  fmtLlmCost,
  fmtMs,
  renderScenarioBodyHtml,
  scenarioHeadlineBadge,
} from "./scenario-view.js";
import {
  type ScenarioDeviceView,
  deviceChipOf,
  renderRunDiagnosticsHtml,
  renderScenarioDiagnosticsHtml,
} from "./view-model.js";

export interface RunPageScenario {
  scenarioInstanceId: string;
  /** Acceptance-relative feature path; the grouping key for the Feature block. */
  feature: string;
  /** Enclosing Gherkin Rule, or null when the scenario sits under none. */
  rule: string | null;
  model: ScenarioViewModel;
  diagnostics: readonly Diagnostic[];
  /**
   * The session's terminal status, the infrastructure half of the verdict
   * (ADR-003). Absent while the scenario has no terminal event (a journal-only
   * render that died mid-scenario).
   */
  sessionStatus?: RuntimeEnvelopeStatus;
  /** The authored `Feature:` title, when the run's `corpus-snapshot.json`
   *  named one for `feature`. */
  featureTitle?: string;
  /** Page-relative URL of this scenario's own page, when the build wrote one. */
  pageHref?: string;
  /** The device this instance ran on and how it compared (ADR-009 D6); only under `browser.runOn`. */
  devices?: ScenarioDeviceView;
}

/**
 * Set only when the run directory held no `run-report.json` and the page was
 * folded from the event journal instead.
 */
export interface RunPagePartial {
  lastSeq: number;
  /** Gherkin steps the journal saw close. */
  stepsFinished: number;
  lastStepText?: string;
  /**
   * True when the journal reached `run-finished` but no report was published:
   * the report write failed, which is a different fault from a mid-run crash.
   */
  journalComplete: boolean;
  /**
   * The torn trailing line the journal read discarded: its 1-based line number
   * and surviving byte count. Absent means the journal ended on a whole
   * record, so the process stopped between records rather than mid-write.
   */
  truncatedTail?: { line: number; bytes: number };
}

export interface RunPageModel {
  runId: string;
  /** `RunReport.createdAt`. */
  createdAt: string;
  /** Absent while the run never finished (a journal-only render). */
  finalizeStatus?: RunFinalizeStatus;
  durationMs?: number;
  /** Feature paths the run selected, in first-appearance order. */
  features: readonly string[];
  network?: RunNetworkRestriction;
  /** Absent only on a partial page folded from a journal without an engine
   *  block. Distinct from `version`, which names the build rendering this page. */
  engine?: RunEngine;
  browser?: RunBrowserMode;
  diagnostics: readonly Diagnostic[];
  llmTotals: LlmRollup;
  scenarios: readonly RunPageScenario[];
  /** Step comparisons and the uncovered-control gate (ADR-009 D6, D7). */
  devices?: RunDevices;
  partial?: RunPagePartial;
  /** The `@sageox/attest` version that rendered this page. */
  version: string;
}

/**
 * One scenario instance lifted out of its run. The run-level facts are the
 * same values the run page rendered. Run-level diagnostics are deliberately
 * absent: they charge no scenario.
 */
export interface ScenarioPageModel {
  runId: string;
  createdAt: string;
  finalizeStatus?: RunFinalizeStatus;
  network?: RunNetworkRestriction;
  browser?: RunBrowserMode;
  engine?: RunEngine;
  partial?: RunPagePartial;
  version: string;
  scenario: RunPageScenario;
  /** Page-relative URL back to the run page. */
  runPageHref?: string;
}

/** Run-level facts are copied, never re-derived, so a scenario page and its
 *  run page state one run. */
export function scenarioPageModel(
  run: RunPageModel,
  scenario: RunPageScenario,
  runPageHref?: string,
): ScenarioPageModel {
  const model: ScenarioPageModel = {
    runId: run.runId,
    createdAt: run.createdAt,
    version: run.version,
    scenario,
  };
  if (run.finalizeStatus !== undefined) model.finalizeStatus = run.finalizeStatus;
  if (run.network !== undefined) model.network = run.network;
  if (run.browser !== undefined) model.browser = run.browser;
  if (run.engine !== undefined) model.engine = run.engine;
  if (run.partial !== undefined) model.partial = run.partial;
  if (runPageHref !== undefined) model.runPageHref = runPageHref;
  return model;
}

const NO_FEATURE_KEY = "(no feature)";

function badge(value: string, kind: "pass" | "fail" | "warn" | "muted"): string {
  return `<span class="badge ${kind}">${escapeHtml(value)}</span>`;
}

/** A run with no `finalizeStatus` never finished: UNFINISHED, not one of the
 *  four verdicts. */
function dispositionBadge(status: RunFinalizeStatus | undefined): string {
  switch (status) {
    case "passed":
      return badge("PASSED", "pass");
    case "failed":
      return badge("FAILED", "fail");
    case "mixed":
      return badge("MIXED", "warn");
    case "aborted":
      return badge("ABORTED", "warn");
    default:
      return badge("UNFINISHED", "warn");
  }
}

function metric(label: string, value: string): string {
  return `<div class="metric"><span class="v">${escapeHtml(value)}</span><span class="l">${escapeHtml(label)}</span></div>`;
}

/**
 * Reads the headline the badge shows, not the raw outcome: a gang that never
 * booted finishes `unknown` with a failed session status, and counting only
 * `outcome === "failed"` would report zero failures beside a FAILED badge.
 */
function scenarioFailed(scenario: RunPageScenario): boolean {
  const header = scenario.model.header;
  if (header.outcome === "failed") return true;
  return header.outcome === "unknown" && header.status === "failed";
}

/**
 * Reads the asserted outcome only; not `total - failed`. On a partial page a
 * scenario still running when the run died is neither failed nor passed.
 * Exported so report-build.ts counts with the same predicate.
 */
export function scenarioPassed(scenario: RunPageScenario): boolean {
  return scenario.model.header.outcome === "passed";
}

/** States the declaration and the enforcement together (ADR-004 D6): either
 *  alone implies a boundary the run may never have had. */
function networkSentence(network: RunNetworkRestriction): string {
  if (network.unrestricted) return "unrestricted egress (explicitly granted, backend-enforced)";
  if (network.allowHosts.length === 0) {
    return network.enforced
      ? "no hosts allowed (backend-enforced)"
      : "no restriction declared, and the backend enforced none";
  }
  return `${network.allowHosts.map((h) => `<code>${escapeHtml(h)}</code>`).join(" ")} (backend-enforced)`;
}

/** The corpus half is either a hash plus its root or an explicit "no committed
 *  corpus", never an empty cell. */
function engineSentence(engine: RunEngine): string {
  const who = `<code>${escapeHtml(engine.name)} ${escapeHtml(engine.version)}</code>`;
  if (engine.corpusHash === null) {
    return `${who} <span class="subtle">· no committed corpus${engine.corpusRoot !== null ? ` under <code>${escapeHtml(engine.corpusRoot)}/</code>` : ""}</span>`;
  }
  return `${who} · corpus <code>${escapeHtml(engine.corpusHash)}</code> under <code>${escapeHtml(engine.corpusRoot ?? "")}/</code>`;
}

/** Leads the page because everything below it is a prefix of a run. */
function renderPartialBanner(partial: RunPagePartial): string {
  const step =
    partial.lastStepText !== undefined
      ? ` — the last step it saw finish was <code>${escapeHtml(partial.lastStepText)}</code>`
      : "";
  const lead = partial.journalComplete
    ? "This run reached its final event but never published <code>run-report.json</code>, so its durable record is missing. Everything below is the event journal folded to its end"
    : `This run never finished: no <code>run-report.json</code> was written. Everything below is the event journal folded to its last event — the run stopped after ${partial.stepsFinished} completed ${partial.stepsFinished === 1 ? "step" : "steps"}${step}`;
  // The clean case is stated explicitly so a torn write is distinguishable
  // from a clean stop.
  const tail =
    partial.truncatedTail !== undefined
      ? ` Line ${partial.truncatedTail.line} of the journal is a torn record — ${partial.truncatedTail.bytes} bytes of a half-written event, discarded here — so the write itself was interrupted, not merely stopped between events.`
      : " The journal ends on a whole record, so whatever stopped this run stopped it between events rather than mid-write.";
  return `<div class="alert"><span class="l">Partial report · folded from the event journal</span>${lead} (${partial.lastSeq} events).${tail} A journal is a strict prefix of the run, so a scenario missing here may have been running, or may never have started.</div>`;
}

/**
 * One function for both pages, so the run page and every scenario page state
 * the browser mode and network posture in the same words.
 */
function postureRows(model: Pick<RunPageModel, "browser" | "network" | "engine">): string[] {
  const kv: string[] = [];
  if (model.browser !== undefined) {
    // `simulated` means the ADR-002 dry-run stub decided every web outcome: a
    // green run is then not evidence that the SUT works.
    kv.push(
      `<dt>Browser</dt><dd>${escapeHtml(model.browser.mode)}${model.browser.mode === "simulated" ? ' <span class="subtle">(no real browser: outcomes were decided deterministically)</span>' : ""}</dd>`,
    );
  }
  if (model.network !== undefined) {
    kv.push(`<dt>Network</dt><dd>${networkSentence(model.network)}</dd>`);
  }
  if (model.engine !== undefined) {
    kv.push(`<dt>Engine</dt><dd>${engineSentence(model.engine)}</dd>`);
  }
  return kv;
}

function renderFooter(version: string): string {
  return `<footer class="subtle">Generated by @sageox/attest ${escapeHtml(version)}</footer>`;
}

function renderHeader(model: RunPageModel): string {
  const failed = model.scenarios.filter(scenarioFailed).length;
  const passed = model.scenarios.filter(scenarioPassed).length;
  const total = model.scenarios.length;
  const lines: string[] = [];
  lines.push("<header>");
  lines.push(
    `<h1>Attest run ${escapeHtml(model.runId)} ${dispositionBadge(model.finalizeStatus)}</h1>`,
  );
  lines.push(`<div class="subtle">Started ${escapeHtml(model.createdAt)}</div>`);

  const kv: string[] = [];
  if (model.features.length > 0) {
    kv.push(
      `<dt>Features</dt><dd>${model.features.map((f) => `<code>${escapeHtml(f)}</code>`).join(" ")}</dd>`,
    );
  }
  kv.push(...postureRows(model));
  if (kv.length > 0) lines.push(`<dl class="kv">${kv.join("")}</dl>`);

  lines.push('<div class="metrics">');
  // Passed-of-total, never total-minus-failed — see {@link scenarioPassed}.
  lines.push(metric("Scenarios", `${passed} / ${total}`));
  lines.push(metric("Failed", String(failed)));
  lines.push(metric("Duration", fmtMs(model.durationMs)));
  // `costUsd` is 0 when a model was reached but the rate table does not price
  // it; fmtLlmCost says "unpriced" rather than claiming the run was free.
  lines.push(metric("Total cost", fmtLlmCost(model.llmTotals)));
  lines.push(metric("Inference time", fmtMs(model.llmTotals.inferenceTimeMs)));
  // Sums the operations the scenario rows count, not
  // `llmTotals.verbCallCount`, which counts only LLM-capable calls (a `cli` or
  // `rest` verb is absent from it).
  lines.push(
    metric(
      "Verb calls",
      String(model.scenarios.reduce((n, s) => n + s.model.allVerbCalls.length, 0)),
    ),
  );
  lines.push(metric("LLM", fmtLlmCacheHits(model.llmTotals)));
  lines.push("</div>");
  lines.push("</header>");
  return lines.join("\n");
}

/**
 * The index row is a pointer; the full reason is on the scenario page. An
 * uncapped reason (a stack, a quoted response body) would let the index grow
 * with evidence. 240 chars is about two lines of the page's width.
 */
export const INDEX_FAILURE_SUMMARY_MAX_CHARS = 240;

/** An ellipsis marks that the scenario page holds more. */
function failureSummary(reason: string): string {
  const whole = reason.trim();
  const [firstLine = ""] = whole.split("\n", 1);
  // Code points, not UTF-16 units, so the cap never splits a surrogate pair.
  // Spread from a bounded prefix, because the line itself may be megabytes.
  const head = [...firstLine.slice(0, INDEX_FAILURE_SUMMARY_MAX_CHARS * 2)];
  const more = head.length > INDEX_FAILURE_SUMMARY_MAX_CHARS || firstLine.length < whole.length;
  return `${head.slice(0, INDEX_FAILURE_SUMMARY_MAX_CHARS).join("").trimEnd()}${more ? "…" : ""}`;
}

/** The chip links to the step where the scenario first splits, when a page exists. */
function renderDeviceChip(scenario: RunPageScenario): string {
  if (scenario.devices === undefined) return "";
  const chip = deviceChipOf(scenario.devices);
  const text = badge(chip.text, chip.kind);
  return scenario.pageHref !== undefined && chip.stepNumber !== undefined
    ? `<a href="${escapeHtml(`${scenario.pageHref}#step-${chip.stepNumber}`)}">${text}</a>`
    : text;
}

const GAPS_SHOWN = 50;

function controlLabel(control: { role: string; name: string; container: string; page: string }) {
  const where = [control.container, control.page === CHROME_PAGE ? "every page" : control.page]
    .filter((part) => part !== "")
    .join(" on ");
  return `<code>${escapeHtml(control.role)} "${escapeHtml(control.name)}"</code> <span class="subtle">(${escapeHtml(where)})</span>`;
}

/**
 * The run's device verdicts and gate. Counts and the split scenarios first;
 * the gate's gaps below. Amber for a split or a gap, red only for a gate that
 * failed the run.
 */
function renderDevicesCard(model: RunPageModel): string {
  const devices = model.devices;
  if (devices === undefined) return "";
  const counts = { uniform: 0, splits: 0, incomparable: 0 };
  for (const comparison of devices.comparisons) counts[comparison.verdict] += 1;
  const lines: string[] = ['<section class="devices-card">', "<h2>Devices</h2>"];
  lines.push(
    `<p>${badge(`${counts.uniform} uniform`, "pass")} ${badge(`${counts.splits} split`, counts.splits > 0 ? "warn" : "muted")} ${badge(`${counts.incomparable} incomparable`, "muted")}</p>`,
  );

  const hrefs = new Map(
    model.scenarios.flatMap((s) =>
      s.pageHref !== undefined ? [[s.scenarioInstanceId, s.pageHref] as const] : [],
    ),
  );
  const split = devices.comparisons.filter((c) => c.verdict === "splits");
  if (split.length > 0) {
    lines.push("<ul>");
    for (const comparison of split) {
      const at = comparison.steps.find((step) => step.stepOrdinal === comparison.splitAt);
      const first = model.scenarios.find(
        (s) => s.devices?.comparison?.group === comparison.group && hrefs.has(s.scenarioInstanceId),
      );
      const href =
        first !== undefined
          ? `${hrefs.get(first.scenarioInstanceId)}#step-${(comparison.splitAt ?? 0) + 1}`
          : undefined;
      const label = `${escapeHtml(comparison.scenario)} · step ${(comparison.splitAt ?? 0) + 1} ${escapeHtml(at?.stepText ?? "")}`;
      lines.push(
        `<li>${href !== undefined ? `<a href="${escapeHtml(href)}">${label}</a>` : label}</li>`,
      );
    }
    lines.push("</ul>");
  }

  const gate = devices.gate;
  if (gate !== undefined) {
    const open = gate.uncovered.filter((gap) => !gap.baselined);
    const verdict =
      gate.status === "failed"
        ? badge("GATE FAILED", "fail")
        : gate.status === "passed"
          ? badge("GATE PASSED", "pass")
          : badge(`GATE NOT JUDGED (${gate.reason ?? "partial run"})`, "muted");
    lines.push(
      `<p>${verdict} <span class="subtle">${open.length} uncovered · ${gate.uncovered.length - open.length} baselined · ${gate.stale.length} stale</span></p>`,
    );
    if (open.length > 0) {
      lines.push("<ul>");
      for (const gap of open.slice(0, GAPS_SHOWN)) {
        lines.push(
          `<li>${escapeHtml(gap.device)} shows ${controlLabel(gap)}; ${escapeHtml(gap.lackingOn.join(" + "))} lacks it${gap.ambiguous === true ? " · several controls share this identity" : ""}</li>`,
        );
      }
      if (open.length > GAPS_SHOWN) lines.push(`<li>and ${open.length - GAPS_SHOWN} more</li>`);
      lines.push("</ul>");
    }
    if (gate.stale.length > 0) {
      lines.push(
        "<p>Stale baseline entries (the gap is gone; remove them with <code>attest baseline</code>):</p><ul>",
      );
      for (const entry of gate.stale.slice(0, GAPS_SHOWN)) {
        lines.push(`<li>${escapeHtml(entry.device)} ${controlLabel(entry)}</li>`);
      }
      lines.push("</ul>");
    }
  }
  lines.push("</section>");
  return lines.join("\n");
}

/**
 * No step, diagnostic body or evidence here: keeping them on the scenario page
 * keeps this page O(scenarios).
 */
function renderScenarioIndexRow(scenario: RunPageScenario): string {
  const header = scenario.model.header;
  const name = escapeHtml(`Scenario: ${header.scenarioName ?? scenario.scenarioInstanceId}`);
  // The href is the caller's, so this module never spells a path.
  const title =
    scenario.pageHref !== undefined
      ? `<a class="scenario-page" href="${escapeHtml(scenario.pageHref)}">${name}</a>`
      : name;
  const diagnostics = scenario.diagnostics.length;
  const lines = [
    `<li class="scenario-index-row${scenarioFailed(scenario) ? " fail" : ""}">`,
    '<div class="row">',
    scenarioHeadlineBadge(header),
    `<span class="grow">${title}</span>`,
    ...(scenario.devices !== undefined ? [renderDeviceChip(scenario)] : []),
    `<span class="meta">${escapeHtml(fmtMs(header.durationMs))}</span>`,
    // fmtLlmCost, not a raw "$0.00": a model the rate table does not price
    // reports costUsd 0.
    `<span class="meta">${escapeHtml(fmtLlmCost(header.llmTotals))}</span>`,
    ...(diagnostics > 0
      ? [
          `<span class="meta">${diagnostics} ${diagnostics === 1 ? "diagnostic" : "diagnostics"}</span>`,
        ]
      : []),
    "</div>",
    ...(header.failureReason !== undefined && header.failureReason.length > 0
      ? [`<div class="failure-summary">${escapeHtml(failureSummary(header.failureReason))}</div>`]
      : []),
    "</li>",
  ];
  return lines.join("\n");
}

/**
 * The scenario page's body under its header. The run page does not embed it:
 * see {@link renderScenarioIndexRow}.
 */
export function renderScenarioRowBody(scenario: RunPageScenario): string {
  return [
    renderScenarioDiagnosticsHtml(scenario.diagnostics),
    // The scenario page's header already carries feature, rule and name, and
    // the checkpoint is a run-level fact.
    renderScenarioBodyHtml(scenario.model, { suppressCheckpoint: true, suppressIdentity: true }),
  ].join("\n");
}

/**
 * Groups by first-appearance order at both levels, so the page reads in the
 * order the run walked.
 */
function renderScenarios(model: RunPageModel): string {
  if (model.scenarios.length === 0) {
    return '<p class="empty">This run has no scenarios.</p>';
  }
  const byFeature = new Map<string, RunPageScenario[]>();
  for (const scenario of model.scenarios) {
    const key = scenario.feature.length > 0 ? scenario.feature : NO_FEATURE_KEY;
    const bucket = byFeature.get(key);
    if (bucket === undefined) byFeature.set(key, [scenario]);
    else bucket.push(scenario);
  }

  const out: string[] = [];
  for (const [feature, scenarios] of byFeature) {
    out.push('<section class="feature-block">');
    out.push(
      `<h2 class="feature-title">${feature === NO_FEATURE_KEY ? "Ad-hoc scenarios" : `Feature: ${escapeHtml(feature)}`}</h2>`,
    );
    const byRule = new Map<string, RunPageScenario[]>();
    for (const scenario of scenarios) {
      const key = scenario.rule ?? "";
      const bucket = byRule.get(key);
      if (bucket === undefined) byRule.set(key, [scenario]);
      else bucket.push(scenario);
    }
    for (const [rule, ruleScenarios] of byRule) {
      if (rule.length > 0) out.push(`<h3 class="rule-title">Rule: ${escapeHtml(rule)}</h3>`);
      out.push('<ul class="scenario-list scenario-index">');
      for (const scenario of ruleScenarios) out.push(renderScenarioIndexRow(scenario));
      out.push("</ul>");
    }
    out.push("</section>");
  }
  return out.join("\n");
}

/**
 * Kept out of {@link SCENARIO_INLINE_CSS}: that sheet is shared with the live
 * dashboard, and these classes exist only on the run page.
 */
const RUN_INDEX_CSS = `
.scenario-index { list-style: none; padding: 0; }
.scenario-index-row { border: 1px solid var(--rule); border-radius: 6px; margin-bottom: 6px; padding: 8px 12px; }
.scenario-index-row .grow { flex: 1; min-width: 0; font-weight: 500; word-break: break-word; }
.scenario-index-row .meta { white-space: nowrap; }
.devices-card { margin: 12px 0; }
.devices-card ul { margin: 4px 0; padding-left: 20px; font-size: 13px; }
.scenario-index-row .failure-summary { color: var(--fail); font-size: 12px; margin-top: 4px; word-break: break-word; }
`;

/**
 * The report runs no script: every string on it was captured from a run, so an
 * escaping slip must not execute. Screenshots load from the run's own files
 * beside the page, which needs `'self'` (also what a `file://` open matches);
 * CSP has no narrower source for a relative link.
 */
const REPORT_CSP_META =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">";

/**
 * One self-contained HTML document: the run header and an index of scenarios,
 * each linking to its own page. Scenario bodies are never inlined, at any run
 * size: a page that embeds every body grows with the run's evidence and can
 * exceed V8's maximum string length.
 *
 * Self-contained: inlined stylesheet, no script, and only relative links to
 * the scenario pages beside it.
 */
export function renderRunPageHtml(model: RunPageModel): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${REPORT_CSP_META}
<title>Attest run ${escapeHtml(model.runId)}</title>
<style>${SCENARIO_INLINE_CSS}${RUN_INDEX_CSS}</style>
</head>
<body>
${model.partial !== undefined ? renderPartialBanner(model.partial) : ""}
${renderHeader(model)}
${renderDevicesCard(model)}
${renderRunDiagnosticsHtml(model.diagnostics)}
${renderScenarios(model)}
${renderFooter(model.version)}
</body>
</html>
`;
}

function renderScenarioPageHeader(model: ScenarioPageModel): string {
  const { scenario } = model;
  const header = scenario.model.header;
  const name = header.scenarioName ?? scenario.scenarioInstanceId;
  const lines: string[] = [];
  lines.push("<header>");
  lines.push(`<h1>Scenario: ${escapeHtml(name)} ${scenarioHeadlineBadge(header)}</h1>`);
  const back =
    model.runPageHref !== undefined
      ? ` · <a href="${escapeHtml(model.runPageHref)}">run page</a>`
      : "";
  lines.push(
    `<div class="subtle">Attest run ${escapeHtml(model.runId)} ${dispositionBadge(model.finalizeStatus)} · started ${escapeHtml(model.createdAt)}${back}</div>`,
  );

  const kv: string[] = [];
  // The path always follows the title: it is what run-report.json spells and
  // what a reader greps the corpus for.
  const path = scenario.feature.length > 0 ? `<code>${escapeHtml(scenario.feature)}</code>` : "";
  if (scenario.featureTitle !== undefined && path.length > 0) {
    kv.push(`<dt>Feature</dt><dd>${escapeHtml(scenario.featureTitle)} ${path}</dd>`);
  } else if (path.length > 0) {
    kv.push(`<dt>Feature</dt><dd>${path}</dd>`);
  } else {
    kv.push("<dt>Feature</dt><dd>ad-hoc (no feature file)</dd>");
  }
  if (scenario.rule !== null) kv.push(`<dt>Rule</dt><dd>${escapeHtml(scenario.rule)}</dd>`);
  // Two rows as well as the badge: triaging "did the SUT fail or did the
  // harness?" needs each axis stated on its own (ADR-003).
  kv.push(
    `<dt>Outcome</dt><dd>${escapeHtml(header.outcome)} <span class="subtle">(caller-asserted, ADR-003)</span></dd>`,
  );
  kv.push(
    `<dt>Session</dt><dd>${scenario.sessionStatus !== undefined ? escapeHtml(scenario.sessionStatus) : "no terminal event in the journal"}</dd>`,
  );
  if (scenario.devices !== undefined) {
    const chip = deviceChipOf(scenario.devices);
    const others = scenario.devices.comparison?.devices.filter(
      (d) => d !== scenario.devices?.device,
    );
    kv.push(
      `<dt>Device</dt><dd>${badge(chip.text, chip.kind)}${others !== undefined && others.length > 0 ? ` <span class="subtle">compared with ${escapeHtml(others.join(", "))}</span>` : ""}</dd>`,
    );
  }
  kv.push(...postureRows(model));
  lines.push(`<dl class="kv">${kv.join("")}</dl>`);
  lines.push("</header>");
  return lines.join("\n");
}

/**
 * One scenario as its own self-contained document, with the same properties
 * as {@link renderRunPageHtml}. The partial banner leads here too: a scenario
 * lifted out of an unfinished run is still a prefix.
 */
export function renderScenarioPageHtml(model: ScenarioPageModel): string {
  const name = model.scenario.model.header.scenarioName ?? model.scenario.scenarioInstanceId;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${REPORT_CSP_META}
<title>Attest run ${escapeHtml(model.runId)} · ${escapeHtml(name)}</title>
<style>${SCENARIO_INLINE_CSS}</style>
</head>
<body>
${model.partial !== undefined ? renderPartialBanner(model.partial) : ""}
${renderScenarioPageHeader(model)}
${renderScenarioRowBody(model.scenario)}
${renderFooter(model.version)}
</body>
</html>
`;
}
