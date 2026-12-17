/**
 * Maps the shared reducer's fold (ADR-007) to the scenario-view renderer's view
 * model. The live dashboard and the static report both render through this one
 * mapping.
 *
 * Isomorphic: bundled into the dashboard SPA, so no `node:*` import may enter
 * this file's transitive graph (tests/events/module-graph.test.ts). Evidence
 * bytes arrive through an injected {@link EvidenceContentResolver}; the live
 * SPA passes none.
 */

import { corpusInstanceId } from "../compiler/devices.js";
import { processSnapshotSchema } from "../contracts/cli-process.js";
import type { DeviceProfileName } from "../contracts/device-profile.js";
import type { DeviceComparison, RunDevices } from "../contracts/inventory.js";
import { evidenceDirOf } from "../devices/inventory.js";

import type { Diagnostic } from "../contracts/diagnostic.js";
import type {
  CheckResult,
  Operation,
  PulledEvidenceRef,
  RunScenarioResult,
  ScenarioOutcome,
  ScenarioSession,
} from "../contracts/report.js";
import type { RuntimeEnvelopeStatus } from "../contracts/runtime-envelope.js";
import {
  type RunFold,
  type ScenarioFold,
  operationsLlmRollup,
  scenarioLlmRollup,
} from "../events/reducer.js";
import {
  type ArtifactBundleViewModel,
  type AssertionCheckViewModel,
  type GherkinStepViewModel,
  type ScenarioHeaderViewModel,
  type ScenarioViewModel,
  type SubActionRowViewModel,
  type VerbCallViewModel,
  ansiToHtml,
  escapeHtml,
  fmtMs,
} from "./scenario-view.js";

export interface EvidenceContent {
  text?: string;
  /**
   * A URL an `<img>` can load. The static report gives the file's relative
   * `href`, never a `data:` URL: several panels name one capture, and each
   * embedded copy would add the file's size to the page again.
   */
  imageSrc?: string;
  /**
   * Relative, never absolute: the static report is written inside the run
   * directory and must survive being copied or zipped. Omitted when the
   * resolver has no addressable file.
   */
  href?: string;
  /** Qualifies what was inlined, for example "last 64 KB of 8.1 MB". */
  note?: string;
}

/**
 * Resolves a landed evidence ref's bytes. `path` is session-relative under
 * `…/<scenarioInstanceId>/<persona>/`. `kind` is the ref's declared kind, so a
 * resolver can ask {@link evidencePanelFor} before reading the file. Returns
 * `undefined` when the bytes are not available to this consumer.
 */
export type EvidenceContentResolver = (
  persona: string,
  path: string,
  kind: string,
) => EvidenceContent | undefined;

export interface ScenarioViewModelOptions {
  evidence?: EvidenceContentResolver;
  /**
   * Which session's id the header states. A gang scenario has several sessions
   * and the live dashboard addresses the body by session, so the page must
   * name the session it was opened from. Ignored when it names no session of
   * this scenario; the first session's id is the default.
   */
  sessionId?: string;
}

interface NormalizedStep {
  stepText: string;
  phase: "given" | "when" | "then";
  persona: string;
  /** Evidence folder differs from the persona when a journey seat ran the step (ADR-009 D9). */
  seat?: string;
  source: { l2File: string; kind: string };
  /** `running` exists only for an open step of a live fold. */
  status: "passed" | "failed" | "skipped" | "running";
  startedAt: string;
  durationMs?: number;
  operations: readonly Operation[];
}

interface NormalizedScenario {
  scenarioInstanceId: string;
  feature: string;
  scenario: string;
  personas: readonly string[];
  startedAt: string;
  sessions: readonly ScenarioSession[];
  steps: NormalizedStep[];
  pulled: readonly PulledEvidenceRef[];
  /**
   * Whether {@link pulled} is final. The pull is a teardown step, so until the
   * scenario finishes "not in `pulled`" means not yet pulled, not "did not
   * land".
   */
  evidencePullComplete: boolean;
  /** Absent while the scenario is still running. */
  outcome?: ScenarioOutcome;
  sessionStatus?: RuntimeEnvelopeStatus;
  diagnostics: readonly Diagnostic[];
  endedAt?: string;
  durationMs?: number;
}

function normalizeFoldScenario(scenario: ScenarioFold): NormalizedScenario {
  const normalized: NormalizedScenario = {
    scenarioInstanceId: scenario.scenarioInstanceId,
    feature: scenario.feature,
    scenario: scenario.scenario,
    personas: scenario.personas,
    startedAt: scenario.startedAt,
    sessions: scenario.sessions,
    pulled: scenario.pulledRefs,
    // `evidence-pulled` is emitted just before `scenario-finished`.
    evidencePullComplete: scenario.finished !== undefined,
    diagnostics: scenario.finished?.diagnostics ?? [],
    steps: scenario.steps.map((step) => ({
      stepText: step.stepText,
      phase: step.phase,
      persona: step.persona,
      ...(step.seat !== undefined ? { seat: step.seat } : {}),
      source: step.source,
      status: step.closed?.status ?? "running",
      startedAt: step.startedAt,
      ...(step.closed !== undefined ? { durationMs: step.closed.durationMs } : {}),
      operations: step.operations,
    })),
  };
  if (scenario.finished !== undefined) {
    normalized.outcome = scenario.finished.outcome;
    normalized.sessionStatus = scenario.finished.sessionStatus;
    normalized.endedAt = scenario.finished.ts;
    normalized.durationMs = Math.max(
      0,
      Date.parse(scenario.finished.ts) - Date.parse(scenario.startedAt),
    );
  }
  return normalized;
}

function normalizeReportScenario(result: RunScenarioResult): NormalizedScenario {
  const report = result.report;
  const endedAtMs = Date.parse(report.startedAt) + report.durationMs;
  return {
    scenarioInstanceId: result.scenarioInstanceId,
    feature: result.feature,
    scenario: report.scenario,
    personas: report.sessions.map((s) => s.persona),
    startedAt: report.startedAt,
    sessions: report.sessions,
    pulled: report.pulledEvidence,
    evidencePullComplete: true,
    diagnostics: report.diagnostics,
    outcome: report.outcome,
    sessionStatus: report.sessionStatus,
    endedAt: Number.isNaN(endedAtMs) ? report.startedAt : new Date(endedAtMs).toISOString(),
    durationMs: report.durationMs,
    steps: report.steps.map((step) => ({
      stepText: step.stepText,
      phase: step.phase,
      persona: step.persona,
      ...(step.seat !== undefined ? { seat: step.seat } : {}),
      source: step.source,
      status: step.status,
      startedAt: step.startedAt,
      durationMs: step.durationMs,
      operations: step.operations,
    })),
  };
}

/** Returns `undefined` when the fold holds no such instance. */
export function scenarioViewModelFromFold(
  fold: RunFold,
  scenarioInstanceId: string,
  opts: ScenarioViewModelOptions = {},
): ScenarioViewModel | undefined {
  const scenario = fold.scenarios.find((s) => s.scenarioInstanceId === scenarioInstanceId);
  if (scenario === undefined) return undefined;
  return buildScenarioViewModel(normalizeFoldScenario(scenario), opts);
}

export function scenarioViewModelFromReport(
  result: RunScenarioResult,
  opts: ScenarioViewModelOptions = {},
): ScenarioViewModel {
  return buildScenarioViewModel(normalizeReportScenario(result), opts);
}

export function scenarioInstanceIdForSession(fold: RunFold, sessionId: string): string | undefined {
  return fold.scenarios.find((s) => s.sessions.some((m) => m.sessionId === sessionId))
    ?.scenarioInstanceId;
}

/** Zeros when the fold has not seen the session. */
export interface SessionRowStats {
  operationCount: number;
  llm: {
    costUsd: number;
    verbCallCount: number;
    /** The metered subset: the cache-hit denominator. */
    meteredCallCount: number;
    llmCallCount: number;
  };
}

export function sessionRowStats(fold: RunFold, sessionId: string): SessionRowStats {
  const scenario = fold.scenarios.find((s) => s.sessions.some((m) => m.sessionId === sessionId));
  const persona = scenario?.sessions.find((m) => m.sessionId === sessionId)?.persona;
  if (scenario === undefined || persona === undefined) {
    return {
      operationCount: 0,
      llm: { costUsd: 0, verbCallCount: 0, meteredCallCount: 0, llmCallCount: 0 },
    };
  }
  const operations = scenario.steps
    .filter((step) => step.persona === persona)
    .flatMap((step) => step.operations);
  // The same rollup the report uses, so the two cannot disagree.
  const llm = operationsLlmRollup(operations);
  return { operationCount: operations.length, llm };
}

/**
 * Run-level diagnostics charge no scenario, so no scenario body would show
 * them. Empty string when there are none.
 */
function diagnosticAlertClass(severity: Diagnostic["severity"]): string {
  // Reserve bare `.alert` (red) for errors so informational notes like
  // substrate version never look like failures on a passing scenario.
  if (severity === "info") return "alert alert-info";
  if (severity === "warning") return "alert alert-warn";
  return "alert";
}

export function renderRunDiagnosticsHtml(diagnostics: readonly Diagnostic[]): string {
  if (diagnostics.length === 0) return "";
  const blocks = diagnostics.map((d) => {
    const note =
      d.code === "attest.runner.journal-write-failed"
        ? `<p class="no-artifact">The on-disk journal is a strict prefix of this run — a journal or SSE replay may end early. run-report.json is the complete record.</p>`
        : "";
    return `<div class="${diagnosticAlertClass(d.severity)}"><span class="l">Run diagnostic · ${escapeHtml(d.severity)} · ${escapeHtml(d.code)}</span>${escapeHtml(d.message)}${note}</div>`;
  });
  return `<div class="run-diagnostics">${blocks.join("\n")}</div>`;
}

/**
 * Separate from the failure headline because a scenario can pass and still
 * carry diagnostics (a failed evidence pull, an unreaped substrate).
 */
export function renderScenarioDiagnosticsHtml(diagnostics: readonly Diagnostic[]): string {
  if (diagnostics.length === 0) return "";
  const blocks = diagnostics.map(
    (d) =>
      `<div class="${diagnosticAlertClass(d.severity)}"><span class="l">Scenario diagnostic · ${escapeHtml(d.severity)} · ${escapeHtml(d.code)}</span>${escapeHtml(d.message)}</div>`,
  );
  return `<div class="scenario-diagnostics">${blocks.join("\n")}</div>`;
}

/** `[]` while the scenario is still running. */
export function scenarioDiagnosticsFromFold(
  fold: RunFold,
  scenarioInstanceId: string,
): readonly Diagnostic[] {
  const scenario = fold.scenarios.find((s) => s.scenarioInstanceId === scenarioInstanceId);
  return scenario?.finished?.diagnostics ?? [];
}

/** Mirrors SESSION_NETWORK_LOG_PATH in src/executors/web.ts, which the SPA
 *  bundle cannot import. */
const NETWORK_LOG_SUFFIX = "network.jsonl";

/** Mirrors `SUBPROC_LOG_SUBDIR` in src/runtime/subproc.ts, which the SPA bundle
 *  cannot import. */
const SUBPROC_LOG_PREFIX = "subproc/";

export type EvidencePanel =
  | "screenshot"
  | "terminal-screen"
  | "console"
  | "web-network"
  | "dom"
  | "subproc";

/**
 * The single source of the routing rule, or `undefined` when the renderer has
 * no panel for the ref. Evidence kinds are an open slug, so an unknown kind is
 * an ordinary case. The static report build asks this before reading bytes, so
 * it never inlines a file no panel would draw.
 */
export function evidencePanelFor(kind: string, path: string): EvidencePanel | undefined {
  if (kind === "screenshot") return "screenshot";
  if (kind === "terminal-screen") return "terminal-screen";
  if (kind === "console") return "console";
  // The ambient network log is recognized by filename: no ref declares its kind.
  if (kind === "web-network" || path.endsWith(NETWORK_LOG_SUFFIX)) return "web-network";
  // `dom` is the kind the ref declares; `web-dom` is the kind the daemon's
  // artifact channel stamps on the same file.
  if (kind === "dom" || kind === "web-dom") return "dom";
  // Also routed by path: the cli executor declares no evidence, so a transcript
  // reaches a report only through the pull, with no declared kind.
  if (
    kind === "subproc" ||
    kind === "subproc-log" ||
    (path.startsWith(SUBPROC_LOG_PREFIX) && (path.endsWith(".log") || path.endsWith(".json")))
  ) {
    return "subproc";
  }
  return undefined;
}

/**
 * A record kind the guest never writes. A consumer that embedded only part of
 * a network capture adds it so the panel states the bound of the ladder.
 */
export const NETWORK_ELIDED_KIND = "report-elided";

/**
 * Marker records (`truncated`, `unavailable`, `coverage`,
 * {@link NETWORK_ELIDED_KIND}) render as explicit rows and are never dropped:
 * a ladder with no stated bound reads as the whole traffic.
 *
 * Cell order is the column mapping: the `.netlog .req` grid binds its tracks
 * by DOM position, so every row emits `.m`, `.s`, `.u`, `.t` in that order.
 */
export function buildNetworkLogHtml(jsonlText: string): string {
  const rows: string[] = [];
  const unparseable: string[] = [];
  for (const line of jsonlText.split("\n")) {
    if (line.trim().length === 0) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      unparseable.push(line);
      continue;
    }
    const kind = record.kind;
    if (kind === "truncated") {
      const dropped = record.dropped;
      const cap = record.cap;
      rows.push(
        `<div class="req truncated"><span class="m">⚠</span><span class="s"></span><span class="u">truncated: ${escapeHtml(String(dropped))} request(s) evicted beyond the ${escapeHtml(String(cap))}-request cap — earlier traffic is not in this log</span><span class="t"></span></div>`,
      );
      continue;
    }
    if (kind === "unavailable") {
      rows.push(
        `<div class="req unavailable"><span class="m">⚠</span><span class="s"></span><span class="u">capture unavailable: ${escapeHtml(String(record.note ?? ""))}</span><span class="t"></span></div>`,
      );
      continue;
    }
    if (kind === "coverage") {
      rows.push(
        `<div class="req coverage"><span class="m">ℹ</span><span class="s"></span><span class="u">coverage: ${escapeHtml(String(record.note ?? ""))}</span><span class="t"></span></div>`,
      );
      continue;
    }
    if (kind === NETWORK_ELIDED_KIND) {
      rows.push(
        `<div class="req elided"><span class="m">⋯</span><span class="s"></span><span class="u">elided: ${escapeHtml(String(record.note ?? ""))}</span><span class="t"></span></div>`,
      );
      continue;
    }
    const method = typeof record.method === "string" ? record.method : "—";
    const url = typeof record.url === "string" ? record.url : "";
    const status = typeof record.status === "number" ? record.status : undefined;
    const failed = record.failed === true;
    const outcome = record.outcome;
    const duration =
      typeof record.durationMs === "number" ? `${Math.round(record.durationMs)}ms` : "";
    const sClass =
      status === undefined ? "s" : status >= 500 ? "s s5" : status >= 400 ? "s s4" : "s s2";
    const statusText =
      status !== undefined
        ? String(status)
        : failed
          ? `✗ ${typeof record.errorText === "string" ? record.errorText : "failed"}`
          : outcome === "pending"
            ? "…"
            : "";
    const target =
      typeof record.target === "string"
        ? `<span class="subtle">[${escapeHtml(record.target)}]</span> `
        : "";
    rows.push(
      `<div class="req"><span class="m">${escapeHtml(method)}</span><span class="${sClass}">${escapeHtml(statusText)}</span><span class="u">${target}${escapeHtml(url)}</span><span class="t">${escapeHtml(duration)}</span></div>`,
    );
  }
  if (unparseable.length > 0) {
    rows.push(`<pre>${escapeHtml(unparseable.join("\n"))}</pre>`);
  }
  return `<div class="netlog">${rows.join("")}</div>`;
}

/** Each line is `[iso-time] type url:line: text`. */
export function buildConsoleLogHtml(text: string): string {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const match = /^\[[^\]]*\]\s+(\w+)(.*)$/.exec(line);
    const level = match?.[1] ?? "";
    const cls =
      level === "error" ? " error" : level === "warning" || level === "warn" ? " warn" : "";
    const body = match === null ? line : (match[2] ?? "").replace(/^:?\s*/, "");
    rows.push(
      `<div class="console-line${cls}"><span class="level">${escapeHtml(level.length > 0 ? level : "log")}</span>${escapeHtml(body)}</div>`,
    );
  }
  return rows.join("");
}

/**
 * Accepts a JSON process snapshot, or a log file as `writeLogFile` in
 * src/runtime/subproc.ts writes it: a `key: value` header, then a
 * `--- stdout ---` section, then a `--- stderr ---` section.
 *
 * The two streams are buffered separately with no timestamps, so the real
 * interleave cannot be reconstructed: stdout renders first, then a divider,
 * then stderr. Text that parses as neither shape renders escaped as is.
 */
export function buildSubprocLogHtml(text: string): string {
  if (text.trimStart().startsWith("{")) {
    try {
      const snapshot = processSnapshotSchema.parse(JSON.parse(text));
      const completion = snapshot.completion;
      const label =
        completion === null
          ? "Awaiting completion"
          : completion.signal
            ? `SIGNAL ${completion.signal}`
            : `EXIT ${completion.exitCode ?? "?"}`;
      const failed =
        completion !== null && (completion.exitCode !== 0 || completion.signal !== null);
      const output = [
        ansiToHtml(snapshot.stdout),
        snapshot.stderr ? `<span class="stderr">${ansiToHtml(snapshot.stderr)}</span>` : "",
      ]
        .filter(Boolean)
        .join('\n<span class="stream-divider">─── stderr ───</span>\n');
      return `<div class="subproc-list"><details class="subproc-entry${failed ? " fail" : ""}" open><summary><code>${escapeHtml(snapshot.tag || snapshot.command)}</code> <span class="badge ${completion === null ? "" : failed ? "fail" : "pass"}">${escapeHtml(label)}</span> <span>${escapeHtml(snapshot.operation)} · revision ${snapshot.revision}</span></summary><pre class="terminal"><span class="prompt">$</span> ${escapeHtml([snapshot.command, ...snapshot.args].join(" "))}\n${output}</pre></details></div>`;
    } catch {
      return `<pre class="terminal">${escapeHtml(text)}</pre>`;
    }
  }
  const header = new Map<string, string>();
  const stdout: string[] = [];
  const stderr: string[] = [];
  let section: "header" | "stdout" | "stderr" = "header";
  let sawStdoutMarker = false;
  for (const line of text.split("\n")) {
    if (line === "--- stdout ---") {
      section = "stdout";
      sawStdoutMarker = true;
      continue;
    }
    if (line === "--- stderr ---") {
      section = "stderr";
      continue;
    }
    if (section === "stdout") {
      stdout.push(line);
      continue;
    }
    if (section === "stderr") {
      stderr.push(line);
      continue;
    }
    const sep = line.indexOf(": ");
    if (sep > 0) header.set(line.slice(0, sep), line.slice(sep + 2));
  }
  // A tailed over-cap transcript arrives without its header and stdout marker.
  // Parsing it would swallow every line as a header line, so it renders as text.
  if (!sawStdoutMarker) return `<pre class="terminal">${escapeHtml(text)}</pre>`;

  const command = header.get("command") ?? "";
  const tag = header.get("tag");
  const exitCode = Number.parseInt(header.get("exit_code") ?? "", 10);
  const timedOut = header.get("timed_out") === "true";
  const durationMs = Number.parseInt(header.get("duration_ms") ?? "", 10);
  const failed = timedOut || !(exitCode === 0);
  const label = tag !== undefined && tag !== "(none)" ? tag : command.split(" ")[0] || "subproc";

  const parts: string[] = [];
  parts.push(`<span class="prompt">$</span> <span class="cmd">${escapeHtml(command)}</span>`);
  const outBody = stdout.join("\n").replace(/\s+$/u, "");
  const errBody = stderr.join("\n").replace(/\s+$/u, "");
  if (outBody.length > 0) parts.push(ansiToHtml(outBody));
  if (outBody.length > 0 && errBody.length > 0) {
    parts.push(`<span class="stream-divider">─── stderr ───</span>`);
  }
  if (errBody.length > 0) parts.push(`<span class="stderr">${ansiToHtml(errBody)}</span>`);
  // Always shown: the transcript is often the only place a `cli` verb's exit
  // code appears.
  const bits: string[] = [`exit ${Number.isNaN(exitCode) ? "?" : exitCode}`];
  if (!Number.isNaN(durationMs)) bits.push(fmtMs(durationMs));
  if (timedOut) bits.push("timed out");
  parts.push(
    `<span class="exit-line${failed ? " fail" : ""}">[${escapeHtml(bits.join(" · "))}]</span>`,
  );

  const badgeText = timedOut ? "TIMEOUT" : `EXIT ${Number.isNaN(exitCode) ? "?" : exitCode}`;
  const open = failed ? " open" : "";
  return `<div class="subproc-list"><details class="subproc-entry${failed ? " fail" : ""}"${open}>
  <summary>
    <code>${escapeHtml(label)}</code>
    <span class="badge ${failed ? "fail" : "pass"}">${escapeHtml(badgeText)}</span>
    <span class="subproc-dur">${escapeHtml(Number.isNaN(durationMs) ? "" : fmtMs(durationMs))}</span>
  </summary>
  <pre class="terminal">${parts.join("\n")}</pre>
</details></div>`;
}

/**
 * Renders the snapshot as escaped source, never as live markup or in an
 * iframe. The capture is arbitrary third-party HTML and the report is opened
 * elsewhere: injected, a captured `<script>` or remote `<img>` could run and
 * phone home, and `<iframe sandbox srcdoc>` does not stop the beacon.
 */
export function buildDomSnapshotHtml(text: string): string {
  const lines = text.split("\n").length;
  return `<p class="subtle">Captured markup, shown as source (${lines} line${lines === 1 ? "" : "s"}) — the report never renders a captured page.</p><pre class="dom-source">${escapeHtml(text)}</pre>`;
}

/**
 * The rest-api executor declares no evidence and records its hops in an INFO
 * diagnostic, rendered here as the same rows {@link buildNetworkLogHtml}
 * draws. Returns `undefined` when the diagnostic has no readable entries, so a
 * malformed detail does not render as "the call made no requests".
 */
export function buildRestLadderHtml(diagnostics: readonly Diagnostic[]): string | undefined {
  const ladder = diagnostics.find((d) => d.code === REST_LADDER_CODE);
  if (ladder === undefined) return undefined;
  const detail = ladder.detail as { entries?: unknown } | undefined;
  const entries = Array.isArray(detail?.entries) ? detail.entries : [];
  const rows: string[] = [];
  for (const [index, raw] of entries.entries()) {
    if (raw === null || typeof raw !== "object") continue;
    const hop = raw as Record<string, unknown>;
    const method = typeof hop.method === "string" ? hop.method : "—";
    const url = typeof hop.url === "string" ? hop.url : "";
    // Status 0 is the executor's "no response" sentinel for a hop that never
    // completed.
    const status = typeof hop.status === "number" && hop.status > 0 ? hop.status : undefined;
    const duration = typeof hop.durationMs === "number" ? `${Math.round(hop.durationMs)}ms` : "";
    const sClass =
      status === undefined ? "s" : status >= 500 ? "s s5" : status >= 400 ? "s s4" : "s s2";
    const statusText = status !== undefined ? String(status) : "✗ no response";
    rows.push(
      // Cell order is the column mapping (see buildNetworkLogHtml).
      `<div class="req"><span class="m">${escapeHtml(method)}</span><span class="${sClass}">${escapeHtml(statusText)}</span><span class="u"><span class="subtle">[hop ${index + 1}]</span> ${escapeHtml(url)}</span><span class="t">${escapeHtml(duration)}</span></div>`,
    );
  }
  if (rows.length === 0) return undefined;
  return `<div class="netlog">${rows.join("")}</div>`;
}

/** Mirrors the code in src/executors/rest.ts, which the SPA bundle cannot
 *  import. */
const REST_LADDER_CODE = "attest.rest.request-ladder";

/** Mirrors the code in src/executors/cli.ts, which the SPA bundle cannot
 *  import. */
const CLI_COMMAND_RESULT_CODE = "attest.cli.command-result";

/**
 * The invocation ordinal in `subproc/<iso-ts>-<6-digit ordinal>-<slug>.log`
 * (`logFilePath` in src/runtime/subproc.ts). `Z-` anchors the boundary: the
 * timestamp ends in `Z` and the slug is lowercased, so no `Z` precedes the
 * ordinal.
 */
function subprocPathOrdinal(path: string): number | undefined {
  if (!path.startsWith(SUBPROC_LOG_PREFIX) || !path.endsWith(".log")) return undefined;
  const match = /Z-(\d{6})-/.exec(path);
  const digits = match?.[1];
  return digits === undefined ? undefined : Number.parseInt(digits, 10);
}

/**
 * The pulled transcripts this operation claims. No EvidenceRef names them, so
 * they are joined by the invocation ordinal the cli executor's command-result
 * diagnostic carries and the runner stamps into the log filename. Ordinals are
 * session-scoped, so the match is keyed by persona too.
 */
function attributedSubprocPaths(
  op: Operation,
  persona: string,
  pulled: readonly PulledEvidenceRef[],
): string[] {
  const ordinals = new Set<number>();
  for (const d of op.diagnostics) {
    if (d.code !== CLI_COMMAND_RESULT_CODE) continue;
    const ordinal = (d.detail as { ordinal?: unknown } | undefined)?.ordinal;
    if (typeof ordinal === "number") ordinals.add(ordinal);
  }
  if (ordinals.size === 0) return [];
  const paths: string[] = [];
  for (const entry of pulled) {
    if (evidenceDirOf(entry) !== persona) continue;
    const ordinal = subprocPathOrdinal(entry.path);
    if (ordinal === undefined || !ordinals.has(ordinal)) continue;
    if (!paths.includes(entry.path)) paths.push(entry.path);
  }
  return paths;
}

/** The row states how the file was matched, because no EvidenceRef recorded
 *  it. */
function transcriptEvidenceRow(persona: string, path: string, content?: EvidenceContent): string {
  const name = `${escapeHtml(persona)}/${escapeHtml(path)}`;
  const where =
    content?.href !== undefined
      ? `<a href="${escapeHtml(content.href)}"><code>${name}</code></a>`
      : `<code>${name}</code>`;
  const note =
    content?.note !== undefined ? ` <span class="subtle">${escapeHtml(content.note)}</span>` : "";
  return `<li class="check pass"><span class="check-mark">✓</span><span class="check-body"><span class="check-desc"><code>subproc</code> command transcript — matched by invocation ordinal<span class="check-actual">→ ${where}${note}</span></span></span></li>`;
}

/**
 * Evidence is pulled at scenario teardown, so while a scenario runs a recorded
 * ref is `pending`, not a `gap`.
 */
type EvidenceLanding = "landed" | "pending" | "gap";

function evidenceRefRow(
  ref: Operation["evidence"][number],
  persona: string,
  landing: EvidenceLanding,
  content?: EvidenceContent,
): string {
  const label = ref.label !== undefined ? ` ${escapeHtml(ref.label)}` : "";
  const name = `${escapeHtml(persona)}/${escapeHtml(ref.path)}`;
  const where =
    landing === "landed" && content?.href !== undefined
      ? `<a href="${escapeHtml(content.href)}"><code>${name}</code></a>`
      : `<code>${name}</code>`;
  if (landing === "landed") {
    const note =
      content?.note !== undefined ? ` <span class="subtle">${escapeHtml(content.note)}</span>` : "";
    return `<li class="check pass"><span class="check-mark">✓</span><span class="check-body"><span class="check-desc"><code>${escapeHtml(ref.kind)}</code>${label}<span class="check-actual">→ ${where}${note}</span></span></span></li>`;
  }
  if (landing === "pending") {
    return `<li class="check pending"><span class="check-mark">…</span><span class="check-body"><span class="check-desc"><code>${escapeHtml(ref.kind)}</code>${label} — recorded; bytes are pulled into the run directory when the scenario ends<span class="check-actual">→ ${where}</span></span></span></li>`;
  }
  return `<li class="check fail"><span class="check-mark">✗</span><span class="check-body"><span class="check-desc"><code>${escapeHtml(ref.kind)}</code>${label} — recorded but did not land (no bytes were pulled for ${where}; see the scenario's <code>attest.runner.evidence-pull-failed</code> diagnostic)</span></span></li>`;
}

function checkViewModels(checks: readonly CheckResult[]): AssertionCheckViewModel[] {
  return checks.map((check) => {
    const vm: AssertionCheckViewModel = {
      // `expr: null` is the implicit completion gate; show the expression the
      // runner evaluated.
      expr: check.expr ?? 'status == "completed"',
      check: check.check,
      outcome: check.outcome === "passed" ? "pass" : "fail",
    };
    // `actual` is recorded on failure only. A failed check's `null` must
    // survive: it means the selector resolved to nothing.
    if (check.outcome === "failed") vm.actual = check.actual;
    return vm;
  });
}

function firstFailedCheck(operations: readonly Operation[]): CheckResult | undefined {
  for (const op of operations) {
    const failed = op.checks.find((c) => c.outcome === "failed");
    if (failed !== undefined) return failed;
  }
  return undefined;
}

function firstErrorDiagnostic(diagnostics: readonly Diagnostic[]): Diagnostic | undefined {
  return diagnostics.find((d) => d.severity === "error");
}

function operationBundle(
  op: Operation,
  seq: string,
  persona: string,
  pulled: readonly PulledEvidenceRef[],
  pullComplete: boolean,
  resolve: EvidenceContentResolver | undefined,
  /** Pre-sliced session network JSONL for this operation's time window, when the caller could produce one. */
  networkSlice?: string,
): ArtifactBundleViewModel | undefined {
  const ladderHtml = buildRestLadderHtml(op.diagnostics);
  const transcripts = attributedSubprocPaths(op, persona, pulled);
  // Already substituted and redacted at the producer.
  const paramsJson = op.body === undefined ? undefined : JSON.stringify(op.body, null, 2);
  const subActionRecords = op.envelope?.subActions ?? [];
  if (
    op.evidence.length === 0 &&
    ladderHtml === undefined &&
    transcripts.length === 0 &&
    paramsJson === undefined &&
    subActionRecords.length === 0 &&
    networkSlice === undefined
  ) {
    return undefined;
  }
  const landingOf = (path: string): EvidenceLanding =>
    pulled.some((p) => evidenceDirOf(p) === persona && p.path === path)
      ? "landed"
      : pullComplete
        ? "gap"
        : "pending";
  // Resolved once per ref and reused by the panels and the ref list: a resolver
  // may read bytes off disk. Keyed by kind and path because the resolver's
  // answer depends on both.
  const cacheKey = (ref: Operation["evidence"][number]): string => `${ref.kind} ${ref.path}`;
  const resolved = new Map<string, EvidenceContent | undefined>();
  for (const ref of op.evidence) {
    // Only landed bytes are resolvable.
    if (landingOf(ref.path) !== "landed") continue;
    const key = cacheKey(ref);
    if (!resolved.has(key)) resolved.set(key, resolve?.(persona, ref.path, ref.kind));
  }
  const bundle: ArtifactBundleViewModel = {
    seq,
    kind: "",
    module: op.call.module,
    verb: op.call.verb,
    fileCount: op.evidence.length + transcripts.length,
  };
  if (op.envelope?.verbTitle !== undefined) bundle.displayName = op.envelope.verbTitle;
  if (paramsJson !== undefined) bundle.paramsJson = paramsJson;
  const transcriptRows: string[] = [];
  for (const path of transcripts) {
    // Kind "": no ref declared one. The resolver and the panel route
    // `subproc/*.log` by path.
    const content = resolve?.(persona, path, "");
    transcriptRows.push(transcriptEvidenceRow(persona, path, content));
    if (content?.text !== undefined) {
      bundle.subprocHtml = (bundle.subprocHtml ?? "") + buildSubprocLogHtml(content.text);
    }
  }
  // Refs that a sub-action row renders are left out of this list so no file
  // shows twice.
  const claimedPaths = new Set(subActionRecords.flatMap((r) => r.evidence.map((e) => e.path)));
  const unclaimed = op.evidence.filter((ref) => !claimedPaths.has(ref.path));
  if (unclaimed.length + transcriptRows.length > 0) {
    bundle.evidenceHtml = `<ul class="checks evidence-refs">${unclaimed
      .map((ref) => evidenceRefRow(ref, persona, landingOf(ref.path), resolved.get(cacheKey(ref))))
      .join("")}${transcriptRows.join("")}</ul>`;
  }
  if (ladderHtml !== undefined) bundle.networkHtml = ladderHtml;
  const renderedProcessPaths = new Set<string>();
  for (const ref of op.evidence) {
    if (landingOf(ref.path) !== "landed") continue;
    const content = resolved.get(cacheKey(ref));
    const panel = evidencePanelFor(ref.kind, ref.path);
    if (panel === "screenshot" && bundle.screenshotSrc === undefined) {
      if (content?.imageSrc !== undefined) {
        bundle.screenshotSrc = content.imageSrc;
        // An earlier screenshot ref may have left its "not shown" note; this
        // ref supplies the bytes, so clear it.
        bundle.screenshotFilename = undefined;
        bundle.screenshotNote = undefined;
      } else if (bundle.screenshotFilename === undefined) {
        // Landed but not drawn by this consumer: name the file and say why.
        bundle.screenshotFilename = `${persona}/${ref.path}`;
        const why = screenshotOmissionNote(content, resolve !== undefined);
        if (why !== undefined) bundle.screenshotNote = why;
      }
    } else if (panel === "terminal-screen" && bundle.tuiScreen === undefined) {
      if (content?.text !== undefined) bundle.tuiScreen = content.text;
    } else if (panel === "console" && bundle.consoleHtml === undefined) {
      if (content?.text !== undefined) bundle.consoleHtml = buildConsoleLogHtml(content.text);
    } else if (panel === "web-network" && bundle.networkHtml === undefined) {
      if (content?.text !== undefined) bundle.networkHtml = buildNetworkLogHtml(content.text);
    } else if (panel === "dom" && bundle.domHtml === undefined) {
      if (content?.text !== undefined) bundle.domHtml = buildDomSnapshotHtml(content.text);
    } else if (panel === "subproc" && !renderedProcessPaths.has(ref.path)) {
      renderedProcessPaths.add(ref.path);
      if (content?.text !== undefined)
        bundle.subprocHtml = (bundle.subprocHtml ?? "") + buildSubprocLogHtml(content.text);
    }
  }
  // Each sub-action row draws its own screenshots, so a multi-action verb is
  // not limited to the bundle's single top screenshot.
  if (subActionRecords.length > 0) {
    bundle.subActions = subActionRecords.map((r) => {
      const row: SubActionRowViewModel = {
        label: r.label,
        surface: r.executor,
        status: r.status === "completed" ? "ok" : r.status === "timeout" ? "timeout" : "error",
        durationMs: r.durationMs,
      };
      // "bypass" means no cache decision was made, so no HIT/MISS chip.
      if (r.cacheStatus !== null && r.cacheStatus !== "bypass") {
        row.cacheStatus = r.cacheStatus.toUpperCase();
      }
      if (r.failureMessage !== null) row.failureMessage = r.failureMessage;
      if (r.llm !== null) {
        row.prompt = r.llm.prompt;
        if (r.llm.provider !== undefined) row.llmProvider = r.llm.provider;
        if (r.llm.model !== undefined) row.llmModel = r.llm.model;
        if (r.llm.actionDescription !== null) row.actionDescription = r.llm.actionDescription;
        if (r.llm.actions.length > 0) {
          row.operation = r.llm.actions
            .map((a) => `${a.method}(${a.arguments.map((x) => JSON.stringify(x)).join(", ")})`)
            .join(" · ");
          const selectors = [
            ...new Set(r.llm.actions.map((a) => a.selector).filter((s): s is string => s !== null)),
          ];
          if (selectors.length > 0) row.selectors = selectors;
        }
      }
      // A landed screenshot is drawn here; every other ref becomes a file line
      // carrying its landed/pending/gap state.
      const shots: NonNullable<SubActionRowViewModel["shots"]> = [];
      const files: NonNullable<SubActionRowViewModel["files"]> = [];
      const seenRefs = new Set<string>();
      for (const ref of r.evidence) {
        if (seenRefs.has(ref.path)) continue;
        seenRefs.add(ref.path);
        const name = `${persona}/${ref.path}`;
        const landing = landingOf(ref.path);
        // Resolved on demand: this row must not depend on the operation-level
        // pass having cached every sub-action ref.
        let content: EvidenceContent | undefined;
        if (landing === "landed") {
          const key = cacheKey(ref);
          if (!resolved.has(key)) resolved.set(key, resolve?.(persona, ref.path, ref.kind));
          content = resolved.get(key);
        }
        if (
          landing === "landed" &&
          evidencePanelFor(ref.kind, ref.path) === "subproc" &&
          content?.text !== undefined
        ) {
          row.transcriptHtml = (row.transcriptHtml ?? "") + buildSubprocLogHtml(content.text);
        }
        if (
          landing === "landed" &&
          evidencePanelFor(ref.kind, ref.path) === "screenshot" &&
          content?.imageSrc !== undefined
        ) {
          shots.push({
            src: content.imageSrc,
            name,
            ...(content.href !== undefined ? { href: content.href } : {}),
            ...(content.note !== undefined ? { note: content.note } : {}),
          });
        } else {
          files.push({
            kind: ref.kind,
            name,
            state: landing,
            ...(content?.href !== undefined ? { href: content.href } : {}),
            ...(content?.note !== undefined ? { note: content.note } : {}),
          });
        }
      }
      if (shots.length > 0) row.shots = shots;
      if (files.length > 0) row.files = files;
      return row;
    });
  }
  // The rest ladder and per-action network refs take precedence over the
  // session slice.
  if (bundle.networkHtml === undefined && networkSlice !== undefined) {
    bundle.networkHtml = buildNetworkLogHtml(networkSlice);
  }
  return bundle;
}

/** Mirrors the web executor's dispatch-diagnostic code, which the SPA bundle
 *  cannot import. */
const WEB_DISPATCH_CODE = "attest.web.dispatch";

function drovePageTraffic(op: Operation): boolean {
  return (
    (op.envelope?.diagnostics ?? []).some((d) => d.code === WEB_DISPATCH_CODE) ||
    (op.envelope?.subActions ?? []).some((r) => r.executor === "web")
  );
}

/**
 * Slices one persona's session-scoped network capture into an operation's
 * time window. Each slice opens with a {@link NETWORK_ELIDED_KIND} row stating
 * its bound. Marker records describe the whole session and are not repeated
 * into slices.
 */
function createSessionNetworkSlicer(
  pulled: readonly PulledEvidenceRef[],
  resolve: EvidenceContentResolver | undefined,
): (persona: string, startMs: number, endMs: number) => string | undefined {
  const cache = new Map<string, { ts: number; line: string }[] | undefined>();
  const linesFor = (persona: string): { ts: number; line: string }[] | undefined => {
    if (!cache.has(persona)) {
      const entry = pulled.find(
        (p) => evidenceDirOf(p) === persona && p.path.endsWith(NETWORK_LOG_SUFFIX),
      );
      let parsed: { ts: number; line: string }[] | undefined;
      const content =
        entry === undefined ? undefined : resolve?.(persona, entry.path, "web-network");
      if (content?.text !== undefined) {
        parsed = [];
        for (const line of content.text.split("\n")) {
          if (line.trim().length === 0) continue;
          try {
            const record = JSON.parse(line) as Record<string, unknown>;
            if (typeof record.kind === "string") continue; // session-scoped marker
            const ts = typeof record.ts === "string" ? Date.parse(record.ts) : Number.NaN;
            if (!Number.isNaN(ts)) parsed.push({ ts, line });
          } catch {
            // An unparseable line cannot be attributed to a window.
          }
        }
      }
      cache.set(persona, parsed);
    }
    return cache.get(persona);
  };
  return (persona, startMs, endMs) => {
    const lines = linesFor(persona);
    if (lines === undefined) return undefined;
    const hits = lines.filter((l) => l.ts >= startMs && l.ts <= endMs);
    if (hits.length === 0) return undefined;
    const bound = JSON.stringify({
      kind: NETWORK_ELIDED_KIND,
      note: `requests that started during this operation (${hits.length} of ${lines.length} in the session log); the session capture bundle holds the whole log`,
    });
    return [bound, ...hits.map((h) => h.line)].join("\n");
  };
}

/**
 * Why a landed screenshot is named and not shown:
 *  - the resolver declined to inline it and its note says why;
 *  - a resolver was consulted and found nothing readable at the path;
 *  - no resolver exists (the live dashboard reads no files).
 */
function screenshotOmissionNote(
  content: EvidenceContent | undefined,
  resolverConsulted: boolean,
): string | undefined {
  if (content?.note !== undefined) return content.note;
  if (!resolverConsulted) return "this view reads no files from disk";
  if (content === undefined) return "its bytes could not be read from the run directory";
  return undefined;
}

/**
 * A landed artifact that no recorded EvidenceRef names. `pulled` is not a
 * subset of the operations' refs: the session's ambient `web/network.jsonl`
 * and the cli executor's subprocess transcripts are pulled without a ref.
 */
function ambientEvidenceRow(persona: string, path: string, content?: EvidenceContent): string {
  const name = `${escapeHtml(persona)}/${escapeHtml(path)}`;
  const where =
    content?.href !== undefined
      ? `<a href="${escapeHtml(content.href)}"><code>${name}</code></a>`
      : `<code>${name}</code>`;
  const note =
    content?.note !== undefined ? ` <span class="subtle">${escapeHtml(content.note)}</span>` : "";
  return `<li class="check pass"><span class="check-mark">✓</span><span class="check-body"><span class="check-desc">landed with the session — recorded by no operation<span class="check-actual">→ ${where}${note}</span></span></span></li>`;
}

/**
 * The kind to ask a resolver for when no ref declared one. Only the ambient
 * network capture is classifiable from its path; everything else keeps an
 * empty kind, and {@link evidencePanelFor} still routes transcripts by path.
 */
function ambientKind(path: string): string {
  return path.endsWith(NETWORK_LOG_SUFFIX) ? "web-network" : "";
}

/** One standalone bundle per persona of landed artifacts no operation named. */
function ambientBundles(
  scenario: NormalizedScenario,
  resolve: EvidenceContentResolver | undefined,
): ArtifactBundleViewModel[] {
  const key = (persona: string, path: string): string => `${persona} ${path}`;
  const recorded = new Set<string>();
  for (const step of scenario.steps) {
    for (const op of step.operations) {
      for (const ref of op.evidence) recorded.add(key(evidenceDirOf(step), ref.path));
      // Transcripts an operation claimed render under that operation.
      for (const path of attributedSubprocPaths(op, evidenceDirOf(step), scenario.pulled)) {
        recorded.add(key(evidenceDirOf(step), path));
      }
    }
  }
  const byPersona = new Map<string, string[]>();
  for (const entry of scenario.pulled) {
    const dir = evidenceDirOf(entry);
    if (recorded.has(key(dir, entry.path))) continue;
    const paths = byPersona.get(dir) ?? [];
    if (!paths.includes(entry.path)) paths.push(entry.path);
    byPersona.set(dir, paths);
  }

  const bundles: ArtifactBundleViewModel[] = [];
  for (const [persona, paths] of byPersona) {
    const bundle: ArtifactBundleViewModel = {
      seq: "—",
      kind: "session capture",
      label: persona,
      fileCount: paths.length,
    };
    const rows: string[] = [];
    for (const path of paths) {
      const kind = ambientKind(path);
      const content = resolve?.(persona, path, kind);
      rows.push(ambientEvidenceRow(persona, path, content));
      if (content?.text === undefined) continue;
      const panel = evidencePanelFor(kind, path);
      if (panel === "web-network" && bundle.networkHtml === undefined) {
        bundle.networkHtml = buildNetworkLogHtml(content.text);
      } else if (panel === "console" && bundle.consoleHtml === undefined) {
        bundle.consoleHtml = buildConsoleLogHtml(content.text);
      } else if (panel === "terminal-screen" && bundle.tuiScreen === undefined) {
        bundle.tuiScreen = content.text;
      } else if (panel === "subproc") {
        // Concatenated: every transcript is its own `<details>` row.
        bundle.subprocHtml = (bundle.subprocHtml ?? "") + buildSubprocLogHtml(content.text);
      } else if (panel === "dom" && bundle.domHtml === undefined) {
        bundle.domHtml = buildDomSnapshotHtml(content.text);
      }
    }
    bundle.evidenceHtml = `<ul class="checks evidence-refs">${rows.join("")}</ul>`;
    bundles.push(bundle);
  }
  return bundles;
}

function buildScenarioViewModel(
  scenario: NormalizedScenario,
  opts: ScenarioViewModelOptions,
): ScenarioViewModel {
  const rollup = scenarioLlmRollup(scenario);

  // Falling through to `sessions[0]` would state the first persona's session
  // id on every member's page of a gang.
  const routedSession = scenario.sessions.find((s) => s.sessionId === opts.sessionId)?.sessionId;

  const header: ScenarioHeaderViewModel = {
    sessionId: routedSession ?? scenario.sessions[0]?.sessionId ?? scenario.scenarioInstanceId,
    scenarioName: scenario.scenario,
    feature: scenario.feature,
    status:
      scenario.outcome === undefined
        ? "active"
        : scenario.sessionStatus === "completed"
          ? "ended"
          : "failed",
    outcome: scenario.outcome ?? "unknown",
    createdAt: scenario.startedAt,
    llmTotals: {
      costUsd: rollup.costUsd,
      verbCallCount: rollup.verbCallCount,
      meteredCallCount: rollup.meteredCallCount,
      llmCallCount: rollup.llmCallCount,
    },
  };
  if (scenario.endedAt !== undefined) header.endedAt = scenario.endedAt;
  if (scenario.durationMs !== undefined) header.durationMs = scenario.durationMs;
  if (scenario.sessions.length > 1) {
    header.personaMap = scenario.sessions.map((s) => [s.persona, s.sessionId] as const);
  }
  const releases = [
    ...new Set(
      scenario.sessions
        .map((s) => s.baseRelease)
        .filter((r): r is string => r !== null && r.length > 0),
    ),
  ];
  if (releases.length > 0) header.baseReleases = releases.join(" · ");

  // An error-severity scenario diagnostic wins; otherwise the first failed
  // check. Gated on the badge saying FAILED because the runner stamps
  // `attest.runner.substrate-unreaped` (error severity) on passing scenarios
  // too. A gang that never booted finishes `unknown` with a failed session
  // status and keeps its headline.
  const badgeSaysFailed =
    header.outcome === "failed" || (header.outcome === "unknown" && header.status === "failed");
  if (badgeSaysFailed) {
    const errorDiag = firstErrorDiagnostic(scenario.diagnostics);
    if (errorDiag !== undefined) {
      header.failureReason = errorDiag.message;
    } else if (scenario.outcome === "failed") {
      const failed = firstFailedCheck(scenario.steps.flatMap((s) => [...s.operations]));
      if (failed !== undefined) header.failureReason = failed.check;
    }
  }

  let verbSeq = 0;
  const allVerbCalls: VerbCallViewModel[] = [];
  const sliceNetwork = createSessionNetworkSlicer(scenario.pulled, opts.evidence);
  const gherkinSteps: GherkinStepViewModel[] = scenario.steps.map((step) => {
    const verbCalls: VerbCallViewModel[] = step.operations.map((op) => {
      verbSeq += 1;
      const seq = String(verbSeq).padStart(3, "0");
      const vm: VerbCallViewModel = {
        seq,
        ts: op.envelope?.timing.startedAt ?? step.startedAt,
        method: op.call.surface,
        path: `${op.call.module}/${op.call.verb}`,
        status: op.status,
        durationMs: op.durationMs,
      };
      const timing = op.envelope?.timing;
      const networkSlice =
        timing !== undefined && drovePageTraffic(op)
          ? sliceNetwork(
              evidenceDirOf(step),
              Date.parse(timing.startedAt),
              Date.parse(timing.startedAt) + timing.durationMs,
            )
          : undefined;
      const bundle = operationBundle(
        op,
        seq,
        evidenceDirOf(step),
        scenario.pulled,
        scenario.evidencePullComplete,
        opts.evidence,
        networkSlice,
      );
      if (bundle !== undefined) vm.bundle = bundle;
      if (op.checks.length > 0) vm.checks = checkViewModels(op.checks);
      return vm;
    });
    allVerbCalls.push(...verbCalls);

    const stepVm: GherkinStepViewModel = {
      stepText: step.stepText,
      phase: step.phase,
      status:
        step.status === "passed"
          ? "pass"
          : step.status === "failed"
            ? "fail"
            : step.status === "skipped"
              ? "skipped"
              : "running",
      verbCalls,
      bundles: [],
      persona: step.persona,
      source: { l2File: step.source.l2File, variant: step.source.kind },
    };
    if (step.durationMs !== undefined) stepVm.durationMs = step.durationMs;
    if (step.status === "failed") {
      const failedOp = step.operations.find((op) => op.status === "failed");
      const failedCheck = failedOp?.checks.find((c) => c.outcome === "failed");
      const opDiag =
        failedOp === undefined ? undefined : firstErrorDiagnostic(failedOp.diagnostics);
      const reason = failedCheck?.check ?? opDiag?.message;
      if (reason !== undefined) stepVm.reason = reason;
      // The raw envelope the failing assertion evaluated against.
      if (failedOp?.envelope !== undefined) stepVm.envelope = failedOp.envelope;
    }
    return stepVm;
  });

  return {
    header,
    gherkinSteps,
    orphanVerbCalls: [],
    orphanBundles: ambientBundles(scenario, opts.evidence),
    hasGherkin: gherkinSteps.length > 0,
    allVerbCalls,
  };
}

// ---------------------------------------------------------------------------
// Devices (ADR-009 D6): what the run page and a scenario page say about one
// instance's device. Pure: the report builder attaches it, the renderers print it.

export interface ScenarioDeviceView {
  device: DeviceProfileName;
  /** Absent when the run recorded no comparison for this scenario's group. */
  comparison?: DeviceComparison;
}

/** The comparison of the group this instance belongs to, if the run made one. */
export function scenarioDeviceView(
  devices: RunDevices | undefined,
  instance: { scenarioInstanceId: string; device?: DeviceProfileName | undefined },
): ScenarioDeviceView | undefined {
  if (instance.device === undefined) return undefined;
  const group = corpusInstanceId(instance.scenarioInstanceId, instance.device);
  const comparison = devices?.comparisons.find((c) => c.group === group);
  return { device: instance.device, ...(comparison !== undefined ? { comparison } : {}) };
}

export interface DeviceChip {
  text: string;
  kind: "pass" | "warn" | "muted";
  /** 1-based, for the step anchor. */
  stepNumber?: number;
}

/** A split is information, not a failure, so it is amber and never red. */
export function deviceChipOf(view: ScenarioDeviceView): DeviceChip {
  const partial = view.comparison?.partial === true ? " (partial)" : "";
  switch (view.comparison?.verdict) {
    case "uniform":
      return { text: `${view.device} · uniform${partial}`, kind: "pass" };
    case "splits": {
      const at = (view.comparison.splitAt ?? 0) + 1;
      return {
        text: `${view.device} · splits at step ${at}${partial}`,
        kind: "warn",
        stepNumber: at,
      };
    }
    default:
      return { text: `${view.device} · incomparable${partial}`, kind: "muted" };
  }
}

/**
 * Hangs each step's differences on its Gherkin row. Matched by ordinal and
 * checked against the step text: a model whose rows do not line up with the
 * report's steps (a journal-only fold) is left alone rather than mislabeled.
 */
export function attachDeviceDifferences(model: ScenarioViewModel, view: ScenarioDeviceView): void {
  for (const step of view.comparison?.steps ?? []) {
    const row = model.gherkinSteps[step.stepOrdinal];
    if (row !== undefined && row.stepText === step.stepText) row.deviceDifferences = step;
  }
}
