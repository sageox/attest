/**
 * The fallback page served at `/` when the built SPA is not installed. It
 * drives the same `GET /v1/events?since=<seq>` stream as the real SPA, and
 * every terminal state resolves to a sentence naming what happened and where
 * the durable record is; it never ends on a spinner.
 *
 * `EventSource.readyState === CLOSED` is not the general "stream is gone"
 * signal: a connection reaches CLOSED only on a failed handshake or the page's
 * own `close()`. A dropped socket (`attest exec` dying mid-run) is a network
 * error the browser retries forever in CONNECTING. So `onerror` reports both
 * shapes, and the page closes the stream itself once `run-finished` arrives.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model
 */

/**
 * `JSON.stringify` alone is not enough inside an inline `<script>`: a `<` in
 * the value can spell `</script>`, which ends the script regardless of
 * JavaScript quoting. Escaping every `<` as `\\u003c` keeps the literal
 * identical as JavaScript.
 */
function jsLiteral(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/</g, "\\u003c");
}

export interface PlaceholderPageOptions {
  /** Where run directories are written, so the page can name the report file
   *  once `run-started` tells it the run id. Null when the run persists nothing. */
  runsRoot: string | null;
  /**
   * The directories searched for the built SPA that held none. When present,
   * the page states that this is the degraded view and why.
   */
  bundleSearched?: readonly string[];
}

/** Run roots and install paths are user-supplied strings; a `<` in one is markup. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function degradedNotice(searched: readonly string[] | undefined): string {
  if (searched === undefined || searched.length === 0) {
    return `<p class="note">Fallback view — the built dashboard bundle is not available here.</p>`;
  }
  const where = searched.map((dir) => `<code>${escapeHtml(dir)}</code>`).join(", ");
  return `<p class="note missing"><strong>The dashboard bundle is missing — this is the fallback view, not the dashboard.</strong><br>
Looked in ${where}. Reinstall <code>@sageox/attest</code>, or build it in a checkout with <code>node src/dashboard/spa/build.mjs</code>. The run below is live either way, and its record is written regardless.</p>`;
}

/** Self-contained: no external fetches. */
export function placeholderPage(opts: PlaceholderPageOptions): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Attest run</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
         margin: 0; padding: 24px; }
  h1 { font-size: 15px; margin: 0 0 4px; letter-spacing: .08em; text-transform: uppercase; }
  .note { opacity: .65; margin: 0 0 20px; }
  .note.missing { opacity: 1; color: #8a5300; border-left: 3px solid currentColor;
                  padding: 10px 12px; }
  .state { padding: 10px 12px; border-left: 3px solid currentColor; margin-bottom: 20px; }
  .state.done { color: #1a7f37; }
  .state.bad { color: #b3261e; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; margin: 0 0 20px; }
  dt { opacity: .65; }
  dd { margin: 0; }
  ol { margin: 0; padding-left: 20px; max-height: 45vh; overflow-y: auto; }
  li { white-space: pre-wrap; }
  li.failed { color: #b3261e; }
  code { word-break: break-all; }
</style>
</head>
<body>
<h1>Attest</h1>
${degradedNotice(opts.bundleSearched)}
<div class="state" id="state">Connecting to the run stream…</div>
<dl>
  <dt>run</dt><dd id="run">—</dd>
  <dt>scenarios</dt><dd id="scenarios">0 started · 0 finished</dd>
  <dt>steps</dt><dd id="steps">0 finished</dd>
  <dt>report</dt><dd id="report">written when the run finishes</dd>
</dl>
<ol id="log"></ol>
<script>
(function () {
  var RUNS_ROOT = ${jsLiteral(opts.runsRoot)};
  var el = function (id) { return document.getElementById(id); };
  var counts = { started: 0, finished: 0, steps: 0 };
  var lastSeq = 0;
  var terminal = false;

  function setState(text, cls) {
    var node = el("state");
    node.textContent = text;
    node.className = "state" + (cls ? " " + cls : "");
  }

  function log(text, cls) {
    var li = document.createElement("li");
    li.textContent = text;
    if (cls) li.className = cls;
    var list = el("log");
    list.appendChild(li);
    list.scrollTop = list.scrollHeight;
  }

  function apply(ev) {
    lastSeq = ev.seq;
    if (ev.kind === "run-started") {
      el("run").textContent = ev.runId;
      if (RUNS_ROOT !== null) {
        el("report").innerHTML = "";
        var code = document.createElement("code");
        code.textContent = RUNS_ROOT + "/" + ev.runId + "/run-report.json";
        el("report").appendChild(code);
      } else {
        el("report").textContent = "not persisted (no runs root)";
      }
      setState("Run in progress…");
    } else if (ev.kind === "scenario-started") {
      counts.started += 1;
      log("▶ " + ev.feature + " — " + ev.scenario);
    } else if (ev.kind === "step-finished") {
      counts.steps += 1;
    } else if (ev.kind === "scenario-finished") {
      counts.finished += 1;
      log((ev.outcome === "passed" ? "✓ " : "✗ ") + ev.scenarioInstanceId + " — " + ev.outcome,
          ev.outcome === "passed" ? "" : "failed");
    } else if (ev.kind === "run-finished") {
      terminal = true;
      setState("Run complete — " + ev.finalizeStatus + ". The report above is the durable record.",
               ev.finalizeStatus === "passed" ? "done" : "bad");
      // Close OUR side too. The server ends the stream here, and a browser
      // treats that end as a network error it should retry — so a page that did
      // not close would reconnect to a finished run forever.
      source.close();
    }
    el("scenarios").textContent = counts.started + " started · " + counts.finished + " finished";
    el("steps").textContent = counts.steps + " finished";
  }

  // since=0 replays the whole journal, so a page opened late — or reloaded —
  // sees the entire run, not just what happens next.
  var source = new EventSource("/v1/events?since=0");
  source.onmessage = function (message) {
    try { apply(JSON.parse(message.data)); } catch (err) { /* a malformed frame is not the run's problem */ }
  };
  source.onopen = function () {
    // Reconnected (or connected for the first time). Undo whatever failure text
    // a previous drop left on screen; the frames replayed from our cursor are
    // about to bring the counts back up to date.
    if (terminal) return;
    setState(lastSeq === 0 ? "Waiting for the run to start…" : "Run in progress…");
  };

  source.onerror = function () {
    // The run ended and we closed the stream ourselves — nothing to report.
    if (terminal) return;
    // CLOSED means the browser gave up (a failed handshake, or our own close);
    // CONNECTING means it is retrying a dropped connection, forever, whether or
    // not anything is still listening. Both are the same news to the user: the
    // live view is not live. Neither may leave "Run in progress…" on screen.
    var dead = source.readyState === EventSource.CLOSED;
    if (lastSeq === 0) {
      setState(
        (dead ? "Cannot reach the run stream" : "Cannot reach the run stream — retrying") +
        ". attest exec may have exited before this page loaded; check the terminal.",
        "bad"
      );
      return;
    }
    setState(
      (dead ? "The run stream ended" : "Lost the run stream — retrying") +
      " after event " + lastSeq + " without a run-finished event — " +
      "the run exited early, or attest exec is gone. Check the terminal, and the report path above.",
      "bad"
    );
  };
})();
</script>
</body>
</html>
`;
}
