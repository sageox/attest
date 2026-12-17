// The scenario renderer and CSS shared by the static run report and the live
// dashboard's session view.
//
// Imported by the dashboard SPA, whose tsconfig has no `@types/node`: no
// `node:*` imports, no `Buffer`, no `fs`. Callers build the view model.
import type { DeviceComparison } from "../contracts/inventory.js";

export type ScenarioOutcome = "passed" | "failed" | "skipped" | "unknown";
export type ScenarioStatus =
  // Created and listed but still waiting for a SessionPool slot.
  | "pending"
  | "starting"
  | "active"
  | "ending"
  | "ended"
  | "failed";

export interface ScenarioHeaderViewModel {
  sessionId: string;
  /** Absent for sessions that ran outside a named scenario. */
  scenarioName?: string;
  /** For example "onboarding/registration". */
  feature?: string;
  /** Drives the headline badge when outcome is unknown. */
  status: ScenarioStatus;
  outcome: ScenarioOutcome;
  createdAt: string;
  endedAt?: string;
  /** Milliseconds. Undefined when still running. */
  durationMs?: number;
  llmTotals: {
    costUsd: number;
    verbCallCount: number;
    // The cache-hit denominator fmtLlmCacheHits divides by. Absent reads as
    // "nothing metered".
    meteredCallCount?: number;
    llmCallCount: number;
  };
  /** Shown as the failure callout when set. */
  failureReason?: string;
  relArtifactsDir?: string;
  /** Bake-time manifest (claude / agent-tui / tui-drive versions). */
  checkpointManifest?: Record<string, unknown>;
  /** The distinct baseRelease values of this scenario's sessions, pre-joined
   *  for display. */
  baseReleases?: string;
  /** Ordered `[persona, sessionId]` pairs. Present only for multi-persona
   *  scenarios (length > 1). */
  personaMap?: ReadonlyArray<readonly [persona: string, sessionId: string]>;
}

export type GherkinPhase = "given" | "when" | "then";
export type GherkinStatus = "pass" | "fail" | "blocked" | "skipped" | "running" | "pending";

export interface GherkinStepViewModel {
  stepText: string;
  phase: GherkinPhase;
  /** `running` and `pending` occur only in the live view. */
  status: GherkinStatus;
  /** Milliseconds. */
  durationMs?: number;
  reason?: string;
  /** Fallback: checks whose operation could not be matched to a verb-call row.
   *  Normally checks render on their `VerbCallViewModel`. */
  checks?: AssertionCheckViewModel[];
  verbCalls: VerbCallViewModel[];
  /** Standalone artifact bundles attributed to this step. */
  bundles: ArtifactBundleViewModel[];
  /** The L2 file that authored this step's spec, shown as a "via …" tag. */
  source?: { l2File: string; variant: string };
  /** The acting identity. Rendered as a `[persona]` prefix only when the
   *  scenario has more than one persona. */
  persona?: string;
  /** The raw response envelope the failing assertion evaluated against.
   *  Rendered on failed steps only, collapsed. */
  envelope?: unknown;
  /** What this step offered on one device and not on another (ADR-009 D6). */
  deviceDifferences?: DeviceComparison["steps"][number];
}

export interface AssertionCheckViewModel {
  /** The jq-subset expression, post-substitution. */
  expr: string;
  /** The author's description of what this assertion proves. */
  check?: string;
  outcome: "pass" | "fail";
  actual?: unknown;
}

/** Why a capture-state bundle exists: the failing assertion's identity. */
export interface CaptureFailureViewModel {
  reason?: string;
  expr?: string;
  check?: string;
  actual?: unknown;
  verb?: string;
  opIndex?: number;
  stepText?: string;
  phase?: string;
  l2File?: string;
}

export interface VerbCallViewModel {
  /** 1-based, 3-digit zero-padded index across the scenario. */
  seq: string;
  ts: string;
  method: string;
  path: string;
  /** HTTP status, or the operation's outcome label when there is no HTTP
   *  status. */
  status: number | "passed" | "failed" | "skipped";
  durationMs: number;
  bundle?: ArtifactBundleViewModel;
  checks?: AssertionCheckViewModel[];
}

/** Captured artifacts for one verb call or a standalone capture. The `*Html`
 *  fields are pre-rendered by the caller and embedded verbatim. */
export interface ArtifactBundleViewModel {
  seq: string;
  /** Drives the headline label; "" when unknown. */
  kind: string;
  module?: string;
  verb?: string;
  /** The verb's human-readable title. When present the row shows it instead of
   *  the raw `module/verb` path. */
  displayName?: string;
  url?: string;
  /** Already pretty-printed JSON. */
  argsJson?: string;
  label?: string;
  /** A URL the page can load the screenshot from. */
  screenshotSrc?: string;
  /** Where the screenshot is, when this consumer could not draw it. */
  screenshotFilename?: string;
  /** Why it was not drawn. Absent when nothing is known; the panel then names
   *  the file and claims no cause. */
  screenshotNote?: string;
  consoleHtml?: string;
  networkHtml?: string;
  errorsHtml?: string;
  subprocHtml?: string;
  /** The captured markup as escaped source, never injected into the page. */
  domHtml?: string;
  /** The landed / pending / not-landed evidence-ref list. */
  evidenceHtml?: string;
  /** The operation's recorded request body as pretty-printed JSON, already
   *  substituted and credential-redacted at the producer. */
  paramsJson?: string;
  /** Raw TUI screen capture; the renderer converts and escapes it. */
  tuiScreen?: string;
  fileCount: number;
  /** One row per action the verb dispatched, in order. */
  subActions?: SubActionRowViewModel[];
  /** Capture-state only: why the capture fired. */
  failure?: CaptureFailureViewModel;
}

export interface SubActionRowViewModel {
  /** Pre-rendered CLI transcripts for this dispatch. */
  transcriptHtml?: string;
  label: string;
  /** "web" | "cli" | "tui". */
  surface: string;
  status: "ok" | "error" | "timeout";
  durationMs: number;
  /** "HIT" | "MISS". */
  cacheStatus?: string;
  /** Redacted instruction. Its presence marks the row as LLM-driven. */
  prompt?: string;
  llmProvider?: string;
  llmModel?: string;
  /** The resolved concrete operation(s), argument-redacted and joined, for
   *  example `fill("%email%")`. */
  operation?: string;
  /** The executor's description of the concrete action it resolved the
   *  instruction to. */
  actionDescription?: string;
  /** The selector(s) or xpath the LLM resolved to and acted on. */
  selectors?: string[];
  /** Redacted. */
  failureMessage?: string;
  /** Data URLs. Fallback used only when `shots` is absent. */
  screenshotDataUrls?: string[];
  /** Fallback used only when `shots` is absent. */
  screenshotFilenames?: string[];
  /** Screenshots with their file link. Takes precedence over the two arrays
   *  above. */
  shots?: { src: string; name: string; href?: string; note?: string }[];
  /** This action's non-inlined evidence, one line each with its
   *  landed/pending/gap state. */
  files?: { kind: string; name: string; state: "landed" | "pending" | "gap"; href?: string; note?: string }[];
  httpMethod?: string;
  /** Request path with the query stripped, so no presigned signature shows. */
  httpPath?: string;
  /** 0 means a network fault or timeout. */
  httpStatus?: number;
  /** Response body size in bytes. */
  bytesIn?: number;
  /** Request body size in bytes. */
  bytesOut?: number;
}

export interface ScenarioViewModel {
  header: ScenarioHeaderViewModel;
  /** Empty when unknown. */
  gherkinSteps: GherkinStepViewModel[];
  /** Verb calls that mapped into no Gherkin step. */
  orphanVerbCalls: VerbCallViewModel[];
  /** Standalone artifact bundles outside any Gherkin step. */
  orphanBundles: ArtifactBundleViewModel[];
  /** When false, the flat verb-call list renders instead of the Gherkin nesting. */
  hasGherkin: boolean;
  /** All verb calls in dispatch order. */
  allVerbCalls: VerbCallViewModel[];
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPE_MAP[c]!);
}

/** Binary (1024) units. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ANSI to HTML for TUI screen captures. Handles the SGR subset agent-tui emits:
// reset, bold, italic, underline, reverse, 16-color, 256-color and truecolor
// foreground and background. Any other SGR code and all non-SGR CSI are
// dropped.
// VS Code's terminal defaults. Index order matches SGR 30-37 then 90-97.
const ANSI_16_COLORS: readonly string[] = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", // 30-33: black,red,green,yellow
  "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", // 34-37: blue,magenta,cyan,white
  "#666666", "#f14c4c", "#23d18b", "#f5f543", // 90-93: bright black/red/green/yellow
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff", // 94-97: bright blue/magenta/cyan/white
];

// Indices 16-231 are a 6×6×6 RGB cube; 232-255 are 24 grayscale steps.
let ansi256Palette: string[] | null = null;
function ansi256Color(index: number): string | null {
  if (index < 0 || index > 255) return null;
  if (index < 16) return ANSI_16_COLORS[index]!;
  if (ansi256Palette === null) {
    const cube = [0, 95, 135, 175, 215, 255];
    const palette: string[] = new Array(256);
    for (let i = 0; i < 16; i++) palette[i] = ANSI_16_COLORS[i]!;
    for (let i = 16; i < 232; i++) {
      const n = i - 16;
      const r = cube[Math.floor(n / 36)]!;
      const g = cube[Math.floor((n / 6) % 6)]!;
      const b = cube[n % 6]!;
      palette[i] = `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }
    for (let i = 232; i < 256; i++) {
      const v = 8 + (i - 232) * 10;
      palette[i] = `#${v.toString(16).padStart(2, "0").repeat(3)}`;
    }
    ansi256Palette = palette;
  }
  return ansi256Palette[index] ?? null;
}

interface SgrState {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  reverse: boolean;
}

function emptySgr(): SgrState {
  return {
    fg: null,
    bg: null,
    bold: false,
    italic: false,
    underline: false,
    reverse: false,
  };
}

function sgrIsClean(s: SgrState): boolean {
  return (
    s.fg === null &&
    s.bg === null &&
    !s.bold &&
    !s.italic &&
    !s.underline &&
    !s.reverse
  );
}

function sgrToStyle(s: SgrState): string {
  const parts: string[] = [];
  // Reverse video swaps fg and bg, with the tui-screen defaults standing in
  // for an unset channel.
  const fg = s.reverse ? s.bg ?? "#0b0b0e" : s.fg;
  const bg = s.reverse ? s.fg ?? "#e8e8ec" : s.bg;
  if (fg !== null) parts.push(`color:${fg}`);
  if (bg !== null) parts.push(`background:${bg}`);
  if (s.bold) parts.push("font-weight:600");
  if (s.italic) parts.push("font-style:italic");
  if (s.underline) parts.push("text-decoration:underline");
  return parts.join(";");
}

/** Multi-param codes (`38;5;N`, `48;2;R;G;B`) consume their trailing params. */
function applySgrParams(state: SgrState, params: number[]): void {
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p === 0) {
      const reset = emptySgr();
      Object.assign(state, reset);
    } else if (p === 1) state.bold = true;
    else if (p === 22) state.bold = false;
    else if (p === 3) state.italic = true;
    else if (p === 23) state.italic = false;
    else if (p === 4) state.underline = true;
    else if (p === 24) state.underline = false;
    else if (p === 7) state.reverse = true;
    else if (p === 27) state.reverse = false;
    else if (p >= 30 && p <= 37) state.fg = ANSI_16_COLORS[p - 30]!;
    else if (p === 39) state.fg = null;
    else if (p >= 40 && p <= 47) state.bg = ANSI_16_COLORS[p - 40]!;
    else if (p === 49) state.bg = null;
    else if (p >= 90 && p <= 97) state.fg = ANSI_16_COLORS[p - 90 + 8]!;
    else if (p >= 100 && p <= 107) state.bg = ANSI_16_COLORS[p - 100 + 8]!;
    else if (p === 38 || p === 48) {
      const channel = p === 38 ? "fg" : "bg";
      const mode = params[i + 1];
      if (mode === 5) {
        const idx = params[i + 2];
        if (typeof idx === "number") {
          const color = ansi256Color(idx);
          if (color !== null) state[channel] = color;
        }
        i += 2;
      } else if (mode === 2) {
        const r = params[i + 2];
        const g = params[i + 3];
        const b = params[i + 4];
        if (typeof r === "number" && typeof g === "number" && typeof b === "number") {
          state[channel] = `#${[r, g, b]
            .map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, "0"))
            .join("")}`;
        }
        i += 4;
      } else {
        // Unknown sub-form: skip the rest of the params.
        i = params.length;
      }
    }
  }
}

/**
 * Plain text is escaped per segment, not after concatenation, so the emitted
 * spans survive. Trailing blank lines are trimmed: the snapshot pads the
 * buffer to the full terminal grid.
 */
export function ansiToHtml(input: string): string {
  // agent-tui prefixes clear-screen and cursor-home onto the snapshot.
  let text = input;
  text = text.replace(/^(?:\x1b\[2J|\x1b\[\d*;\d*H)+/, "");

  const out: string[] = [];
  const state = emptySgr();
  let openSpan = false;
  let buf = "";

  const flush = (): void => {
    if (buf.length === 0) return;
    out.push(escapeHtml(buf));
    buf = "";
  };
  const closeIfOpen = (): void => {
    if (openSpan) {
      out.push("</span>");
      openSpan = false;
    }
  };
  const reopen = (): void => {
    closeIfOpen();
    if (sgrIsClean(state)) return;
    const style = sgrToStyle(state);
    if (style.length === 0) return;
    out.push(`<span style="${style}">`);
    openSpan = true;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x1b && text.charCodeAt(i + 1) === 0x5b /* '[' */) {
      // CSI: ESC [ params final-byte, with the final byte in 0x40-0x7e.
      let j = i + 2;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c >= 0x30 && c <= 0x3f) {
          j++; // 0-9, :, ;, <, =, >, ?
        } else {
          break;
        }
      }
      const paramsStr = text.slice(i + 2, j);
      const finalChar = text.charAt(j);
      i = j + 1;
      if (finalChar === "m") {
        flush();
        const params =
          paramsStr.length === 0
            ? [0]
            : paramsStr.split(";").map((p) => (p.length === 0 ? 0 : Number(p)));
        // Sub-param syntax (`1:2`) parses to NaN; drop those params.
        applySgrParams(state, params.filter((p) => Number.isFinite(p)));
        reopen();
      }
      // Non-SGR CSI is consumed and dropped.
      continue;
    }
    if (ch === 0x1b) {
      // Bare ESC without `[`: drop the next byte too (covers `\x1b)B`
      // charset selects).
      i += 2;
      continue;
    }
    if (ch === 0x0d /* '\r' */) {
      // CRLF collapses to one newline; a lone CR becomes a newline.
      if (text.charCodeAt(i + 1) === 0x0a) {
        buf += "\n";
        i += 2;
      } else {
        buf += "\n";
        i++;
      }
      continue;
    }
    buf += text.charAt(i);
    i++;
  }
  flush();
  closeIfOpen();

  // Leading blank lines are kept: banner art often starts with one.
  let html = out.join("");
  html = html.replace(/(?:[ \t]*\n)+$/, "\n");
  return html;
}

export function fmtMs(ms: number | undefined): string {
  if (ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function fmtUsd(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(3)}`;
}

/**
 * A model absent from src/events/pricing.ts folds to cost 0 with
 * `llmCallCount > 0`. That renders as "unpriced", because "$0.00" would claim
 * the run was free.
 */
export function fmtLlmCost(totals: { costUsd: number; llmCallCount: number }): string {
  if (totals.llmCallCount > 0 && totals.costUsd === 0) return "unpriced";
  return fmtUsd(totals.costUsd);
}

/**
 * The rate is over metered calls: `meteredCallCount` counts calls that wrote a
 * usage record, `llmCallCount` the subset that reached the model, and the
 * difference is the cache hits.
 *
 * `verbCallCount` is not the denominator: it also counts dry-run and unmetered
 * calls, and dividing by it would show "100% cache hits" for a run with no
 * model configured.
 */
export function fmtLlmCacheHits(totals: {
  verbCallCount: number;
  meteredCallCount?: number;
  llmCallCount: number;
}): string {
  const metered = totals.meteredCallCount ?? 0;
  if (metered === 0) return "no LLM activity";
  const rate = (metered - totals.llmCallCount) / metered;
  return `${totals.llmCallCount} LLM calls · ${Math.round(rate * 100)}% cache hits`;
}

function badge(value: string, kind: "pass" | "fail" | "warn" | "muted"): string {
  return `<span class="badge ${kind}">${escapeHtml(value)}</span>`;
}

export function scenarioHeadlineBadge(header: ScenarioHeaderViewModel): string {
  if (header.outcome === "passed") return badge("PASSED", "pass");
  if (header.outcome === "failed") return badge("FAILED", "fail");
  if (header.outcome === "skipped") return badge("SKIPPED", "muted");
  switch (header.status) {
    case "ended":
      return badge("ENDED", "pass");
    case "failed":
      return badge("FAILED", "fail");
    case "ending":
      return badge("ENDING", "warn");
    case "active":
      return badge("RUNNING", "warn");
    case "starting":
      return badge("STARTING", "muted");
    case "pending":
      return badge("PENDING", "muted");
    default:
      // An unexpected status renders as its own text, not as "undefined".
      return badge(String(header.status ?? "PENDING").toUpperCase(), "muted");
  }
}

function gherkinPhaseTag(phase: GherkinPhase): string {
  const word = phase === "given" ? "Given" : phase === "when" ? "When" : "Then";
  return `<span class="gherkin-phase">${word}</span>`;
}

function gherkinStatusBadge(status: GherkinStatus): string {
  switch (status) {
    case "pass":
      return badge("PASS", "pass");
    case "fail":
      return badge("FAIL", "fail");
    case "blocked":
      return badge("BLOCKED", "warn");
    case "skipped":
      return badge("SKIPPED", "muted");
    case "running":
      return badge("RUNNING", "warn");
    case "pending":
      return badge("PENDING", "muted");
  }
}

export interface RenderScenarioBodyOptions {
  /** The run report sets this: it renders the checkpoint once at run level. */
  suppressCheckpoint?: boolean;
  /** The run report sets this: its own headings already name the feature and
   *  scenario. */
  suppressIdentity?: boolean;
}

export function renderScenarioBodyHtml(
  model: ScenarioViewModel,
  opts: RenderScenarioBodyOptions = {},
): string {
  const lines: string[] = [];

  if (model.header.failureReason) {
    lines.push(
      `<div class="alert"><span class="l">Failure</span>${escapeHtml(model.header.failureReason)}</div>`,
    );
  }

  lines.push(
    renderMetadataKv(model.header, model.allVerbCalls.length, {
      suppressCheckpoint: opts.suppressCheckpoint ?? false,
      suppressIdentity: opts.suppressIdentity ?? false,
    }),
  );

  const personaMap = model.header.personaMap ?? [];
  const multiPersona = personaMap.length > 1;
  if (multiPersona) {
    lines.push(renderPersonaHeader(personaMap));
  }

  if (model.hasGherkin) {
    lines.push(`<h3>Gherkin steps</h3>`);
    lines.push(renderGherkinList(model, multiPersona));
  } else {
    lines.push(`<h3>Step trace</h3>`);
    lines.push(renderFlatVerbList(model));
  }

  // Ambient session captures (e.g. session-wide web/network.jsonl) belong to
  // the session rather than any Gherkin step, so they get their own section
  // instead of an alarming `!` row inside Gherkin steps.
  if (model.orphanBundles.length > 0) {
    lines.push(`<h3>Session captures</h3>`);
    lines.push(renderSessionCapturesList(model.orphanBundles));
  }

  return lines.join("\n");
}

function renderPersonaHeader(
  personaMap: ReadonlyArray<readonly [persona: string, sessionId: string]>,
): string {
  const parts = personaMap.map(
    ([persona, sid]) =>
      `<span class="persona-entry">${escapeHtml(persona)} <code>${escapeHtml(sid)}</code></span>`,
  );
  return `<p class="persona-header"><span class="persona-label">Personas in this scenario:</span> ${parts.join(" · ")}</p>`;
}

function renderMetadataKv(
  h: ScenarioHeaderViewModel,
  verbCallCount: number,
  opts: { suppressCheckpoint: boolean; suppressIdentity: boolean },
): string {
  const rows: string[] = [`<dl class="kv">`];
  if (!opts.suppressIdentity) {
    if (h.scenarioName) rows.push(`<dt>Scenario</dt><dd>${escapeHtml(h.scenarioName)}</dd>`);
    if (h.feature) rows.push(`<dt>Feature</dt><dd>${escapeHtml(h.feature)}</dd>`);
  }
  rows.push(`<dt>Session id</dt><dd><code>${escapeHtml(h.sessionId)}</code></dd>`);
  rows.push(`<dt>Created</dt><dd>${escapeHtml(h.createdAt)}</dd>`);
  if (h.endedAt) rows.push(`<dt>Ended</dt><dd>${escapeHtml(h.endedAt)}</dd>`);
  rows.push(`<dt>Duration</dt><dd>${escapeHtml(fmtMs(h.durationMs))}</dd>`);
  // A zero cost for an unpriced model must not print "$0.00".
  rows.push(
    `<dt>LLM cost</dt><dd>${escapeHtml(fmtLlmCost(h.llmTotals))} · ${verbCallCount || h.llmTotals.verbCallCount} verbs · ${escapeHtml(fmtLlmCacheHits(h.llmTotals))}</dd>`,
  );
  if (h.baseReleases) {
    rows.push(`<dt>Base release</dt><dd><code>${escapeHtml(h.baseReleases)}</code></dd>`);
  }
  if (!opts.suppressCheckpoint) {
    const checkpointRow = renderCheckpointDd(h.checkpointManifest);
    if (checkpointRow) rows.push(`<dt>Checkpoint</dt><dd>${checkpointRow}</dd>`);
  }
  rows.push(`</dl>`);
  return rows.join("\n");
}

/** Returns `null` when the manifest carries no recognized version fields. */
export function renderCheckpointDd(manifest: Record<string, unknown> | undefined): string | null {
  if (!manifest) return null;
  const claude = typeof manifest["claude_code_version"] === "string" ? manifest["claude_code_version"] : null;
  const agentTui = typeof manifest["agent_tui_version"] === "string" ? manifest["agent_tui_version"] : null;
  const tuiDrive = typeof manifest["tui_drive_version"] === "string" ? manifest["tui_drive_version"] : null;
  const builtAt = typeof manifest["built_at"] === "string" ? manifest["built_at"] : null;
  const bits: string[] = [];
  if (claude) bits.push(`claude <code>${escapeHtml(claude)}</code>`);
  if (agentTui) bits.push(`agent-tui <code>${escapeHtml(agentTui)}</code>`);
  if (tuiDrive) bits.push(`tui-drive <code>${escapeHtml(tuiDrive)}</code>`);
  if (bits.length === 0) return null;
  const builtSuffix = builtAt ? ` <span class="subtle">(baked ${escapeHtml(builtAt)})</span>` : "";
  return `${bits.join(" · ")}${builtSuffix}`;
}

function renderGherkinList(model: ScenarioViewModel, showPersona = false): string {
  const rows: string[] = [];
  for (const step of model.gherkinSteps) {
    rows.push(renderGherkinRow(step, showPersona));
  }
  const orphanRows: string[] = [];
  for (const v of model.orphanVerbCalls) {
    orphanRows.push(renderVerbCallRow(v, false));
  }
  const orphanSection =
    orphanRows.length > 0
      ? `<details class="orphan" open>
  <summary><span class="seq">!</span><span class="gherkin-text">${model.orphanVerbCalls.length} verb call(s) outside any Gherkin step's time range</span></summary>
  <div class="body"><div class="step-list nested">${orphanRows.join("\n")}</div></div>
</details>`
      : "";
  return `<div class="gherkin-list">
${rows.join("\n")}
${orphanSection}
</div>`;
}

function renderSessionCapturesList(bundles: readonly ArtifactBundleViewModel[]): string {
  const rows = bundles.map((b) => renderStandaloneBundleRow(b, false));
  return `<div class="step-list session-captures">
${rows.join("\n")}
</div>`;
}

// 8 KiB keeps a pathological envelope from bloating the report;
// run-report.json still has the full value.
const STEP_ENVELOPE_HTML_CAP = 8192;

function renderStepEnvelope(envelope: unknown): string {
  let json: string;
  try {
    // JSON.stringify returns undefined for undefined and functions.
    json = JSON.stringify(envelope, null, 2) ?? String(envelope);
  } catch {
    json = String(envelope);
  }
  if (json.length > STEP_ENVELOPE_HTML_CAP) {
    json = `${json.slice(0, STEP_ENVELOPE_HTML_CAP)}\n… (truncated)`;
  }
  return `<details class="step-envelope"><summary>envelope</summary><pre>${escapeHtml(json)}</pre></details>`;
}

type ComparisonStepView = NonNullable<GherkinStepViewModel["deviceDifferences"]>;

function controlHtml(control: {
  role: string;
  name: string;
  container: string;
  page: string;
}): string {
  const where = [control.container, control.page === "*" ? "every page" : control.page]
    .filter((part) => part !== "")
    .join(" on ");
  return `<code>${escapeHtml(control.role)} "${escapeHtml(control.name)}"</code> <span class="subtle">(${escapeHtml(where)})</span>`;
}

const onlyOn = (devices: readonly string[]): string => `${escapeHtml(devices.join(" + "))} only`;

/**
 * The per-device differences at one step, as a plain list. Never alarm-colored:
 * a difference is information until the gate says otherwise.
 */
export function renderDeviceDifferencesHtml(step: ComparisonStepView): string {
  const items: string[] = [];
  for (const diff of step.controls) {
    items.push(`<li>${onlyOn(diff.on)}: ${controlHtml(diff.control)}</li>`);
  }
  for (const diff of step.chrome ?? []) {
    items.push(
      `<li>${onlyOn(diff.on)} <span class="subtle">(page chrome)</span>: ${controlHtml(diff.control)}</li>`,
    );
  }
  for (const diff of step.fields ?? []) {
    const facts = Object.entries(diff.byDevice)
      .map(
        ([device, f]) =>
          `${escapeHtml(device)}: ${escapeHtml(f.type)}${f.required ? ", required" : ""}${f.key !== undefined ? `, sends <code>${escapeHtml(f.key)}</code>` : ""}`,
      )
      .join(" · ");
    items.push(`<li>field differs: ${controlHtml(diff.control)} ${facts}</li>`);
  }
  for (const diff of step.sent) {
    const request = `<code>${escapeHtml(diff.sent.method)} ${escapeHtml(diff.sent.path)}</code>`;
    const keys =
      diff.keysByDevice !== undefined
        ? ` sends different keys: ${Object.entries(diff.keysByDevice)
            .map(([device, list]) => `${escapeHtml(device)} (${escapeHtml(list.join(", "))})`)
            .join(" · ")}`
        : "";
    items.push(
      `<li>request ${request}${diff.lacking.length > 0 ? `: ${onlyOn(diff.on)}` : ""}${keys}</li>`,
    );
  }
  return `<div class="device-differences"><strong>Differs by device</strong><ul>${items.join("")}</ul></div>`;
}

function renderGherkinRow(step: GherkinStepViewModel, showPersona = false): string {
  const isFail = step.status === "fail";
  const isBlocked = step.status === "blocked" || step.status === "skipped";
  const isRunning = step.status === "running";
  const open = isFail || isRunning ? " open" : "";
  const classes = ["gherkin-row"];
  if (isFail) classes.push("fail-row");
  else if (isBlocked) classes.push("blocked-row");
  else if (isRunning) classes.push("running-row");
  // The anchor a device chip links to. Only a step that differs carries one, so
  // a run without devices renders byte-identically.
  const idAttr =
    step.deviceDifferences !== undefined
      ? ` id="step-${step.deviceDifferences.stepOrdinal + 1}"`
      : "";
  const clsAttr = `${idAttr} class="${classes.join(" ")}"`;

  const innerRows: string[] = [];
  for (const v of step.verbCalls) {
    innerRows.push(renderVerbCallRow(v, isFail));
  }
  for (const b of step.bundles) {
    innerRows.push(renderStandaloneBundleRow(b, isFail));
  }

  const verbCount = step.verbCalls.length;
  const bundleCount = step.bundles.length;
  let hint: string;
  if (verbCount === 0 && bundleCount === 0) {
    hint = `<span class="hint">no verb calls</span>`;
  } else {
    const verbWord = verbCount === 1 ? "verb call" : "verb calls";
    if (bundleCount === 0) {
      hint = `<span class="hint">${verbCount} ${verbWord}</span>`;
    } else if (verbCount === 0) {
      hint = `<span class="hint">${bundleCount} capture${bundleCount === 1 ? "" : "s"}</span>`;
    } else {
      hint = `<span class="hint">${verbCount} ${verbWord} · ${bundleCount} capture${bundleCount === 1 ? "" : "s"}</span>`;
    }
  }

  const bodyParts: string[] = [];
  if (step.deviceDifferences !== undefined) {
    bodyParts.push(renderDeviceDifferencesHtml(step.deviceDifferences));
  }
  if (step.reason) {
    bodyParts.push(
      `<div class="alert"><span class="l">${escapeHtml(step.status.toUpperCase())}</span>${escapeHtml(step.reason)}</div>`,
    );
  }
  if (isFail && step.envelope !== undefined) {
    bodyParts.push(renderStepEnvelope(step.envelope));
  }
  if (step.checks && step.checks.length > 0) {
    bodyParts.push(renderChecks(step.checks));
  }
  if (innerRows.length > 0) {
    bodyParts.push(`<div class="step-list nested">${innerRows.join("\n")}</div>`);
  // The settled empty state below is a verdict about a finished step, so
  // in-flight steps get their own copy.
  } else if (isRunning) {
    bodyParts.push(
      `<p class="no-artifact">Step in progress — no verb calls dispatched yet; they appear here as the step drives them.</p>`,
    );
  } else if (step.status === "pending") {
    bodyParts.push(
      `<p class="no-artifact">Step not started yet — verb calls appear here when it runs.</p>`,
    );
  } else {
    const phaseWord = step.phase === "given" ? "Given" : step.phase === "when" ? "When" : "Then";
    bodyParts.push(
      `<p class="no-artifact">No verb calls during this step. ${escapeHtml(phaseWord)} steps that resolve via a fast-path or are pure no-ops produce no verb-proxy traffic.</p>`,
    );
  }

  const sourceTag =
    step.source && typeof step.source.l2File === "string" && step.source.l2File.length > 0
      ? `<span class="step-source" title="The business action or verification file that defines this step">via ${escapeHtml(step.source.l2File)}${
          typeof step.source.variant === "string" && step.source.variant.length > 0
            ? ` <em>[${escapeHtml(step.source.variant)}]</em>`
            : ""
        }</span>`
      : "";

  const personaTag =
    showPersona && typeof step.persona === "string" && step.persona.length > 0
      ? `<span class="step-persona">[${escapeHtml(step.persona)}]</span> `
      : "";

  return `<details${clsAttr}${open}>
  <summary>
    ${gherkinPhaseTag(step.phase)}
    <span class="gherkin-step-text">${personaTag}<span class="gherkin-text">${escapeHtml(step.stepText)}</span>${sourceTag}</span>
    ${gherkinStatusBadge(step.status)}
    <span class="dur">${escapeHtml(fmtMs(step.durationMs))}</span>
    ${hint}
  </summary>
  <div class="body">${bodyParts.join("\n")}</div>
</details>`;
}

/** Color and glyph are redundant on purpose: status never relies on color
 *  alone. */
function renderChecks(checks: AssertionCheckViewModel[]): string {
  const rows = checks.map((c) => {
    const pass = c.outcome === "pass";
    const glyph = pass ? "✓" : "✗";
    const primary = c.check ? escapeHtml(c.check) : `<code>${escapeHtml(c.expr)}</code>`;
    const exprLine = c.check
      ? `<span class="check-expr"><code>${escapeHtml(c.expr)}</code></span>`
      : "";
    const actualLine =
      c.actual !== undefined
        ? `<span class="check-actual">→ ${escapeHtml(formatCheckActual(c.actual))}</span>`
        : "";
    return `<li class="check ${pass ? "pass" : "fail"}"><span class="check-mark">${glyph}</span><span class="check-body"><span class="check-desc">${primary}${actualLine}</span>${exprLine}</span></li>`;
  });
  return `<h4>Checks</h4><ul class="checks">${rows.join("")}</ul>`;
}

/** JSON encoding keeps strings quoted, so `""` is distinguishable from absent. */
function formatCheckActual(actual: unknown): string {
  let s: string;
  try {
    s = typeof actual === "string" ? JSON.stringify(actual) : JSON.stringify(actual);
  } catch {
    s = String(actual);
  }
  if (s === undefined) return "";
  // 120 chars keeps the row to roughly one line at the report's width.
  const CAP = 120;
  return s.length > CAP ? `${s.slice(0, CAP)}…` : s;
}

function renderCaptureFailure(f: CaptureFailureViewModel): string {
  const headline = f.check ?? f.reason ?? f.expr ?? "assertion failed";
  const parts: string[] = [
    `<div class="alert"><span class="l">Captured because</span>${escapeHtml(headline)}</div>`,
  ];
  if (f.expr) {
    const actual =
      f.actual !== undefined
        ? ` <span class="check-actual">→ ${escapeHtml(formatCheckActual(f.actual))}</span>`
        : "";
    parts.push(
      `<p class="capture-failure-expr"><code>${escapeHtml(f.expr)}</code>${actual}</p>`,
    );
  }
  const ctx: string[] = [];
  if (f.verb) ctx.push(`verb <code>${escapeHtml(f.verb)}</code>`);
  if (f.stepText) {
    const phase = f.phase ? `${escapeHtml(f.phase)} ` : "";
    ctx.push(`step ${phase}&ldquo;${escapeHtml(f.stepText)}&rdquo;`);
  }
  if (f.l2File) ctx.push(`via <code>${escapeHtml(f.l2File)}</code>`);
  if (ctx.length > 0) {
    parts.push(`<p class="capture-failure-ctx">${ctx.join(" · ")}</p>`);
  }
  return parts.join("\n");
}

function renderVerbCallRow(v: VerbCallViewModel, parentFailed: boolean): string {
  const isFail =
    typeof v.status === "number" ? v.status < 200 || v.status >= 300 : v.status === "failed";
  const open = isFail || parentFailed ? " open" : "";
  const classes: string[] = [];
  if (isFail) classes.push("fail-row");
  if (!v.bundle) classes.push("no-artifact-row");
  const clsAttr = classes.length > 0 ? ` class="${classes.join(" ")}"` : "";

  const meta = v.bundle;
  const labelBits: string[] = [];
  if (meta?.kind) labelBits.push(escapeHtml(meta.kind));
  else if (meta?.module && meta.verb) {
    labelBits.push(`<code>${escapeHtml(meta.module)}/${escapeHtml(meta.verb)}</code>`);
  }
  if (meta?.label && meta.label !== `${meta.module ?? ""}/${meta.verb ?? ""}`.replace(/\//g, "-")) {
    labelBits.push(`<span class="subtle">${escapeHtml(meta.label)}</span>`);
  }
  const hint = meta
    ? `<span class="hint">📎 ${meta.fileCount}${labelBits.length > 0 ? ` · ${labelBits.join(" · ")}` : ""}</span>`
    : `<span class="hint"></span>`;

  const httpMeta = { method: v.method, status: v.status, path: v.path };
  const checksHtml = v.checks && v.checks.length > 0 ? renderChecks(v.checks) : "";
  const body = meta
    ? renderArtifactBundleBody(meta, isFail || parentFailed, httpMeta, checksHtml)
    : checksHtml + renderEmptyArtifactBody(v);

  const title = meta?.displayName ? escapeHtml(meta.displayName) : escapeHtml(v.path);

  return `<details${clsAttr}${open}>
  <summary>
    <span class="seq">${escapeHtml(v.seq)}</span>
    <span class="action-title">${title}</span>
    <span class="dur">${escapeHtml(fmtMs(v.durationMs))}</span>
    ${hint}
  </summary>
  <div class="body">${body}</div>
</details>`;
}

function renderStandaloneBundleRow(b: ArtifactBundleViewModel, parentFailed: boolean): string {
  const open = parentFailed ? " open" : "";
  // Keep this class order stable: consumers may match on the exact attribute
  // string.
  const classes: string[] = [];
  if (parentFailed) classes.push("fail-row");
  classes.push("standalone-bundle");
  const clsAttr = ` class="${classes.join(" ")}"`;
  const labelBits: string[] = [];
  if (b.kind) labelBits.push(escapeHtml(b.kind));
  if (b.label) labelBits.push(`<span class="subtle">${escapeHtml(b.label)}</span>`);
  const headline = labelBits.length > 0 ? labelBits.join(" · ") : "captured artifact bundle";
  const body = renderArtifactBundleBody(b, parentFailed);
  return `<details${clsAttr}${open}>
  <summary>
    <span class="seq">${escapeHtml(b.seq)}</span>
    <span class="action-title">${headline}</span>
    <span class="dur"></span>
    <span class="hint">📎 ${b.fileCount}</span>
  </summary>
  <div class="body">${body}</div>
</details>`;
}

function renderEmptyArtifactBody(v: VerbCallViewModel): string {
  return `<dl class="kv"><dt>Endpoint</dt><dd><code>${escapeHtml(v.path)}</code></dd></dl>
<p class="no-artifact">No evidence captured for this operation. Web steps capture a screenshot by default (plus DOM and console on failure — DOM only when <code>evidence.dom</code> is enabled); other surfaces record no ambient evidence.</p>`;
}

/** Open by default when the parent step failed: the logs are often the only
 *  signal explaining the failure. */
function renderCollapsibleLogSection(
  kind: "console" | "network",
  label: string,
  bodyHtml: string,
  failed: boolean,
): string {
  const count = countLogEntries(kind, bodyHtml);
  const countLabel = count > 0 ? ` <span class="subtle">(${count})</span>` : "";
  const open = failed ? " open" : "";
  return `<details class="log-section" data-log-kind="${kind}"${open}>
  <summary><span class="log-section-label">${escapeHtml(label)}</span>${countLabel}</summary>
  <div class="log-section-body">${bodyHtml}</div>
</details>`;
}

function countLogEntries(kind: "console" | "network", html: string): number {
  // Counts entry rows by class attribute. Unparseable lines share one <pre>
  // and are not counted.
  const needle = kind === "console" ? 'class="console-line' : 'class="req"';
  let count = 0;
  let from = 0;
  while (true) {
    const i = html.indexOf(needle, from);
    if (i === -1) break;
    count += 1;
    from = i + needle.length;
  }
  return count;
}

export function renderArtifactBundleBody(
  b: ArtifactBundleViewModel,
  failed: boolean,
  httpMeta?: { method: string; status: number | "passed" | "failed" | "skipped"; path: string },
  checksHtml = "",
): string {
  const parts: string[] = [];
  if (b.failure) {
    parts.push(renderCaptureFailure(b.failure));
  }
  if (b.screenshotSrc) {
    parts.push(`<img class="screenshot" loading="lazy" src="${escapeHtml(b.screenshotSrc)}" alt="screenshot for step ${escapeHtml(b.seq)}" />`);
  } else if (b.screenshotFilename) {
    // "not shown here", never "too large": size is only one of the reasons a
    // capture is named instead of drawn.
    const why = b.screenshotNote ? ` — ${escapeHtml(b.screenshotNote)}` : "";
    parts.push(`<p class="no-artifact">Screenshot not shown here${why}. Recorded at <code>${escapeHtml(b.screenshotFilename)}</code>.</p>`);
  }
  if (b.evidenceHtml) {
    parts.push(`<h4>Evidence</h4>`);
    parts.push(b.evidenceHtml);
  }
  if (b.tuiScreen) {
    parts.push(`<h4>TUI screen</h4>`);
    parts.push(`<pre class="tui-screen">${ansiToHtml(b.tuiScreen)}</pre>`);
  }
  if (b.subprocHtml) {
    parts.push(`<h4>Commands</h4>`);
    parts.push(b.subprocHtml);
  }
  if (b.subActions && b.subActions.length > 0) {
    parts.push(renderSubActionTimeline(b.subActions, failed));
  }
  if (checksHtml) parts.push(checksHtml);
  // Collapsed even on a failure: a page's markup is the longest capture and
  // would push the console and network panels off screen.
  if (b.domHtml) {
    parts.push(`<details class="log-section" data-log-kind="dom">
  <summary><span class="log-section-label">DOM snapshot</span></summary>
  <div class="log-section-body">${b.domHtml}</div>
</details>`);
  }
  if (b.consoleHtml) {
    parts.push(renderCollapsibleLogSection("console", "Console", b.consoleHtml, failed));
  }
  if (b.networkHtml) {
    parts.push(renderCollapsibleLogSection("network", "Network", b.networkHtml, failed));
  }
  if (b.errorsHtml) {
    parts.push(`<h4>Errors</h4>`);
    parts.push(b.errorsHtml);
  }
  const apiRows: string[] = [];
  if (httpMeta) {
    const s = httpMeta.status;
    const sClass =
      typeof s === "number"
        ? s >= 500
          ? "api-status err"
          : s >= 400
            ? "api-status warn"
            : s >= 200
              ? "api-status ok"
              : "api-status"
        : s === "failed"
          ? "api-status err"
          : s === "passed"
            ? "api-status ok"
            : "api-status";
    apiRows.push(`<dt>Method</dt><dd>${escapeHtml(httpMeta.method)}</dd>`);
    apiRows.push(`<dt>Endpoint</dt><dd><code>${escapeHtml(httpMeta.path)}</code></dd>`);
    apiRows.push(
      `<dt>Status</dt><dd><span class="${sClass}">${escapeHtml(String(httpMeta.status))}</span></dd>`,
    );
  }
  if (b.url) {
    apiRows.push(`<dt>URL</dt><dd><code>${escapeHtml(b.url)}</code></dd>`);
  }
  const apiParts: string[] = [];
  if (apiRows.length > 0) apiParts.push(`<dl class="kv">${apiRows.join("")}</dl>`);
  if (b.paramsJson) {
    apiParts.push(`<pre class="call-params">${escapeHtml(b.paramsJson)}</pre>`);
  }
  if (apiParts.length > 0) {
    const open = failed ? " open" : "";
    parts.push(`<details class="repro"${open}>
  <summary><span class="log-section-label">Driver API call</span></summary>
  <div class="log-section-body">${apiParts.join("\n")}</div>
</details>`);
  }
  return parts.join("\n");
}

function renderSubActionTimeline(
  rows: SubActionRowViewModel[],
  parentFailed: boolean,
): string {
  const items = rows.map((r) => {
    const ok = r.status === "ok";
    const glyph = ok ? "✓" : r.status === "timeout" ? "⧖" : "✗";
    const statusClass = ok ? "ok" : "fail";
    const cache = r.cacheStatus
      ? `<span class="subaction-cache">${escapeHtml(r.cacheStatus)}</span>`
      : "";
    const httpChip =
      r.httpStatus !== undefined
        ? `<span class="api-status ${r.httpStatus >= 500 ? "err" : r.httpStatus >= 400 ? "warn" : r.httpStatus >= 200 ? "ok" : "err"}">${r.httpStatus || "—"}</span>`
        : "";
    // The LLM badge keys off the prompt's presence, never actionDescription,
    // which a failed act lacks.
    const llmName = r.surface === "web" ? "Stagehand" : r.surface ?? "Executor";
    const attribution = [r.llmProvider, r.llmModel].filter(Boolean).join(" · ");
    const llmBadge = r.prompt !== undefined ? `<span class="subaction-llm">${escapeHtml(llmName)} LLM${attribution ? ` · ${escapeHtml(attribution)}` : ""}</span>` : "";
    const meta = `${httpChip}${llmBadge}<span class="subaction-dur">${Math.round(r.durationMs)}ms</span>${cache}`;
    const head =
      `<div class="subaction-head">` +
      `<span class="subaction-glyph ${statusClass}">${glyph}</span>` +
      `<span class="subaction-label">${escapeHtml(r.label)}</span>` +
      `<span class="subaction-meta">${meta}</span>` +
      `</div>`;
    const detailParts: string[] = [];
    if (r.httpMethod && r.httpPath) {
      const bytes = [
        r.bytesOut !== undefined ? `↑${formatBytes(r.bytesOut)}` : "",
        r.bytesIn !== undefined ? `↓${formatBytes(r.bytesIn)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      detailParts.push(
        `<p class="subaction-api"><code>${escapeHtml(r.httpMethod)} ${escapeHtml(r.httpPath)}</code>${bytes ? ` <span class="subaction-bytes">${escapeHtml(bytes)}</span>` : ""}</p>`,
      );
    }
    if (r.prompt) {
      detailParts.push(
        `<p class="subaction-prompt"><span class="log-section-label">prompt to ${escapeHtml(llmName)}:</span> ${escapeHtml(r.prompt)}</p>`,
      );
    }
    if (r.operation) {
      const resolvedTo = r.actionDescription ? ` → ${escapeHtml(r.actionDescription)}` : "";
      detailParts.push(
        `<p class="subaction-action"><span class="log-section-label">LLM resolved:</span> <code>${escapeHtml(r.operation)}</code>${resolvedTo}</p>`,
      );
    } else if (r.actionDescription) {
      detailParts.push(
        `<p class="subaction-action"><span class="log-section-label">${r.surface === "web" ? "Stagehand action" : "LLM result"}:</span> ${escapeHtml(r.actionDescription)}</p>`,
      );
    }
    for (const sel of r.selectors ?? []) {
      detailParts.push(
        `<p class="subaction-selector">selector: <code>${escapeHtml(sel)}</code></p>`,
      );
    }
    if (r.failureMessage) {
      detailParts.push(
        `<p class="subaction-error">${escapeHtml(r.failureMessage)}</p>`,
      );
    }
    for (const s of r.shots ?? []) {
      detailParts.push(
        `<img class="screenshot subaction-shot" loading="lazy" src="${escapeHtml(s.src)}" alt="after ${escapeHtml(r.label)}" />`,
      );
      const where = s.href
        ? `<a href="${escapeHtml(s.href)}"><code>${escapeHtml(s.name)}</code></a>`
        : `<code>${escapeHtml(s.name)}</code>`;
      const note = s.note ? ` <span class="subtle">${escapeHtml(s.note)}</span>` : "";
      detailParts.push(`<p class="subaction-file">${where}${note}</p>`);
    }
    if (r.transcriptHtml) detailParts.push(r.transcriptHtml);
    for (const f of r.files ?? []) {
      const where = f.href
        ? `<a href="${escapeHtml(f.href)}"><code>${escapeHtml(f.name)}</code></a>`
        : `<code>${escapeHtml(f.name)}</code>`;
      const note = f.note ? ` <span class="subtle">${escapeHtml(f.note)}</span>` : "";
      if (f.state === "gap") {
        detailParts.push(
          `<p class="subaction-file gap">✗ <code>${escapeHtml(f.kind)}</code> recorded but did not land (no bytes were pulled for ${where}; see the scenario's <code>attest.runner.evidence-pull-failed</code> diagnostic)</p>`,
        );
      } else if (f.state === "pending") {
        detailParts.push(
          `<p class="subaction-file">… <code>${escapeHtml(f.kind)}</code> recorded; bytes are pulled into the run directory when the scenario ends → ${where}</p>`,
        );
      } else {
        detailParts.push(
          `<p class="subaction-file"><code>${escapeHtml(f.kind)}</code> → ${where}${note}</p>`,
        );
      }
    }
    // Fallback only: a row carrying `shots` has already rendered its
    // screenshots.
    if (r.shots === undefined) {
      for (const url of r.screenshotDataUrls ?? []) {
        detailParts.push(
          `<img class="screenshot subaction-shot" src="${url}" alt="after ${escapeHtml(r.label)}" />`,
        );
      }
      for (const fn of r.screenshotFilenames ?? []) {
        detailParts.push(
          `<p class="no-artifact">Screenshot on disk: <code>${escapeHtml(fn)}</code></p>`,
        );
      }
    }
    const detail =
      detailParts.length > 0
        ? `<div class="subaction-detail">${detailParts.join("\n")}</div>`
        : "";
    return `<li class="subaction-row ${statusClass}">${head}${detail}</li>`;
  });
  const open = parentFailed ? " open" : "";
  return `<details class="subactions"${open}>
  <summary><span class="log-section-label">Sub-actions (${rows.length})</span></summary>
  <ol class="subaction-list">${items.join("")}</ol>
</details>`;
}

function renderFlatVerbList(model: ScenarioViewModel): string {
  if (model.allVerbCalls.length === 0) {
    return `<p class="no-artifact">No verb-proxy calls recorded for this scenario yet.</p>`;
  }
  const rows = model.allVerbCalls.map((v) => renderVerbCallRow(v, false));
  return `<div class="step-list">
${rows.join("\n")}
</div>`;
}

/** Shared by the report and the dashboard. The SPA build (spa/build.mjs)
 *  extracts this template literal from the source text by regex, so keep the
 *  declaration's shape, including the trailing trim call. */
export const SCENARIO_INLINE_CSS = `
:root {
  --fg: #1d1d1f;
  --fg-muted: #6e6e73;
  --bg: #fbfbfd;
  --rule: #d2d2d7;
  --pass: #2d6a4f;
  --fail: #b91c1c;
  --warn: #b45309;
  --code-bg: #f5f5f7;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: var(--fg);
  background: var(--bg);
}
* { box-sizing: border-box; }
body { max-width: 1100px; margin: 32px auto; padding: 0 24px; }
header { border-bottom: 1px solid var(--rule); padding-bottom: 16px; margin-bottom: 24px; }
h1 { font-size: 22px; font-weight: 600; margin: 0 0 4px; letter-spacing: -0.01em; }
h2 { font-size: 16px; font-weight: 600; margin: 24px 0 12px; }
h3 { font-size: 13px; font-weight: 600; margin: 16px 0 8px; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.04em; }
h4 { font-size: 13px; font-weight: 600; margin: 12px 0 6px; }
.subtle { color: var(--fg-muted); font-size: 12px; }
.metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px 32px; margin-top: 16px; }
.metric { display: flex; flex-direction: column; gap: 2px; }
.metric .v { font-size: 18px; font-weight: 500; font-variant-numeric: tabular-nums; }
.metric .l { color: var(--fg-muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 500; letter-spacing: 0.02em; vertical-align: middle; }
.badge.pass { background: rgba(45, 106, 79, 0.12); color: var(--pass); }
.badge.fail { background: rgba(185, 28, 28, 0.10); color: var(--fail); }
.badge.warn { background: rgba(180, 83, 9, 0.10); color: var(--warn); }
.badge.muted { background: var(--code-bg); color: var(--fg-muted); }
.device-differences { margin: 6px 0; font-size: 13px; }
.device-differences ul { margin: 4px 0 0; padding-left: 20px; }
details { border: 1px solid var(--rule); border-radius: 6px; margin-bottom: 6px; }
details > summary { cursor: pointer; padding: 8px 12px; user-select: none; list-style: none; display: flex; align-items: center; gap: 12px; }
details > summary::-webkit-details-marker { display: none; }
details > summary::before { content: "›"; color: var(--fg-muted); transition: transform .12s; display: inline-block; width: 12px; }
details[open] > summary::before { transform: rotate(90deg); }
details > .body { padding: 0 12px 12px; border-top: 1px solid var(--rule); }
.row { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.row .grow { flex: 1; min-width: 200px; font-variant-numeric: tabular-nums; }
.row .meta { color: var(--fg-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
/* Feature → Rule → Scenario hierarchy (mirrors Gherkin). Feature + Rule are
   lightweight headings — NOT collapsible boxes — so the report reads as an
   outline, not nested cards. Only scenarios are collapsible <details>. */
.feature-block { margin: 24px 0; }
.feature-title { font-size: 18px; font-weight: 600; margin: 0 0 4px; letter-spacing: -0.01em; text-transform: none; color: var(--fg); }
.feature-title .feature-path { font-weight: 400; }
.feature-title .feature-path code { font-size: 12px; color: var(--fg-muted); }
.rule-title { font-size: 13px; font-weight: 600; margin: 16px 0 6px; color: var(--fg-muted); text-transform: none; letter-spacing: 0; }
.scenario-list { margin: 0 0 8px; }
.scenario > summary .grow { flex: 1; min-width: 0; font-weight: 500; word-break: break-word; }
.scenario > summary .meta { color: var(--fg-muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.api-status.ok { color: var(--pass); }
.api-status.warn { color: var(--warn); }
.api-status.err { color: var(--fail); }
.kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 8px 0; font-size: 13px; }
.kv dt { color: var(--fg-muted); }
.kv dd { margin: 0; font-variant-numeric: tabular-nums; word-break: break-word; }
pre { background: var(--code-bg); border-radius: 4px; padding: 8px 12px; font-size: 12px; line-height: 1.5; overflow-x: auto; white-space: pre-wrap; word-break: break-word; margin: 8px 0; }
code { background: var(--code-bg); padding: 1px 4px; border-radius: 3px; font-size: 12px; }
img.screenshot { max-width: 100%; border: 1px solid var(--rule); border-radius: 4px; margin: 8px 0; display: block; }
pre.tui-screen { background: #0b0b0e; color: #e8e8ec; border: 1px solid var(--rule); white-space: pre; overflow-x: auto; word-break: normal; line-height: 1.4; }
/* Sub-action timeline: compact, one row per dispatched action. */
.subaction-list { list-style: none; margin: 4px 0; padding: 0; border-left: 2px solid var(--rule); }
.subaction-row { padding: 2px 0 2px 10px; margin-left: 4px; }
.subaction-head { display: grid; grid-template-columns: 14px 1fr auto; align-items: baseline; gap: 8px; font-size: 13px; font-variant-numeric: tabular-nums; }
.subaction-glyph { font-weight: 600; }
.subaction-glyph.ok { color: var(--ok, #1a7f37); }
.subaction-glyph.fail { color: var(--err, #cf222e); }
.subaction-row.fail .subaction-label { font-weight: 600; }
.subaction-meta { color: var(--fg-muted); font-size: 12px; }
.subaction-cache { margin-left: 8px; padding: 0 4px; border: 1px solid var(--rule); border-radius: 3px; }
.subaction-llm { margin-right: 8px; padding: 0 4px; border: 1px solid var(--rule); border-radius: 3px; font-size: 11px; color: var(--fg-muted); }
.subaction-prompt { margin: 2px 0; font-size: 12px; }
.subaction-file { margin: 2px 0 8px; font-size: 12px; color: var(--fg-muted); }
.subaction-file.gap { color: var(--fail); }
.subaction-meta .api-status { margin-left: 8px; font-weight: 600; font-variant-numeric: tabular-nums; }
.subaction-error { color: var(--err, #cf222e); font-size: 12px; margin: 4px 0; white-space: pre-wrap; word-break: break-word; }
.subaction-api { margin: 2px 0; font-size: 12px; }
.subaction-bytes { color: var(--fg-muted); margin-left: 8px; font-variant-numeric: tabular-nums; }
.subaction-detail { padding: 4px 0 4px 22px; }
img.subaction-shot { max-width: 420px; }
.empty { color: var(--fg-muted); font-style: italic; padding: 24px 0; text-align: center; }
.no-artifact { color: var(--fg-muted); font-size: 12px; font-style: italic; }
.step-list { border-top: 1px solid var(--rule); margin: 8px 0; }
.step-list > details { border: none; border-bottom: 1px solid var(--rule); border-radius: 0; margin: 0; }
.step-list > details > summary {
  display: grid;
  grid-template-columns: 16px 44px 1fr 80px auto;
  align-items: center;
  gap: 12px;
  padding: 6px 10px;
  font-variant-numeric: tabular-nums;
  font-size: 13px;
}
.step-list > details > summary::before { width: 12px; }
.step-list .seq { color: var(--fg-muted); }
.step-list .action-title { font-size: 13px; word-break: break-word; }
.step-list > details.fail-row > summary .action-title { color: var(--fail); font-weight: 500; }
.step-list .dur { text-align: right; }
.step-list .hint { color: var(--fg-muted); font-size: 11px; padding-left: 8px; }
.step-list > details > .body { padding: 12px 16px 16px; border-top: 1px solid var(--rule); background: rgba(0,0,0,0.015); }
.step-list > details.no-artifact-row > .body { padding: 8px 16px; }
.step-list > details.orphan > summary { color: var(--warn); }
.alert { background: rgba(185, 28, 28, 0.06); border: 1px solid rgba(185, 28, 28, 0.2); border-radius: 4px; padding: 10px 14px; margin: 8px 0 16px; font-size: 13px; }
.alert .l { color: var(--fail); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; font-size: 11px; margin-bottom: 4px; display: block; }
.alert.alert-warn { background: rgba(180, 83, 9, 0.06); border-color: rgba(180, 83, 9, 0.24); }
.alert.alert-warn .l { color: var(--warn); }
.alert.alert-info { background: var(--code-bg); border-color: var(--rule); }
.alert.alert-info .l { color: var(--fg-muted); }
.checks { list-style: none; margin: 8px 0 16px; padding: 0; font-size: 13px; }
.check { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; }
.check-mark { flex: none; width: 1em; font-weight: 700; font-variant-numeric: tabular-nums; }
.check.pass .check-mark { color: var(--pass); }
.check.fail .check-mark { color: var(--fail); }
.check-body { min-width: 0; display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: baseline; }
.check-desc { color: var(--fg); }
.check.fail .check-desc { color: var(--fail); }
/* a recorded evidence ref whose scenario is
   still running is NOT-YET-PULLED, not a failure — muted, never red. */
.check.pending .check-mark, .check.pending .check-desc { color: var(--fg-muted); }
.check-desc code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
.check-actual { color: var(--fg-muted); font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; margin-left: 6px; }
.check-expr { color: var(--fg-muted); font-size: 12px; }
.check-expr code { font-family: ui-monospace, SFMono-Regular, monospace; }
.netlog { font-size: 12px; line-height: 1.6; font-family: ui-monospace, SFMono-Regular, monospace; }
.netlog .req { display: grid; grid-template-columns: 50px 80px 1fr 70px; gap: 8px; padding: 2px 0; }
.netlog .req .m { color: var(--fg-muted); }
.netlog .req .s { font-variant-numeric: tabular-nums; text-align: right; }
.netlog .req .s.s2 { color: var(--pass); }
.netlog .req .s.s4 { color: var(--warn); }
.netlog .req .s.s5 { color: var(--fail); }
.netlog .req .u { word-break: break-all; color: var(--fg); }
.netlog .req .t { color: var(--fg-muted); text-align: right; }
.console-line { padding: 2px 0; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; line-height: 1.6; }
.console-line .level { display: inline-block; min-width: 50px; color: var(--fg-muted); text-transform: uppercase; font-size: 10px; letter-spacing: 0.04em; padding-right: 8px; }
.console-line.error .level { color: var(--fail); }
.console-line.warn .level, .console-line.warning .level { color: var(--warn); }
/* Collapsed log sections inside an artifact body. Lighter chrome than
   the row-level <details> — these are inline subsections, not rows.
   Default closed (no open attribute); the user clicks to expand. */
.log-section, .repro { border: none; border-top: 1px solid var(--rule); border-radius: 0; margin: 8px 0 0; }
.log-section > summary, .repro > summary {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
}
.log-section > summary::before, .repro > summary::before { content: "›"; color: var(--fg-muted); transition: transform .12s; display: inline-block; width: 10px; }
.log-section[open] > summary::before, .repro[open] > summary::before { transform: rotate(90deg); }
.log-section .log-section-label { letter-spacing: 0.01em; }
.log-section > .log-section-body, .repro > .log-section-body { padding: 4px 0 8px 18px; border-top: none; }
.gherkin-list { border-top: 1px solid var(--rule); margin: 8px 0; }
.gherkin-list > details { border: none; border-bottom: 1px solid var(--rule); border-radius: 0; margin: 0; }
.gherkin-list > details > summary {
  display: grid;
  grid-template-columns: 16px 56px 1fr auto auto auto;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  font-size: 14px;
}
.gherkin-list > details > summary::before { width: 12px; }
.gherkin-list .gherkin-phase { color: var(--fg-muted); font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.04em; }
/* v12 step-text-cell wraps .gherkin-text + optional .step-source so
   they share the 1fr grid column (otherwise step-source pushed onto a
   second row and doubled the row height). */
.gherkin-list .gherkin-step-text { min-width: 0; }
.gherkin-list .gherkin-text { font-weight: 400; }
.gherkin-list > details.fail-row > summary .gherkin-step-text .gherkin-text { color: var(--fail); font-weight: 500; }
.gherkin-list .step-source { color: var(--fg-muted); font-size: 12px; font-family: var(--mono); margin-left: 8px; white-space: nowrap; }
.gherkin-list .step-source::before { content: "·"; margin-right: 6px; opacity: 0.6; }
.gherkin-list .step-source em { color: var(--fg-muted); font-style: normal; opacity: 0.7; }
.gherkin-list > details.fail-row > summary .gherkin-text { color: var(--fail); font-weight: 500; }
.gherkin-list > details.blocked-row > summary { color: var(--fg-muted); }
.gherkin-list > details.running-row > summary .gherkin-text { color: var(--warn); font-weight: 500; }
.gherkin-list > details > .body { padding: 12px 16px 16px; border-top: 1px solid var(--rule); background: rgba(0,0,0,0.02); }
.step-list.nested { border-top: none; margin: 0; }
.step-list.nested > details { background: var(--bg); }
.subproc-list > details { border: 1px solid var(--rule); border-radius: 4px; margin-bottom: 4px; }
.subproc-list > details > summary { display: flex; align-items: center; gap: 12px; padding: 6px 10px; font-size: 13px; }
.subproc-list > details.fail { border-color: rgba(185, 28, 28, 0.35); }
.subproc-list > details > summary code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; flex: 0 0 auto; }
.subproc-list .subproc-dur { color: var(--fg-muted); font-variant-numeric: tabular-nums; font-size: 12px; margin-left: auto; }
/* Terminal block: stdout + stderr (red) + cmd prompt rendered together
   inside a single dark <pre>, instead of three labelled sub-blocks.
   max-height keeps a 100-line npm install from blowing up the report;
   reviewers scroll inside the block. white-space: pre-wrap so long log
   lines (no spaces) wrap rather than triggering a horizontal scrollbar. */
pre.terminal {
  background: #0b0b0e;
  color: #e8e8ec;
  border: 1px solid var(--rule);
  border-radius: 4px;
  padding: 10px 12px;
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 12px;
  line-height: 1.5;
  max-height: 480px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
pre.terminal .prompt { color: #5ac8fa; user-select: none; }
pre.terminal .cmd { color: #fbfbfd; }
pre.terminal .stderr { color: #ff6b6b; }
/* Divider between separately-buffered stdout and stderr streams. The
   runner has no chunk-level interleave timestamps, so we render stdout
   first then stderr — this divider is the explicit signal that the
   order is renderer convention, not a chronological transcript. Muted
   color so it reads as structural metadata, not output content. */
pre.terminal .stream-divider { color: #6e6e73; user-select: none; font-size: 11px; }
pre.terminal .exit-line { color: #6e6e73; font-size: 11px; }
pre.terminal .exit-line.fail { color: #ff6b6b; }
/* Multi-persona: header line + per-step actor prefix. Calm/muted — the
   personas are orientation metadata, not the primary content. Only emitted
   for scenarios with >1 persona (single-persona output is unchanged). */
.persona-header { margin: 8px 0 0; font-size: 13px; color: var(--fg-muted); }
.persona-header .persona-label { font-weight: 600; }
.persona-header .persona-entry code { font-size: 12px; }
.step-persona { color: var(--fg-muted); font-size: 12px; font-weight: 600; margin-right: 4px; }
`.trim();
