// The live dashboard SPA: a sessions list (`#/`) and a session detail view
// (`#/sessions/<sid>`), hash-routed, no framework.
//
// Polled wire shapes are re-stated locally and narrowly, not imported from the
// server modules: the SPA is a separate compilation unit (DOM lib, no Node
// types) and importing them would pull the server graph into the bundle.
import type { RunEvent } from "../../contracts/events.js";
import {
  FoldError,
  type RunFold,
  applyRunEvent,
  initialRunFold,
} from "../../events/reducer.js";
import {
  escapeHtml,
  fmtLlmCost,
  fmtMs,
  renderScenarioBodyHtml,
  scenarioHeadlineBadge,
  type ScenarioHeaderViewModel,
  type ScenarioStatus,
} from "../scenario-view.js";
import {
  renderRunDiagnosticsHtml,
  renderScenarioDiagnosticsHtml,
  scenarioDiagnosticsFromFold,
  scenarioInstanceIdForSession,
  scenarioViewModelFromFold,
  sessionRowStats,
} from "../view-model.js";

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
}

// Only the fields of the orchestrator's SessionView (GET /v1/sessions) that
// the SPA reads.
interface SessionSummary {
  sessionId: string;
  status: ScenarioStatus;
  createdAt: string;
  /** Pool admission; absent while the session is still queued. */
  startedAt?: string;
  endedAt?: string;
  feature?: string;
  scenarioName?: string;
  scenarioInstanceId?: string;
  persona: string;
  baseUrl: string;
  failureReason?: string;
  scenarioOutcome?: "passed" | "failed" | "skipped" | "unknown";
}

// GET /v1/pool. The watchdog fields are optional.
interface PoolStats {
  cap: number;
  active: number;
  queued: number;
  /** Total slots all queued members need (a queued gang of 3 counts as 3). */
  queuedSlots?: number;
  /** Gangs still waiting to be admitted. */
  gangsQueued?: number;
  /** How long the FIFO head has waited for a slot, in ms. */
  oldestWaitMs?: number;
  /** The head has waited past its warn threshold. */
  queueWaitExceeded?: boolean;
  /** Age of the longest-held live session, in ms. */
  longestHeldMs?: number;
  /** Some session has held its slot past its warn threshold. */
  slotHeldExceeded?: boolean;
}

/** A live-only payload no fold sees. `data` is a base64 JPEG. */
interface ScreencastFrame {
  ts: string;
  seq: number;
  data: string;
  width: number;
  height: number;
}

// Fast enough that a new session appears promptly without hammering the
// orchestrator. The header dot's pulse animation duration is tuned to this.
const SESSIONS_POLL_MS = 2_000;

// Slower than the list poll: the trace arrives over SSE, and this only
// refreshes the summary's status.
const DETAIL_POLL_MS = 3_000;

// Delay before re-attaching after a failed handshake.
const SSE_RECONNECT_MS = 1_000;

// One EventSource on `GET /v1/events?since=<seq>` and one fold serve both
// views. The fold uses the same reducer run-report.json is built from
// (ADR-007).
//
// Reconnects:
//  - transport blip: the browser reconnects itself with `Last-Event-ID`;
//  - failed handshake (readyState CLOSED): re-attach from the fold's `lastSeq`
//    after SSE_RECONNECT_MS;
//  - `run-finished` folds: close the source so the browser stops reconnecting.
// A FoldError means the stream is corrupt and the store reports "failed".

// If the run's server dies without a terminal event, both reconnect paths
// retry forever. After this long of continuous failure (any open or frame
// resets the window) the store gives up and reports failed/"unreachable".
// 15s is about 4-5 browser retries at its default 3s cadence, long enough for
// a laptop resuming from sleep to reconnect first.
const SSE_UNREACHABLE_MS = 15_000;

type RunStreamState = "connecting" | "live" | "ended" | "failed";

/** The two have opposite remedies: a corrupt stream is a bug to report, an
 *  unreachable one means the run's process is gone. */
type RunStreamFailure = "corrupt" | "unreachable";

interface RunStreamStore {
  readonly fold: RunFold;
  state(): RunStreamState;
  failure(): RunStreamFailure | undefined;
  subscribe(listener: () => void): () => void;
}

function createRunStreamStore(): RunStreamStore {
  const fold = initialRunFold();
  const listeners = new Set<() => void>();
  let state: RunStreamState = "connecting";
  let failure: RunStreamFailure | undefined;
  let source: EventSource | null = null;
  let unreachableAt: number | null = null;

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const setState = (next: RunStreamState): void => {
    if (state === next) return;
    state = next;
    notify();
  };

  const reachable = (): void => {
    if (unreachableAt === null) return;
    window.clearTimeout(unreachableAt);
    unreachableAt = null;
  };

  /** Armed once per outage, so the window measures the outage and not the
   *  last retry. */
  const armUnreachable = (): void => {
    if (unreachableAt !== null) return;
    unreachableAt = window.setTimeout(() => {
      unreachableAt = null;
      if (state === "ended" || state === "failed") return;
      source?.close();
      failure = "unreachable";
      setState("failed");
    }, SSE_UNREACHABLE_MS);
  };

  const attach = (): void => {
    if (source) source.close();
    const es = new EventSource(`/v1/events?since=${fold.lastSeq}`);
    source = es;
    es.addEventListener("open", () => {
      reachable();
      if (state !== "ended" && state !== "failed") setState("live");
    });
    es.addEventListener("message", (ev) => {
      reachable();
      let event: RunEvent;
      try {
        event = JSON.parse((ev as MessageEvent<string>).data) as RunEvent;
      } catch {
        return; // Malformed frame — skip rather than poison the fold.
      }
      try {
        applyRunEvent(fold, event);
      } catch (e) {
        es.close();
        failure = "corrupt";
        setState("failed");
        if (e instanceof FoldError) console.error("[attest dashboard] stream corrupt:", e.message);
        return;
      }
      if (fold.finished !== undefined) {
        es.close();
        setState("ended");
        return;
      }
      notify();
    });
    es.addEventListener("error", () => {
      if (state === "ended" || state === "failed") return;
      setState("connecting");
      // The browser's own retry and ours are timed by the same window.
      armUnreachable();
      if (es.readyState === EventSource.CLOSED) {
        window.setTimeout(() => {
          if (state !== "ended" && state !== "failed") attach();
        }, SSE_RECONNECT_MS);
      }
      // Otherwise the browser is already reconnecting itself.
    });
  };
  attach();

  return {
    fold,
    state: () => state,
    failure: () => (state === "failed" ? failure : undefined),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type Child = Node | string | number | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Partial<Record<string, string>>,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      node.setAttribute(k === "className" ? "class" : k, String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(
      typeof child === "string" || typeof child === "number"
        ? document.createTextNode(String(child))
        : child,
    );
  }
  return node;
}

function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const TWO = (n: number): string => n.toString().padStart(2, "0");

function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${TWO(d.getMonth() + 1)}-${TWO(d.getDate())} ${TWO(d.getHours())}:${TWO(d.getMinutes())}:${TWO(d.getSeconds())}`;
}

function fmtRunTime(iso: string | undefined): string {
  return iso === undefined ? "—" : fmtDateTime(iso);
}

class FetchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const resp = await fetch(url, { headers: { accept: "application/json" } });
  let body: Envelope<T> | null = null;
  try {
    body = (await resp.json()) as Envelope<T>;
  } catch {
    // Non-JSON response, for example an HTML 404.
  }
  if (!resp.ok || !body || body.ok !== true) {
    const code = body?.error?.code;
    const message =
      body?.error?.message ?? `${resp.status} ${resp.statusText}`;
    throw new FetchError(message, resp.status, code);
  }
  if (body.data === undefined) {
    throw new FetchError("envelope missing data field", resp.status);
  }
  return body.data;
}

/** Rows rebuilt from the fold for when no /v1/sessions answer can land (the
 *  server exits with the run). The base URL rides no event, so its cell shows
 *  a dash. */
function sessionSummariesFromFold(fold: RunFold): SessionSummary[] {
  return fold.scenarios.flatMap((sc) =>
    sc.sessions.map((member) => ({
      sessionId: member.sessionId,
      // Fallback lifecycle only: the row badge prefers the scenario outcome.
      status: (sc.finished === undefined || sc.finished.sessionStatus === "completed"
        ? "ended"
        : "failed") as ScenarioStatus,
      createdAt: sc.startedAt,
      // No event marks pool admission; the first step is the nearest fact.
      ...(sc.steps[0] !== undefined ? { startedAt: sc.steps[0].startedAt } : {}),
      ...(sc.finished !== undefined ? { endedAt: sc.finished.ts } : {}),
      feature: sc.feature,
      scenarioName: sc.scenario,
      scenarioInstanceId: sc.scenarioInstanceId,
      persona: member.persona,
      baseUrl: "—",
      ...(sc.finished !== undefined ? { scenarioOutcome: sc.finished.outcome } : {}),
    })),
  );
}

interface HeaderControls {
  setCrumb: (text: string) => void;
  pulse: () => void;
  idle: () => void;
}

function renderAppHeader(): HeaderControls {
  const crumb = el("span", { className: "app-header__crumb" });
  const dot = el("span", { className: "refresh-dot" });
  const header = el(
    "header",
    { className: "app-header" },
    el(
      "h1",
      { className: "app-header__title" },
      el("a", { href: "#/" }, "Attest"),
    ),
    crumb,
    el("span", { className: "app-header__spacer" }),
    el(
      "a",
      {
        className: "app-header__github",
        href: "https://github.com/sageox/attest",
        target: "_blank",
        rel: "noopener noreferrer",
      },
      "github.com/sageox/attest",
    ),
    dot,
  );
  document.body.insertBefore(header, document.body.firstChild);
  return {
    setCrumb(text: string): void {
      crumb.textContent = text;
    },
    pulse(): void {
      // Removing and re-adding the class in one frame does not restart the
      // animation; the forced reflow in between does.
      dot.classList.remove("is-pulsing");
      void dot.offsetWidth;
      dot.classList.add("is-pulsing");
    },
    // The pulse's `forwards` fill latches the dot in its "fresh data" color.
    // Dropping the class returns it to idle once the run is over.
    idle(): void {
      dot.classList.remove("is-pulsing");
    },
  };
}

function renderSessionsList(
  root: HTMLElement,
  header: HeaderControls,
  store: RunStreamStore,
): () => void {
  header.setCrumb("/ sessions");
  clear(root);
  root.dataset["state"] = "sessions";

  const view = el("section", { className: "view" });
  const poolWidget = el("span", {
    className: "pool-widget",
    title: "Session pool: cap · active · queued",
  });
  const titleRow = el(
    "div",
    { className: "view__header" },
    el("h2", { className: "view__title" }, "All sessions"),
    poolWidget,
  );
  const tableHost = el("div", { className: "sessions-host" });
  // The notice strip is a peer of the table, never a replacement: a failed
  // poll must not erase the rows the previous one rendered.
  const noticeHost = el("div", { className: "sessions-notice" });
  view.append(titleRow, noticeHost, tableHost);
  root.append(view);

  // Steps and Cost come from the fold, not the poll, so this view shows the
  // stream's live state: a dead stream leaves those two columns stale while
  // the others keep refreshing.
  const liveBar = el("div", { className: "detail__live" });
  const liveDot = el("span", { className: "detail__live-dot" });
  const liveLabel = el("span", {}, "connecting");
  liveBar.append(liveDot, liveLabel);
  titleRow.append(liveBar);
  const syncLiveState = (): void => {
    const state = store.state();
    liveDot.classList.remove("is-live", "is-ended", "is-failed");
    if (state === "live") liveDot.classList.add("is-live");
    else if (state === "ended") liveDot.classList.add("is-ended");
    else if (state === "failed") liveDot.classList.add("is-failed");
    liveLabel.textContent =
      state === "connecting"
        ? "connecting"
        : state === "live"
          ? "live"
          : state === "ended"
            ? "ended (steps + cost final)"
            : store.failure() === "unreachable"
              ? // The server dies with its run, so a dead port means the run is over.
                "run over — attest exec has exited; steps + cost are stale. Open the report printed in your terminal"
              : "stream failed — steps + cost are stale";
  };
  // Assigned once the poll below exists; a no-op before that, and the
  // assignment site re-checks the store.
  let retirePoll: () => void = () => undefined;
  const syncStore = (): void => {
    syncLiveState();
    // "ended" means `attest exec` is closing the server this view polls.
    if (store.state() === "ended") retirePoll();
  };
  syncStore();
  const unsubscribeStore = store.subscribe(syncStore);

  const renderPoolWidget = (stats: PoolStats | null): void => {
    clear(poolWidget);
    if (stats === null) {
      poolWidget.append(
        el("span", { className: "pool-widget__placeholder" }, "pool —"),
      );
      return;
    }
    poolWidget.append(
      el("span", { className: "pool-widget__label" }, "pool"),
      el(
        "span",
        { className: "pool-widget__metric" },
        el("span", { className: "pool-widget__metric-label" }, "cap"),
        " ",
        String(stats.cap),
      ),
      el(
        "span",
        { className: "pool-widget__metric" },
        el("span", { className: "pool-widget__metric-label" }, "active"),
        " ",
        String(stats.active),
      ),
      el(
        "span",
        {
          className:
            stats.queued > 0
              ? "pool-widget__metric pool-widget__metric--queued"
              : "pool-widget__metric",
        },
        el("span", { className: "pool-widget__metric-label" }, "queued"),
        " ",
        // "callers (slots)" when a queued gang makes the slot count exceed the
        // caller count.
        stats.queuedSlots !== undefined && stats.queuedSlots !== stats.queued
          ? `${stats.queued} (${stats.queuedSlots})`
          : String(stats.queued),
      ),
    );
    if (stats.gangsQueued !== undefined && stats.gangsQueued > 0) {
      poolWidget.append(
        el(
          "span",
          { className: "pool-widget__metric" },
          el("span", { className: "pool-widget__metric-label" }, "gangs"),
          " ",
          String(stats.gangsQueued),
        ),
      );
    }
    // Warn-only signals: the pool never kills.
    if (stats.queueWaitExceeded) {
      poolWidget.append(
        el(
          "span",
          {
            className: "pool-widget__metric pool-widget__metric--warn",
            title:
              "Head of the queue has waited past the warn threshold — capacity may be wedged.",
          },
          "⚠ queue wedged",
        ),
      );
    }
    if (stats.slotHeldExceeded) {
      poolWidget.append(
        el(
          "span",
          {
            className: "pool-widget__metric pool-widget__metric--warn",
            title:
              "A session has held its slot past the warn threshold — possible runaway VM.",
          },
          "⚠ slot held long",
        ),
      );
    }
  };
  renderPoolWidget(null);

  let inFlight = false;
  let stopped = false;
  let pollFailure: string | null = null;
  /** True once run-finished folded: the poll is retired, not merely failing. */
  let runOver = false;
  let haveRows = false;
  /** The last polled payload, kept so the rows can be re-rendered without a
   *  poll when the final fold events land after the last tick. */
  let lastSessions: SessionSummary[] | null = null;
  let rowsFromFold = false;
  const sessionsFromFold = (): SessionSummary[] => sessionSummariesFromFold(store.fold);

  /** Fills a start or end time the poll lacks from the fold; a time the server
   *  stated is kept. */
  const withFoldTimes = (sessions: SessionSummary[]): SessionSummary[] => {
    const foldRows = sessionsFromFold();
    return sessions.map((session) => {
      const foldRow = foldRows.find((row) => row.sessionId === session.sessionId);
      if (foldRow === undefined) return session;
      return {
        ...session,
        ...(session.startedAt === undefined && foldRow.startedAt !== undefined
          ? { startedAt: foldRow.startedAt }
          : {}),
        ...(session.endedAt === undefined && foldRow.endedAt !== undefined
          ? { endedAt: foldRow.endedAt }
          : {}),
      };
    });
  };

  const renderRows = (sessions: SessionSummary[]): void => {
    clear(tableHost);
    haveRows = sessions.length > 0;
    if (sessions.length === 0) {
      tableHost.append(
        el(
          "div",
          { className: "empty" },
          "No sessions yet. This run's sessions appear here within 2s of a scenario bootstrapping.",
        ),
      );
      return;
    }
    // Newest first. ISO-8601 strings sort chronologically.
    const sorted = [...sessions].sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : -1,
    );

    const table = el("table", { className: "sessions" });
    const thead = el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", {}, "SID"),
        el("th", {}, "Status"),
        el("th", {}, "Started"),
        el("th", {}, "Ended"),
        el("th", {}, "Persona"),
        el("th", {}, "Base URL"),
        el("th", { className: "sessions__num" }, "Steps"),
        el("th", { className: "sessions__num" }, "Cost"),
      ),
    );
    const tbody = el("tbody", {});
    for (const s of sorted) {
      const stats = sessionRowStats(store.fold, s.sessionId);
      const headerVm: ScenarioHeaderViewModel = {
        sessionId: s.sessionId,
        status: s.status,
        outcome: s.scenarioOutcome ?? "unknown",
        createdAt: s.createdAt,
        llmTotals: stats.llm,
      };
      const badgeWrapper = document.createElement("span");
      badgeWrapper.innerHTML = scenarioHeadlineBadge(headerVm);
      tbody.append(
        el(
          "tr",
          {},
          el(
            "td",
            { className: "sessions__sid" },
            el("a", { href: `#/sessions/${s.sessionId}` }, s.sessionId),
          ),
          el("td", {}, badgeWrapper),
          el(
            "td",
            { className: "sessions__time" },
            fmtRunTime(s.startedAt),
          ),
          el("td", { className: "sessions__time" }, fmtRunTime(s.endedAt)),
          el("td", {}, s.persona),
          el("td", { className: "mono" }, s.baseUrl),
          el(
            "td",
            { className: "sessions__num" },
            String(stats.operationCount),
          ),
          el(
            "td",
            { className: "sessions__num" },
            fmtLlmCost(stats.llm),
          ),
        ),
      );
    }
    table.append(thead, tbody);
    tableHost.append(table);
  };

  // Rendered from state, so "run over", "poll failing" and "rows on screen"
  // compose into one sentence. The run being over outranks a failed poll:
  // after the server closes, every poll fails.
  const renderNotice = (): void => {
    clear(noticeHost);
    if (runOver) {
      const status = store.fold.finished?.finalizeStatus;
      noticeHost.append(
        el(
          "div",
          { className: "note" },
          `Run complete${status !== undefined ? ` — ${status}` : ""}. attest exec has stopped serving this run, so this list no longer refreshes${haveRows ? (rowsFromFold ? "; the rows below are rebuilt from the run's event stream" : "; the rows below are the last it reported") : ""}. The run's durable record is the report path printed in your terminal.`,
        ),
      );
      return;
    }
    if (pollFailure !== null) {
      noticeHost.append(
        el(
          "div",
          { className: "error" },
          `Failed to load sessions: ${pollFailure}${haveRows ? " — the rows below are the last the server reported" : ""}`,
        ),
      );
    }
  };

  const renderError = (e: unknown): void => {
    pollFailure = e instanceof Error ? e.message : String(e);
    renderNotice();
  };

  const tick = async (): Promise<void> => {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      // allSettled so a failed pool fetch does not blank the sessions list.
      const [sessionsRes, poolRes] = await Promise.allSettled([
        fetchJson<SessionSummary[]>("/v1/sessions"),
        fetchJson<PoolStats>("/v1/pool"),
      ]);
      if (stopped) return;
      if (sessionsRes.status === "fulfilled") {
        renderRows(withFoldTimes(sessionsRes.value));
        header.pulse();
        // A successful poll retracts the last failure.
        lastSessions = sessionsRes.value;
        rowsFromFold = false;
        pollFailure = null;
        renderNotice();
      } else {
        renderError(sessionsRes.reason);
      }
      renderPoolWidget(
        poolRes.status === "fulfilled" ? poolRes.value : null,
      );
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const interval = window.setInterval(() => {
    void tick();
  }, SESSIONS_POLL_MS);

  // `attest exec` closes the dashboard when the run finishes, so every later
  // tick would fail. An in-flight tick is left to land: it may catch the
  // sessions' final statuses.
  retirePoll = (): void => {
    if (runOver) return;
    runOver = true;
    window.clearInterval(interval);
    // One last render so the fold-fed Steps and Cost cells show the final
    // totals: the terminal events land after the last tick. An empty poll does
    // not count as rows to keep, because the page can open before the first
    // session exists and a short run can finish before the next tick.
    if (lastSessions !== null && lastSessions.length > 0) renderRows(withFoldTimes(lastSessions));
    else {
      const rows = sessionsFromFold();
      if (rows.length > 0) {
        rowsFromFold = true;
        renderRows(rows);
      }
    }
    renderNotice();
  };
  // The store may already be terminal when this view mounts; syncStore's own
  // call ran before the assignment above.
  if (store.state() === "ended") retirePoll();

  // The store outlives this view, so only the listener is detached.
  return (): void => {
    stopped = true;
    window.clearInterval(interval);
    unsubscribeStore();
  };
}

function renderSessionDetail(
  root: HTMLElement,
  header: HeaderControls,
  sessionId: string,
  store: RunStreamStore,
): () => void {
  header.setCrumb(`/ sessions / ${sessionId}`);
  clear(root);
  root.dataset["state"] = "detail";

  const view = el("section", { className: "view" });
  const topRow = el(
    "div",
    { className: "view__header" },
    el("a", { href: "#/", className: "view__back" }, "← all sessions"),
  );
  const liveBar = el("div", { className: "detail__live" });
  // A flat strip, not a collapsible `<details>`: this view is one scenario.
  const scenarioHeadline = el("div", { className: "scenario-headline" });
  const screencastPane = el("div", { className: "screencast" });
  const screencastImg = el("img", {
    className: "screencast__img",
    alt: "live SUT screencast",
  });
  const screencastStatus = el(
    "div",
    { className: "screencast__status" },
    "connecting…",
  );
  screencastPane.append(screencastImg, screencastStatus);
  const scenarioBody = el("div", { className: "scenario-body" });
  const runDiagnostics = el("div", { className: "run-diagnostics-host" });
  const scenarioDiagnostics = el("div", { className: "scenario-diagnostics-host" });
  view.append(
    topRow,
    liveBar,
    runDiagnostics,
    screencastPane,
    scenarioHeadline,
    scenarioDiagnostics,
    scenarioBody,
  );
  root.append(view);

  const liveDot = el("span", { className: "detail__live-dot" });
  const liveLabel = el("span", {}, "connecting");
  liveBar.append(liveDot, liveLabel);
  const setLiveState = (
    state: "connecting" | "live" | "ended" | "failed",
  ): void => {
    liveDot.classList.remove("is-live", "is-ended", "is-failed");
    if (state === "live") liveDot.classList.add("is-live");
    else if (state === "ended") liveDot.classList.add("is-ended");
    else if (state === "failed") liveDot.classList.add("is-failed");
    liveLabel.textContent =
      state === "connecting"
        ? "connecting"
        : state === "live"
          ? "live"
          : state === "ended"
            ? "ended (snapshot only)"
            : // Unreachable means the run's own process is gone.
              store.failure() === "unreachable"
              ? "run over — attest exec has exited; open the report printed in your terminal"
              : "stream failed";
  };
  setLiveState("connecting");

  let summary: SessionSummary | null = null;

  /** Records both open and closed: the renderer opens some details by default
   *  (failed steps), so remembering "user closed this" needs an explicit
   *  false. */
  function snapshotOpenState(): Map<string, boolean> {
    const out = new Map<string, boolean>();
    scenarioBody.querySelectorAll("details[data-key]").forEach((d) => {
      const id = d.getAttribute("data-key");
      if (id) out.set(id, d.hasAttribute("open"));
    });
    return out;
  }

  /** Details absent from the snapshot keep the state the renderer chose. */
  function applyOpenState(state: Map<string, boolean>): void {
    scenarioBody.querySelectorAll("details[data-key]").forEach((d) => {
      const id = d.getAttribute("data-key");
      if (!id) return;
      const prev = state.get(id);
      if (prev === undefined) return;
      if (prev) d.setAttribute("open", "");
      else d.removeAttribute("open");
    });
  }

  /** The renderer emits no `data-key`; keys are derived from row content after
   *  each innerHTML write. */
  function tagDetailsKeys(): void {
    let gherkinIdx = 0;
    scenarioBody.querySelectorAll(":scope > * > details").forEach((d) => {
      // Keyed by index, which is stable because rows are only appended.
      if (!d.getAttribute("data-key")) {
        d.setAttribute("data-key", `g-${gherkinIdx}`);
      }
      gherkinIdx += 1;
    });
    scenarioBody.querySelectorAll("details details").forEach((d) => {
      if (d.getAttribute("data-key")) return;
      // Log sections are keyed by the parent verb's seq and the log kind.
      const logKind = d.getAttribute("data-log-kind");
      if (logKind) {
        const parentSeqEl = d.closest("details:not(.log-section)")?.querySelector(".seq");
        const parentSeq = parentSeqEl?.textContent?.trim() ?? "";
        if (parentSeq) {
          d.setAttribute("data-key", `v-${parentSeq}-log-${logKind}`);
          return;
        }
      }
      const seqEl = d.querySelector(".seq");
      const seq = seqEl?.textContent?.trim() ?? "";
      if (seq) {
        d.setAttribute("data-key", `v-${seq}`);
      }
    });
  }

  function rerenderFromLocalModel(): void {
    if (!summary) return;
    const open = snapshotOpenState();
    // The fold is the identity authority. /v1/sessions reports the
    // orchestrator's gang rendezvous key, which the runner run-qualifies as
    // `<runId>:<instanceId>` and no fold lookup matches. The summary field is
    // a last resort before this session's session-ready event has folded.
    const instanceId =
      scenarioInstanceIdForSession(store.fold, summary.sessionId) ?? summary.scenarioInstanceId;
    // Passed so a gang member's page names its own session id.
    const model =
      instanceId !== undefined
        ? scenarioViewModelFromFold(store.fold, instanceId, { sessionId: summary.sessionId })
        : undefined;
    // This strip is the only innerHTML here that bypasses the shared renderer,
    // so the strings it interpolates are escaped.
    const headerVm: ScenarioHeaderViewModel = model?.header ?? {
      sessionId: summary.sessionId,
      status: summary.status,
      outcome: summary.scenarioOutcome ?? "unknown",
      createdAt: summary.createdAt,
      llmTotals: { costUsd: 0, verbCallCount: 0, llmCallCount: 0 },
    };
    scenarioHeadline.innerHTML = `
      ${scenarioHeadlineBadge(headerVm)}
      <span class="grow">${escapeHtml(summary.feature ?? headerVm.feature ?? headerVm.sessionId)}</span>
      <span class="meta">${fmtMs(headerVm.durationMs)}</span>
      <span class="meta">${fmtLlmCost(headerVm.llmTotals)}</span>
    `;
    runDiagnostics.innerHTML = renderRunDiagnosticsHtml(store.fold.finished?.diagnostics ?? []);
    scenarioDiagnostics.innerHTML =
      instanceId !== undefined
        ? renderScenarioDiagnosticsHtml(scenarioDiagnosticsFromFold(store.fold, instanceId))
        : "";
    scenarioBody.innerHTML =
      model !== undefined
        ? renderScenarioBodyHtml(model)
        : `<p class="no-artifact">No scenario activity recorded for this session yet.</p>`;
    tagDetailsKeys();
    applyOpenState(open);
  }

  function rerender(): void {
    rerenderFromLocalModel();
  }

  let stopped = false;
  let pollInterval: number | null = null;

  /** Set once the run's server is gone, so a poll is never armed after it
   *  (bootstrap can finish after run-finished folded). */
  let summaryPollRetired = false;
  function retireSummaryPoll(): void {
    summaryPollRetired = true;
    if (pollInterval !== null) {
      window.clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  function syncLiveState(): void {
    const s = store.state();
    if (s === "live") setLiveState("live");
    else if (s === "connecting") setLiveState("connecting");
    else if (s === "failed") setLiveState("failed");
    else {
      setLiveState("ended");
      // `attest exec` is closing the server this poll reads, and the poll
      // swallows failures, so a surviving tick would only log refused
      // connections.
      retireSummaryPoll();
      // The same server carries the screencast: no frame can arrive again, and
      // a pane left attached would retry a closed port for the life of the tab.
      retireScreencast();
    }
  }
  const unsubscribeStore = store.subscribe(() => {
    if (stopped) return;
    syncLiveState();
    rerender();
  });

  let screencastSse: EventSource | null = null;
  let pendingFrame: ScreencastFrame | null = null;
  let rafHandle: number | null = null;
  let screencastFrameCount = 0;
  let screencastRetryTimer: number | null = null;
  /** Set once the run is over, so a pane is never attached after it
   *  (bootstrap can resolve after run-finished folded). */
  let screencastRetired = false;

  const screencastLog = (...args: unknown[]): void => {
    if (typeof window !== "undefined" && (window.localStorage as Storage | undefined)?.["bddDashboardQuiet"] === "1") {
      return;
    }
    console.log("[screencast]", ...args);
  };

  function setScreencastStatus(text: string, klass = ""): void {
    screencastStatus.textContent = text;
    screencastStatus.className = `screencast__status ${klass}`.trim();
  }

  function paintScreencastFrame(): void {
    rafHandle = null;
    if (pendingFrame === null) return;
    const frame = pendingFrame;
    pendingFrame = null;
    screencastImg.src = `data:image/jpeg;base64,${frame.data}`;
    screencastPane.classList.add("is-streaming");
    setScreencastStatus(`live  ·  ${frame.width}×${frame.height}  ·  #${frame.seq}`, "is-live");
  }

  function attachScreencast(): void {
    if (stopped) return;
    if (screencastRetired) return;
    if (screencastSse) screencastSse.close();
    if (screencastRetryTimer !== null) {
      window.clearTimeout(screencastRetryTimer);
      screencastRetryTimer = null;
    }
    setScreencastStatus("connecting…");
    screencastLog("attach", `/v1/sessions/${sessionId}/_screencast`);
    const source = new EventSource(`/v1/sessions/${sessionId}/_screencast`);
    screencastSse = source;
    source.addEventListener("open", () => {
      if (stopped) return;
      screencastLog("open; readyState=", source.readyState);
    });
    source.addEventListener("frame", (ev) => {
      if (stopped) return;
      // An event already dispatched when the source was closed would repaint
      // the label back to "live".
      if (screencastRetired) return;
      try {
        const frame = JSON.parse(
          (ev as MessageEvent<string>).data,
        ) as ScreencastFrame;
        screencastFrameCount += 1;
        if (screencastFrameCount === 1) {
          screencastLog(
            "first frame",
            `seq=${frame.seq} ${frame.width}×${frame.height}`,
            `${frame.data.length}B base64`,
          );
        }
        pendingFrame = frame;
        if (rafHandle === null) {
          rafHandle = window.requestAnimationFrame(paintScreencastFrame);
        }
      } catch (e) {
        screencastLog("frame parse error", e);
      }
    });
      // Logged, not shown: a status line flickering "dropped 3" would report
      // the watcher's own slow tab as if the run had stuttered.
    source.addEventListener("dropped", (ev) => {
      if (stopped) return;
      screencastLog("dropped", (ev as MessageEvent<string>).data);
    });
    source.addEventListener("message", (ev) => {
      if (stopped) return;
      const data = (ev as MessageEvent<string>).data;
      screencastLog("untyped message", data?.slice(0, 80));
    });
    source.addEventListener("error", () => {
      if (stopped) return;
      // A retry armed after the run is over would dial a dead port forever.
      if (screencastRetired) return;
      screencastLog(
        "error event; readyState=",
        source.readyState,
        "frames so far:",
        screencastFrameCount,
      );
      if (source.readyState !== EventSource.CLOSED) return;
      void fetch(`/v1/sessions/${sessionId}/_screencast`, {
        method: "GET",
        cache: "no-store",
      }).then((resp) => {
        if (stopped) return;
        // The probe can be in flight when the run ends; a late answer must not
        // overwrite the terminal label or arm a retry.
        if (screencastRetired) return;
        screencastLog("error probe →", resp.status);
        void resp.body?.cancel();
        // The server answers 410 for any session that is not `active`,
        // including `pending` and `starting`. So before `active` a 410 means
        // "not yet" and is retried; at `active` or beyond it means this
        // session has no screencast. Once the summary poll is retired the run
        // is over and a session that never reached `active` never will.
        if (resp.status === 410) {
          const notYet =
            !summaryPollRetired &&
            (summary?.status === "pending" || summary?.status === "starting");
          if (!notYet) {
            // A session still `active` is running and simply has no live
            // screencast; "ended" would contradict its RUNNING badge.
            if (summary?.status === "active") {
              setScreencastStatus("no live screencast for this session");
            } else {
              setScreencastStatus("ended (no live screencast)", "is-ended");
            }
            return;
          }
          setScreencastStatus("waiting for the browser…");
          screencastRetryTimer = window.setTimeout(() => {
            attachScreencast();
          }, 1_000);
          return;
        }
        setScreencastStatus(`connecting… (HTTP ${resp.status}, retrying)`);
        screencastRetryTimer = window.setTimeout(() => {
          attachScreencast();
        }, 1_000);
      }).catch((e) => {
        if (stopped) return;
        // Same late-settling window as the resolved path above.
        if (screencastRetired) return;
        screencastLog("error probe rejected", e);
        setScreencastStatus("connecting… (retrying)");
        screencastRetryTimer = window.setTimeout(() => {
          attachScreencast();
        }, 1_000);
      });
    });
  }

  function teardownScreencast(): void {
    if (screencastSse) {
      screencastSse.close();
      screencastSse = null;
    }
    if (screencastRetryTimer !== null) {
      window.clearTimeout(screencastRetryTimer);
      screencastRetryTimer = null;
    }
    if (rafHandle !== null) {
      window.cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
    pendingFrame = null;
  }

  /** Final and idempotent. The last painted frame stays on screen; only the
   *  label changes. */
  function retireScreencast(): void {
    if (screencastRetired) return;
    screencastRetired = true;
    teardownScreencast();
    setScreencastStatus("ended (no live screencast)", "is-ended");
  }

  async function pollSummary(): Promise<void> {
    if (stopped) return;
    try {
      // There is no per-session route, so poll the list and pick this row.
      const sessions = await fetchJson<SessionSummary[]>("/v1/sessions");
      if (stopped) return;
      const next = sessions.find((s) => s.sessionId === sessionId);
      if (next === undefined) return;
      summary = next;
      rerender();
      if (next.status === "ended" || next.status === "failed") {
        // The run stream may still be live, so only the screencast pane goes
        // terminal here. Retired, not just labelled: left attached, the error
        // handler would probe and retry every second for the rest of the run.
        retireScreencast();
      }
    } catch {
      // Swallowed: the event stream is the primary signal.
    }
  }

  function startPoll(): void {
    if (summaryPollRetired) return;
    pollInterval = window.setInterval(() => {
      void pollSummary();
    }, DETAIL_POLL_MS);
  }

  void (async () => {
    try {
      const sessions = await fetchJson<SessionSummary[]>("/v1/sessions");
      if (stopped) return;
      const found = sessions.find((s) => s.sessionId === sessionId);
      if (found === undefined) {
        throw new FetchError(`no session ${sessionId} in this run`, 404, "NOT_FOUND");
      }
      summary = found;
      syncLiveState();
      rerender();
      if (found.status === "ended" || found.status === "failed") {
        setScreencastStatus("ended (no live screencast)", "is-ended");
      } else {
        attachScreencast();
      }
      startPoll();
    } catch (e) {
      if (stopped) return;
      // This view can mount after `attest exec` exited, so the fetch above can
      // never land. A terminal fold is the run's complete record (ADR-007), so
      // when it holds this session the view renders from it. A non-terminal
      // fold proves nothing, so every other failure shows the error below.
      if (store.fold.finished !== undefined) {
        const fromFold = sessionSummariesFromFold(store.fold).find(
          (s) => s.sessionId === sessionId,
        );
        if (fromFold !== undefined) {
          summary = fromFold;
          // The store is terminal here, so this retires the summary poll and
          // the screencast pane.
          syncLiveState();
          rerender();
          return;
        }
      }
      const message = e instanceof Error ? e.message : String(e);
      view.append(el("div", { className: "error" }, `Failed to load session: ${message}`));
      setLiveState("failed");
    }
  })();

  return (): void => {
    stopped = true;
    // The store outlives the view, so only the listener is detached.
    unsubscribeStore();
    teardownScreencast();
    if (pollInterval !== null) {
      window.clearInterval(pollInterval);
      pollInterval = null;
    }
  };
}

interface ParsedRoute {
  view: "list" | "detail";
  sessionId?: string;
}

function parseHash(hash: string): ParsedRoute {
  const path = hash.replace(/^#/, "").replace(/^\//, "");
  if (path === "" || path === "/") return { view: "list" };
  const parts = path.split("/");
  if (parts[0] === "sessions" && parts[1]) {
    return { view: "detail", sessionId: parts[1] };
  }
  return { view: "list" };
}

function bootstrap(): void {
  const root = document.getElementById("app");
  if (!root) {
    document.body.append(
      el(
        "pre",
        { className: "error" },
        "fatal: #app element missing — index.html and bundle.js are out of sync",
      ),
    );
    return;
  }
  const header = renderAppHeader();
  // One stream and fold for both views; it outlives hash navigation, so
  // switching views never replays the run.
  const store = createRunStreamStore();
  // A terminal store means every poll that pulses the dot is retiring. A
  // successful poll after a corrupt-stream failure may still pulse it.
  const headerIdleOnTerminal = (): void => {
    const state = store.state();
    if (state === "ended" || state === "failed") header.idle();
  };
  store.subscribe(headerIdleOnTerminal);
  headerIdleOnTerminal();
  let teardown: (() => void) | null = null;

  const renderForHash = (): void => {
    if (teardown) {
      teardown();
      teardown = null;
    }
    const route = parseHash(window.location.hash);
    if (route.view === "detail" && route.sessionId) {
      teardown = renderSessionDetail(root, header, route.sessionId, store);
    } else {
      teardown = renderSessionsList(root, header, store);
    }
  };

  window.addEventListener("hashchange", renderForHash);
  renderForHash();
}

bootstrap();
