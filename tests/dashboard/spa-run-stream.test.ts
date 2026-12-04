// The harness's fake DOM stores `innerHTML` as a string instead of parsing it,
// so these tests assert on the HTML the SPA writes. The details open/closed
// preservation across re-renders needs a parsing DOM and is not covered here.

import { beforeAll, describe, expect, it } from "vitest";

import type { RunEvent } from "../../src/contracts/index.js";
import { RunEventEmitter } from "../../src/events/index.js";
import { must } from "../helpers/must.js";
import {
  GAVE_UP,
  type Mounted,
  RETRYING,
  RawResponse,
  byClass,
  mount,
  prepareSpaBundle,
  textOf,
  walk,
  writtenHtml,
} from "./spa-harness.js";

beforeAll(() => prepareSpaBundle(), 60_000);

const INSTANCE = "checkout-cart--add-a-widget";
const SID = "sid_tina";
const GANG_SID = "sid_marcus";

// `gang` adds a second persona to the same scenario: one scenario body, two
// sessions.
function runEvents(gang = false): RunEvent[] {
  let now = Date.UTC(2026, 7, 26, 12, 0, 0);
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
  });
  emitter.emit({
    kind: "scenario-started",
    scenarioInstanceId: INSTANCE,
    feature: "checkout/cart.feature",
    scenario: "Add a widget",
    rule: null,
    personas: gang ? ["tina", "marcus"] : ["tina"],
  });
  emitter.emit({
    kind: "session-ready",
    scenarioInstanceId: INSTANCE,
    persona: "tina",
    sessionId: SID,
    baseRelease: "attest-base-2026.08",
  });
  if (gang) {
    emitter.emit({
      kind: "session-ready",
      scenarioInstanceId: INSTANCE,
      persona: "marcus",
      sessionId: GANG_SID,
      baseRelease: "attest-base-2026.08",
    });
  }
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
    operation: {
      call: { surface: "web", module: "cart", verb: "openCart" },
      status: "passed",
      durationMs: 40,
      diagnostics: [],
      evidence: [{ kind: "screenshot", path: "web/001-openCart.png" }],
      checks: [
        { check: "the cart is empty", expr: ".count == 0", outcome: "passed", actual: null },
      ],
      envelope: {
        version: 1,
        status: "completed",
        data: { ok: true },
        diagnostics: [],
        evidence: [],
        llm: [
          {
            promptTokens: 120,
            completionTokens: 40,
            reasoningTokens: 0,
            cachedInputTokens: 0,
            inferenceTimeMs: 950,
            model: "anthropic/claude-sonnet-5",
          },
        ],
        subActions: [],
        timing: {
          startedAt: new Date(Date.UTC(2026, 7, 26, 12, 0, 0)).toISOString(),
          durationMs: 40,
        },
      },
    },
  });
  emitter.emit({
    kind: "step-finished",
    scenarioInstanceId: INSTANCE,
    status: "passed",
    durationMs: 120,
  });
  emitter.emit({
    kind: "scenario-finished",
    scenarioInstanceId: INSTANCE,
    outcome: "passed",
    sessionStatus: "completed",
    diagnostics: [],
  });
  emitter.emit({
    kind: "run-finished",
    finalizeStatus: "passed",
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

const EVENTS = runEvents();
const SESSION_ROW = {
  sessionId: SID,
  status: "active",
  createdAt: new Date(Date.UTC(2026, 7, 26, 12, 0, 0)).toISOString(),
  feature: "checkout/cart.feature",
  scenarioName: "Add a widget",
  // /v1/sessions reports the run-qualified `<runId>:<instanceId>`, not the bare
  // id the events carry, so the SPA has to join session to scenario through the
  // fold's session-ready facts.
  scenarioInstanceId: `run-fixture:${INSTANCE}`,
  persona: "tina",
  baseUrl: "https://app.example.com",
};

// The scenario still passes; the only record of the lost capture is a
// warning-severity diagnostic on `scenario-finished`.
const EVENTS_WITH_LOST_CAPTURE: RunEvent[] = EVENTS.map((event) =>
  event.kind === "scenario-finished"
    ? {
        ...event,
        diagnostics: [
          {
            severity: "warning" as const,
            code: "attest.runner.evidence-pull-failed",
            message:
              "evidence ref web/001-openCart.png has no bytes under the run directory — the pull failed: ENOSPC",
          },
        ],
      }
    : event,
);

const DETAIL_ROUTES = {
  "/v1/sessions": [SESSION_ROW],
  "/v1/pool": { cap: 2, active: 1, queued: 0 },
};

const GANG_EVENTS = runEvents(true);
const GANG_ROUTES = {
  "/v1/sessions": [SESSION_ROW, { ...SESSION_ROW, sessionId: GANG_SID, persona: "marcus" }],
  "/v1/pool": { cap: 2, active: 2, queued: 0 },
};

async function mountDetail(): Promise<Mounted> {
  const page = mount({ hash: `#/sessions/${SID}`, routes: DETAIL_ROUTES });
  await page.flush();
  return page;
}

function liveLabel(page: Mounted): string {
  return textOf(must(byClass(page.root, "detail__live")[0]));
}

describe("the SPA's one EventSource, folded client-side", () => {
  it("aFinishedRunClosesTheStreamSoTheBrowserStopsReconnectingToIt", async () => {
    // The server ends the stream after `run-finished`. A browser reads that end as
    // a network error and retries forever unless the page closes its own side.
    const page = await mountDetail();
    for (const event of EVENTS) page.emit(event);
    expect(page.source().closed).toBe(true);
    expect(liveLabel(page)).toContain("ended (snapshot only)");

    page.fail(GAVE_UP);
    page.advance(60_000);
    expect(page.sources).toHaveLength(1);
    expect(liveLabel(page)).toContain("ended (snapshot only)");
  });

  it("aFailedHandshakeReattachesFromTheFoldsOwnCursorNotAFreshFold", async () => {
    // readyState CLOSED means the browser gave up, so reconnecting is the page's
    // job. It must resume from the fold it holds: the reducer refuses both a gap
    // and a replay.
    const page = await mountDetail();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    expect(page.source().url).toBe("/v1/events?since=0");

    page.fail(GAVE_UP);
    expect(liveLabel(page)).toContain("connecting");
    expect(page.sources).toHaveLength(1); // not yet — the retry is delayed
    page.advance(1_000);
    expect(page.sources).toHaveLength(2);
    expect(page.source().url).toBe("/v1/events?since=3");

    for (const event of EVENTS.slice(3)) page.emit(event);
    expect(liveLabel(page)).toContain("ended (snapshot only)");
  });

  it("aTransportBlipIsLeftToTheBrowsersOwnReconnectRatherThanRacingIt", async () => {
    // CONNECTING after an error means the browser is already re-establishing with
    // its Last-Event-ID. A second source here would hand the fold a replay.
    const page = await mountDetail();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    page.fail(RETRYING);
    page.advance(14_000);
    expect(page.sources).toHaveLength(1);
    expect(liveLabel(page)).toContain("connecting");

    page.open();
    expect(liveLabel(page)).toContain("live");
    page.advance(120_000);
    expect(page.sources).toHaveLength(1);
  });

  it("aCorruptStreamSurfacesFailedInsteadOfRenderingASilentlyWrongView", async () => {
    // A gap folds to a structurally valid but wrong view, so the reducer throws
    // and the store must stop.
    const page = await mountDetail();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    const skipped = must(EVENTS[4]); // seq 5 delivered where seq 4 is due
    page.emit(skipped as unknown as Record<string, unknown>);

    expect(liveLabel(page)).toContain("stream failed");
    expect(page.source().closed).toBe(true);
    page.advance(60_000);
    expect(page.sources).toHaveLength(1);
  });

  it("aMalformedFrameIsSkippedRatherThanPoisoningTheFold", async () => {
    const page = await mountDetail();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    page.emitRaw("{not json");
    expect(liveLabel(page)).not.toContain("stream failed");
    for (const event of EVENTS.slice(3)) page.emit(event);
    expect(liveLabel(page)).toContain("ended (snapshot only)");
  });
});

describe("the detail view renders the fold it holds", () => {
  it("everyFoldedEventRerendersTheScenarioBodyFromTheSharedReducer", async () => {
    const page = await mountDetail();
    expect(writtenHtml(page.root)).toContain("No scenario activity recorded");

    for (const event of EVENTS.slice(0, 4)) page.emit(event);
    const midRun = writtenHtml(page.root);
    expect(midRun).toContain("Given tina has an empty cart");
    expect(midRun).toContain(">RUNNING</span>");
    // The pull is a teardown step, so a mid-run evidence ref is not a failure.
    for (const event of EVENTS.slice(4, 6)) page.emit(event);
    const withEvidence = writtenHtml(page.root);
    expect(withEvidence).toContain("web/001-openCart.png");
    expect(withEvidence).not.toContain("did not land");
  });

  it("aRunLevelDiagnosticStripSaysTheJournalReplayIsOnlyAPrefix", async () => {
    const page = await mountDetail();
    for (const event of EVENTS) page.emit(event);
    const html = writtenHtml(page.root);
    expect(html).toContain("attest.runner.journal-write-failed");
    expect(html).toContain("strict prefix of this run");
  });

  it("aPassingScenariosLostCaptureIsNamedByTheDiagnosticTheGapRowPointsAt", async () => {
    // The failure headline filters to error severity, so a warning-severity
    // `attest.runner.evidence-pull-failed` shows only in the scenario-diagnostics
    // strip.
    const page = await mountDetail();
    for (const event of EVENTS_WITH_LOST_CAPTURE) {
      page.emit(event as unknown as Record<string, unknown>);
    }
    const html = writtenHtml(page.root);
    expect(html).toContain("recorded but did not land");
    expect(html).toContain("Scenario diagnostic · warning · attest.runner.evidence-pull-failed");
    expect(html).toContain("web/001-openCart.png has no bytes under the run directory");
    expect(html).toContain("ENOSPC");
  });

  it("aGangMembersPageIdentifiesItsOwnSessionNotTheFirstOneThatBooted", async () => {
    // A gang scenario has one view model with several sessions, so the session id
    // must come from the route, not `sessions[0]`.
    const page = mount({ hash: `#/sessions/${GANG_SID}`, routes: GANG_ROUTES });
    await page.flush();
    for (const event of GANG_EVENTS) page.emit(event);
    const html = writtenHtml(page.root);
    expect(html).toContain(`<dt>Session id</dt><dd><code>${GANG_SID}</code></dd>`);
    expect(html).not.toContain(`<dt>Session id</dt><dd><code>${SID}</code></dd>`);
    expect(html).toContain("Personas in this scenario:");
  });

  it("aDetailMountedAfterTheServerExitedRendersTheSessionFromTheFold", async () => {
    // A terminal fold is the run's complete record (ADR-007), so a detail mounted
    // after the server closed renders from it instead of failing its /v1/sessions
    // fetch.
    const routes: Record<string, unknown> = { ...DETAIL_ROUTES };
    const page = mount({ hash: "#/", routes });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event); // …through run-finished
    routes["/v1/sessions"] = new Error("Failed to fetch");
    routes["/v1/pool"] = new Error("Failed to fetch");

    page.navigate(`#/sessions/${SID}`);
    await page.flush();

    const html = writtenHtml(page.root);
    expect(html).toContain("Given tina has an empty cart");
    expect(html).toContain("openCart");
    expect(html).toContain("the cart is empty");
    expect(html).toContain("web/001-openCart.png");
    expect(textOf(page.root)).not.toContain("Failed to load session");
    expect(liveLabel(page)).toContain("ended (snapshot only)");
    const screencastStatus = must(byClass(page.root, "screencast__status")[0]);
    expect(textOf(screencastStatus)).toBe("ended (no live screencast)");
    expect(page.screencasts).toHaveLength(0);
    const polled = page.polls().length;
    page.advance(120_000);
    await page.flush();
    expect(page.polls()).toHaveLength(polled);
  });

  it("aSessionIdThisRunNeverHadFailsTheViewInsteadOfSpinning", async () => {
    // Attest has no GET /v1/sessions/<sid>; the view polls the list and picks its
    // row.
    const page = mount({ hash: "#/sessions/sid_ghost", routes: DETAIL_ROUTES });
    await page.flush();
    expect(page.requested).toContain("/v1/sessions");
    expect(textOf(page.root)).toContain("Failed to load session: no session sid_ghost in this run");
    expect(liveLabel(page)).toContain("stream failed");
  });
});

describe("the sessions list derives its Steps and Cost cells from the fold", () => {
  it("aPersonasOperationCountAndUnpricedCostComeOffTheClientFold", async () => {
    const page = mount({ hash: "#/", routes: DETAIL_ROUTES });
    await page.flush();
    for (const event of EVENTS) page.emit(event);
    // The list re-renders on its own 2s poll tick, not on stream events.
    page.advance(2_000);
    await page.flush();

    const cells = byClass(page.root, "sessions__num").map(textOf);
    // The fold prices the record against src/events/pricing.ts: 120 x $2/M in +
    // 40 x $10/M out = $0.00064, which fmtUsd renders as "$0.0006".
    expect(cells).toEqual(["Steps", "Cost", "1", "$0.0006"]);
    expect(textOf(page.root)).toContain(SID);
  });

  it("aDeadStreamMarksThoseTwoCellsStaleWhileTheRestOfTheRowKeepsRefreshing", async () => {
    // Steps and Cost come off the fold. The /v1/sessions poll keeps succeeding
    // after the stream dies, so the other cells stay current while those two freeze.
    const page = mount({ hash: "#/", routes: DETAIL_ROUTES });
    await page.flush();
    expect(liveLabel(page)).toContain("connecting");
    page.open();
    expect(liveLabel(page)).toContain("live");

    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    page.emit(must(EVENTS[4]) as unknown as Record<string, unknown>); // a gap
    expect(liveLabel(page)).toContain("stream failed");
    expect(liveLabel(page)).toContain("steps + cost are stale");

    // The marker has to survive the poll tick that re-renders the row.
    page.advance(2_000);
    await page.flush();
    expect(textOf(page.root)).toContain(SID);
    expect(liveLabel(page)).toContain("steps + cost are stale");
  });

  it("aFinishedRunSaysTheTwoFoldCellsAreFinalRatherThanFrozen", async () => {
    const page = mount({ hash: "#/", routes: DETAIL_ROUTES });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);
    expect(liveLabel(page)).toContain("ended (steps + cost final)");
    expect(liveLabel(page)).not.toContain("stale");
  });

  it("aFailedSessionsFetchSaysSoInsteadOfBlankingTheTable", async () => {
    const page = mount({ hash: "#/", routes: { "/v1/pool": { cap: 1, active: 0, queued: 0 } } });
    await page.flush();
    expect(textOf(page.root)).toContain("Failed to load sessions");
  });
});

// Restated here so the expectations hold in whatever timezone the suite runs.
function localDateTime(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

describe("the sessions list says when each session ran, not when it queued", () => {
  const QUEUED_AT = new Date(Date.UTC(2026, 7, 26, 12, 0, 0)).toISOString();
  const ADMITTED_AT = new Date(Date.UTC(2026, 7, 26, 12, 4, 30)).toISOString();
  const ENDED_AT = new Date(Date.UTC(2026, 7, 26, 12, 6, 15)).toISOString();

  it("startedIsPoolAdmissionAndEndedFollowsIt", async () => {
    const routes = {
      "/v1/sessions": [
        { ...SESSION_ROW, status: "ended", startedAt: ADMITTED_AT, endedAt: ENDED_AT },
        { ...SESSION_ROW, sessionId: GANG_SID, status: "pending", createdAt: QUEUED_AT },
      ],
      "/v1/pool": { cap: 1, active: 0, queued: 1 },
    };
    const page = mount({ hash: "#/", routes });
    await page.flush();

    const headers = walk(page.root)
      .filter((n) => n.tagName === "th")
      .map(textOf);
    expect(headers.slice(2, 4)).toEqual(["Started", "Ended"]);
    // Both rows share createdAt, so the order is not asserted.
    const cells = byClass(page.root, "sessions__time").map(textOf);
    expect(cells).toHaveLength(4);
    const rows = [cells.slice(0, 2), cells.slice(2, 4)];
    expect(rows).toContainEqual([localDateTime(ADMITTED_AT), localDateTime(ENDED_AT)]);
    expect(rows).toContainEqual(["—", "—"]);
    expect(cells).not.toContain(localDateTime(QUEUED_AT));
  });

  it("aRunEndingAfterTheLastPollFillsTheEndedCellFromTheFold", async () => {
    // The last poll landed while the session was still running, so the Ended cell
    // has to come from the fold's own end time.
    const routes = {
      ...DETAIL_ROUTES,
      "/v1/sessions": [{ ...SESSION_ROW, startedAt: ADMITTED_AT }],
    };
    const page = mount({ hash: "#/", routes });
    await page.flush();
    expect(byClass(page.root, "sessions__time").map(textOf)).toEqual([
      localDateTime(ADMITTED_AT),
      "—",
    ]);

    page.open();
    for (const event of EVENTS) page.emit(event);

    const finished = must(EVENTS.find((e) => e.kind === "scenario-finished"));
    expect(byClass(page.root, "sessions__time").map(textOf)).toEqual([
      localDateTime(ADMITTED_AT),
      localDateTime(finished.ts),
    ]);
    expect(textOf(page.root)).toContain("the rows below are the last it reported");
  });

  it("aPollInFlightAtRunEndThatLandsAfterItKeepsTheFoldsEndedTime", async () => {
    // The poll's answer lands after run-finished retired the poll; rendering it
    // as-is would erase the Ended time.
    const routes: Record<string, unknown> = {
      ...DETAIL_ROUTES,
      "/v1/sessions": [{ ...SESSION_ROW, startedAt: ADMITTED_AT }],
    };
    const page = mount({ hash: "#/", routes });
    await page.flush();
    page.open();

    let answer: (rows: unknown) => void = () => undefined;
    routes["/v1/sessions"] = new Promise((resolve) => {
      answer = resolve;
    });
    page.advance(2_000); // the next tick goes out and is held in flight
    await page.flush();
    for (const event of EVENTS) page.emit(event);
    answer([{ ...SESSION_ROW, startedAt: ADMITTED_AT }]);
    await page.flush();

    const finished = must(EVENTS.find((e) => e.kind === "scenario-finished"));
    expect(byClass(page.root, "sessions__time").map(textOf)).toEqual([
      localDateTime(ADMITTED_AT),
      localDateTime(finished.ts),
    ]);
  });

  it("rowsRebuiltFromTheFoldStartAtTheFirstStepAndEndAtScenarioFinished", async () => {
    const routes: Record<string, unknown> = { ...DETAIL_ROUTES };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);
    routes["/v1/sessions"] = new Error("Failed to fetch");
    routes["/v1/pool"] = new Error("Failed to fetch");

    page.navigate("#/");
    await page.flush();

    const stepStarted = must(EVENTS.find((e) => e.kind === "step-started"));
    const finished = must(EVENTS.find((e) => e.kind === "scenario-finished"));
    expect(byClass(page.root, "sessions__time").map(textOf)).toEqual([
      localDateTime(stepStarted.ts),
      localDateTime(finished.ts),
    ]);
  });
});

// `attest exec` closes the dashboard the moment the run finishes, so the polls
// outlive the server unless they are retired.

describe("the sessions list ends the run the way the run ended", () => {
  function mountList(): { page: Mounted; routes: Record<string, unknown> } {
    const routes: Record<string, unknown> = {
      "/v1/sessions": [SESSION_ROW],
      "/v1/pool": { cap: 2, active: 1, queued: 0 },
    };
    return { page: mount({ hash: "#/", routes }), routes };
  }

  function killServer(routes: Record<string, unknown>): void {
    routes["/v1/sessions"] = new Error("Failed to fetch");
    routes["/v1/pool"] = new Error("Failed to fetch");
  }

  it("aFinishedRunRetiresThePollSoTheServersExitCannotEraseTheRun", async () => {
    const { page, routes } = mountList();
    await page.flush();
    page.open();
    expect(textOf(page.root)).toContain(SID);

    for (const event of EVENTS) page.emit(event); // …through run-finished
    killServer(routes);
    const polled = page.requested.length;

    page.advance(120_000);
    await page.flush();

    expect(page.requested).toHaveLength(polled);
    expect(textOf(page.root)).toContain(SID);
    expect(textOf(page.root)).not.toContain("Failed to load sessions");
    expect(textOf(page.root)).toContain("Run complete — passed");
    expect(textOf(page.root)).toContain("no longer refreshes");
    expect(liveLabel(page)).toContain("ended (steps + cost final)");
  });

  it("theHeaderRefreshDotStopsClaimingFreshnessOnceTheRunIsOver", async () => {
    // pulse() latches `is-pulsing` and relies on the next successful poll to
    // re-pulse it, so retiring the polls must also clear it.
    const { page } = mountList();
    await page.flush();
    page.open();
    const dot = must(byClass(page.body, "refresh-dot")[0]);
    expect(dot.className).toContain("is-pulsing"); // the mount's own first poll

    for (const event of EVENTS) page.emit(event);
    expect(dot.className).not.toContain("is-pulsing");

    page.advance(120_000);
    await page.flush();
    expect(dot.className).not.toContain("is-pulsing");
  });

  it("aListMountedAfterTheServerExitedRebuildsItsFinalRowsFromTheFold", async () => {
    // A list mounted after the run ended cannot poll the closed port, so its final
    // rows render from the fold (ADR-007).
    const routes: Record<string, unknown> = { ...DETAIL_ROUTES };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);
    killServer(routes);

    page.navigate("#/");
    await page.flush();

    expect(textOf(page.root)).toContain(SID);
    expect(writtenHtml(page.root)).toContain(">PASSED<");
    const cells = byClass(page.root, "sessions__num").map(textOf);
    expect(cells).toEqual(["Steps", "Cost", "1", "$0.0006"]);
    expect(liveLabel(page)).toContain("ended (steps + cost final)");
    expect(textOf(page.root)).toContain("rebuilt from the run's event stream");
    expect(textOf(page.root)).not.toContain("Failed to load sessions");
    expect(textOf(page.root)).not.toContain("No sessions yet");

    const polled = page.polls().length;
    page.advance(120_000);
    await page.flush();
    expect(page.polls()).toHaveLength(polled);
  });

  it("aRunShorterThanOnePollRebuildsItsRowsFromTheFoldToo", async () => {
    // `attest exec --open` opens this page before the first session is
    // provisioned, so the only poll may honestly answer []. An empty poll result
    // must not win over the fold's rows.
    const routes: Record<string, unknown> = {
      "/v1/sessions": [],
      "/v1/pool": { cap: 2, active: 0, queued: 0 },
    };
    const page = mount({ hash: "#/", routes });
    await page.flush(); // the empty poll lands
    expect(textOf(page.root)).toContain("No sessions yet");

    page.open();
    for (const event of EVENTS) page.emit(event); // …through run-finished
    killServer(routes);
    page.advance(120_000);
    await page.flush();

    expect(textOf(page.root)).not.toContain("No sessions yet");
    expect(textOf(page.root)).toContain(SID);
    expect(writtenHtml(page.root)).toContain(">PASSED<");
    expect(byClass(page.root, "sessions__num").map(textOf)).toEqual([
      "Steps",
      "Cost",
      "1",
      "$0.0006",
    ]);
    expect(textOf(page.root)).toContain("Run complete — passed");
    expect(textOf(page.root)).toContain("rebuilt from the run's event stream");
    expect(liveLabel(page)).toContain("ended (steps + cost final)");
  });

  it("aFailedPollLeavesTheRowsStandingAndRetractsTheNoticeWhenItRecovers", async () => {
    const { page, routes } = mountList();
    await page.flush();
    page.open();
    for (const event of EVENTS.slice(0, 7)) page.emit(event); // no run-finished
    page.advance(2_000);
    await page.flush();
    expect(textOf(page.root)).toContain(SID);

    routes["/v1/sessions"] = new Error("Failed to fetch");
    page.advance(2_000);
    await page.flush();
    expect(textOf(page.root)).toContain("Failed to load sessions");
    expect(textOf(page.root)).toContain("Failed to fetch");
    expect(textOf(page.root)).toContain("the last the server reported");
    expect(textOf(page.root)).toContain(SID);
    expect(byClass(page.root, "sessions")).toHaveLength(1);

    routes["/v1/sessions"] = [SESSION_ROW];
    page.advance(2_000);
    await page.flush();
    expect(textOf(page.root)).not.toContain("Failed to load sessions");
  });

  it("aRunThatDiesWithoutATerminalEventStopsSpinningAndSaysExecIsGone", async () => {
    // The stream stops without run-finished. A browser retries a refused
    // connection forever with readyState CONNECTING, so that state has to be bounded.
    const { page, routes } = mountList();
    await page.flush();
    page.open();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    expect(liveLabel(page)).toContain("live");

    killServer(routes);
    page.fail(RETRYING);
    expect(liveLabel(page)).toContain("connecting");

    // Still inside the window: giving up here would call a laptop waking from
    // sleep a dead run.
    page.advance(14_000);
    await page.flush();
    expect(liveLabel(page)).toContain("connecting");
    expect(page.source().closed).toBe(false);

    page.advance(2_000);
    await page.flush();
    // The server dies with its run, so a loopback port that stopped answering
    // means the run is over.
    expect(liveLabel(page)).toContain("run over — attest exec has exited");
    expect(liveLabel(page)).toContain("report printed in your terminal");
    expect(page.source().closed).toBe(true);
    const opened = page.sources.length;
    page.advance(60_000);
    expect(page.sources).toHaveLength(opened);
  });

  it("aTransportBlipThatRecoversInsideTheWindowIsNeverCalledUnreachable", async () => {
    const { page } = mountList();
    await page.flush();
    page.open();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);

    page.fail(RETRYING);
    page.advance(10_000);
    page.open(); // the browser got through again
    expect(liveLabel(page)).toContain("live");

    // The window belongs to the outage, not the connection: a stream healthy for
    // a minute must not inherit the countdown the blip started.
    page.advance(120_000);
    await page.flush();
    expect(liveLabel(page)).toContain("live");
    expect(page.source().closed).toBe(false);
  });
});

describe("the session detail view ends the run the way the run ended", () => {
  it("aFinishedRunRetiresTheSummaryPollAgainstAServerThatIsGone", async () => {
    const routes: Record<string, unknown> = { ...DETAIL_ROUTES };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);
    routes["/v1/sessions"] = new Error("Failed to fetch");
    const polled = page.polls().length;

    page.advance(120_000);
    await page.flush();

    // Counted over the summary polls alone: the screencast pane runs its own
    // probe/retry loop with a separate lifecycle.
    expect(page.polls()).toHaveLength(polled);
    expect(liveLabel(page)).toContain("ended (snapshot only)");
    expect(writtenHtml(page.root)).toContain("PASSED");
  });

  it("aStreamThatStopsAnsweringLeavesTheDetailViewSayingTheRunIsOver", async () => {
    const page = await mountDetail();
    page.open();
    for (const event of EVENTS.slice(0, 3)) page.emit(event);
    page.fail(RETRYING);
    page.advance(16_000);
    await page.flush();
    expect(liveLabel(page)).toContain("run over — attest exec has exited");
    expect(liveLabel(page)).toContain("report printed in your terminal");
    expect(liveLabel(page)).not.toContain("connecting");
  });
});

function screencastLabel(page: Mounted): string {
  return textOf(must(byClass(page.root, "screencast__status")[0]));
}

function screencastSrc(page: Mounted): string {
  const img = must(byClass(page.root, "screencast__img")[0]) as unknown as { src?: string };
  return img.src ?? "";
}

// "ended (no live screencast)" contains the word "live", so the class is what
// tells `is-live` from `is-ended`.
function screencastStatusClass(page: Mounted): string {
  return must(byClass(page.root, "screencast__status")[0]).className;
}

function screencastProbes(page: Mounted): string[] {
  return page.requested.filter((url) => url.includes("/_screencast"));
}

function liveFrame(seq: number, data: string): Record<string, unknown> {
  return { ts: "2026-08-26T00:00:00.000Z", seq, data, width: 800, height: 600 };
}

describe("the detail view's live screencast pane", () => {
  it("opensItsOwnStreamBesideTheRunEventStreamRatherThanSharingOne", async () => {
    const page = await mountDetail();
    expect(page.sources).toHaveLength(1);
    expect(page.source().url).toBe("/v1/events?since=0");
    expect(page.screencasts).toHaveLength(1);
    expect(page.screencasts[0]?.url).toBe(`/v1/sessions/${SID}/_screencast`);
    expect(screencastLabel(page)).toContain("connecting");
    expect(screencastSrc(page)).toBe("");
  });

  it("paintsAFrameAsADataUriTheBrowserRendersWithNoFrameParser", async () => {
    const page = await mountDetail();
    page.emitFrame(liveFrame(3, "AQID"));
    // Frames are coalesced through rAF, so nothing paints until the frame
    // callback runs.
    expect(screencastSrc(page)).toBe("");
    page.advance(16);

    // The base64 body travels without a `data:` prefix; the viewer adds it.
    expect(screencastSrc(page)).toBe("data:image/jpeg;base64,AQID");
    expect(screencastLabel(page)).toContain("live");
    expect(screencastLabel(page)).toContain("800×600");
    expect(screencastLabel(page)).toContain("#3");
  });

  it("paintsTheNewestFrameOfABurstBecauseTheOlderOnesAreAlreadyStale", async () => {
    const page = await mountDetail();
    for (const seq of [1, 2, 3]) page.emitFrame(liveFrame(seq, `f${seq}`));
    page.advance(16);
    expect(screencastSrc(page)).toBe("data:image/jpeg;base64,f3");
    expect(screencastLabel(page)).toContain("#3");
  });

  it("aMalformedFrameIsSkippedRatherThanBlankingThePane", async () => {
    const page = await mountDetail();
    page.emitFrame(liveFrame(1, "AQID"));
    page.advance(16);
    const painted = screencastSrc(page);

    const source = must(page.screencasts[0]);
    for (const fn of source.listeners.get("frame") ?? []) fn({ data: "{not json" });
    page.advance(16);
    expect(screencastSrc(page)).toBe(painted);
  });

  it("aRunningSessionsTerminal410SaysNoLiveScreencastWithoutCallingItEnded", async () => {
    // 410 means there is no live stream and never will be. For a session still
    // badged running (a simulated browser has nothing to stream) the pane must
    // neither retry nor say "ended".
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: { ...DETAIL_ROUTES, [`/v1/sessions/${SID}/_screencast`]: new RawResponse(410) },
    });
    await page.flush();
    const opened = page.screencasts.length;

    page.failScreencast(GAVE_UP);
    await page.flush();
    expect(screencastLabel(page)).toContain("no live screencast for this session");
    expect(screencastLabel(page)).not.toContain("ended");
    expect(screencastStatusClass(page)).not.toContain("is-ended");

    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened);
  });

  it("aSessionThatHasNotStartedYetIsWaitedOnRatherThanBuriedAsEnded", async () => {
    // The route answers 410 for every status short of `active`, including a
    // queued session and a booting microVM, so 410 is terminal only once the
    // session is active.
    const routes: Record<string, unknown> = {
      ...DETAIL_ROUTES,
      "/v1/sessions": [{ ...SESSION_ROW, status: "starting" }],
      [`/v1/sessions/${SID}/_screencast`]: new RawResponse(410),
    };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    const opened = page.screencasts.length;

    page.failScreencast(GAVE_UP);
    await page.flush();
    expect(screencastLabel(page)).not.toContain("ended");
    expect(screencastLabel(page)).toContain("waiting");

    page.advance(1_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened + 1);

    routes["/v1/sessions"] = [{ ...SESSION_ROW, status: "active" }];
    page.advance(3_000); // the detail summary poll
    await page.flush();
    page.failScreencast(GAVE_UP);
    await page.flush();
    expect(screencastLabel(page)).toContain("no live screencast for this session");
    expect(screencastLabel(page)).not.toContain("ended");
    expect(screencastStatusClass(page)).not.toContain("is-ended");

    const settled = page.screencasts.length;
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(settled);
  });

  it("stopsWaitingForABrowserOnceTheRunItselfIsOver", async () => {
    // A session that never left `starting` cannot become active after the run is
    // over, so the wait ends with the run.
    const routes: Record<string, unknown> = {
      ...DETAIL_ROUTES,
      "/v1/sessions": [{ ...SESSION_ROW, status: "starting" }],
      [`/v1/sessions/${SID}/_screencast`]: new RawResponse(410),
    };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);

    page.failScreencast(GAVE_UP);
    await page.flush();
    expect(screencastLabel(page)).toContain("ended");

    const settled = page.screencasts.length;
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(settled);
  });

  it("aSessionThatEndsWhileTheRunIsStillLiveRetiresItsPaneRatherThanJustRelabellingIt", async () => {
    // A gang member's session ends while the run keeps going, so the run-level
    // retirement never fires. The pane must close its EventSource, not only
    // relabel, or the error path keeps redialing.
    const routes: Record<string, unknown> = {
      ...DETAIL_ROUTES,
      "/v1/sessions": [SESSION_ROW],
      [`/v1/sessions/${SID}/_screencast`]: new RawResponse(410),
    };
    const page = mount({ hash: `#/sessions/${SID}`, routes });
    await page.flush();
    page.emitFrame(liveFrame(3, "AQID"));
    page.advance(16);
    expect(screencastLabel(page)).toContain("live");
    const stream = must(page.screencasts[0]);

    routes["/v1/sessions"] = [{ ...SESSION_ROW, status: "ended" }];
    page.open();
    page.advance(3_000); // the detail summary poll
    await page.flush();

    expect(screencastLabel(page)).toContain("ended (no live screencast)");
    expect(screencastStatusClass(page)).toContain("is-ended");
    // Closing from this side drops the host multiplexer's viewer count, so the
    // guest stops encoding.
    expect(stream.closed).toBe(true);
    expect(screencastSrc(page)).toBe("data:image/jpeg;base64,AQID");

    page.failScreencast(GAVE_UP);
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(1);
    expect(screencastLabel(page)).toContain("ended (no live screencast)");
    expect(screencastProbes(page)).toHaveLength(0);
  });

  it("aPaneStreamingWhenTheRunEndsGoesTerminalInsteadOfFreezingOnLive", async () => {
    // `attest exec` closes the server when the run finishes. The dropped
    // connection leaves readyState CONNECTING, on which the pane's error handler
    // returns by design, so only the folded run-finished can end the pane.
    const page = await mountDetail();
    page.emitFrame(liveFrame(3, "AQID"));
    page.advance(16);
    expect(screencastLabel(page)).toContain("live");
    const stream = must(page.screencasts[0]);

    page.open();
    for (const event of EVENTS) page.emit(event);
    await page.flush();

    expect(screencastLabel(page)).toContain("ended");
    // The ended label also contains the word "live", so match the frame size.
    expect(screencastLabel(page)).not.toContain("800×600");
    expect(screencastStatusClass(page)).toContain("is-ended");
    expect(screencastStatusClass(page)).not.toContain("is-live");
    expect(stream.closed).toBe(true);
    expect(screencastSrc(page)).toBe("data:image/jpeg;base64,AQID");

    page.failScreencast(RETRYING);
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(1);
    expect(screencastLabel(page)).toContain("ended");
  });

  it("aProbeRefusedAfterTheRunEndsDoesNotLoopConnectingRetryingForever", async () => {
    // Here the stream reached CLOSED, so the probe runs and rejects against the
    // dead server. That catch path must not re-arm itself once the run is over.
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: {
        ...DETAIL_ROUTES,
        [`/v1/sessions/${SID}/_screencast`]: new Error("fetch failed: ECONNREFUSED"),
      },
    });
    await page.flush();
    page.open();
    for (const event of EVENTS) page.emit(event);
    await page.flush();
    const probesAtRunEnd = screencastProbes(page).length;

    page.failScreencast(GAVE_UP);
    page.advance(60_000);
    await page.flush();

    expect(screencastLabel(page)).toContain("ended");
    expect(screencastLabel(page)).not.toContain("retrying");
    expect(page.screencasts).toHaveLength(1);
    expect(screencastProbes(page)).toHaveLength(probesAtRunEnd);
  });

  it("aProbeAnswerLandingAfterRetirementLeavesTheTerminalLabelUntouched", async () => {
    // The probe is already in flight when run-finished folds. A non-410 answer
    // settling late must not overwrite the terminal label or arm a retry.
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: { ...DETAIL_ROUTES, [`/v1/sessions/${SID}/_screencast`]: new RawResponse(503) },
    });
    await page.flush();
    const opened = page.screencasts.length;

    // The probe fetch is dispatched here and left un-flushed, so the run ends
    // while it is in flight.
    page.failScreencast(GAVE_UP);
    page.open();
    for (const event of EVENTS) page.emit(event);
    expect(screencastLabel(page)).toContain("ended");
    await page.flush();

    expect(screencastLabel(page)).toContain("ended");
    expect(screencastLabel(page)).not.toContain("retrying");
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened);
  });

  it("aProbeRejectionLandingAfterRetirementLeavesTheTerminalLabelUntouched", async () => {
    // The same late-settling window on the catch path: the in-flight probe
    // rejects instead of answering.
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: {
        ...DETAIL_ROUTES,
        [`/v1/sessions/${SID}/_screencast`]: new Error("fetch failed: ECONNREFUSED"),
      },
    });
    await page.flush();
    const opened = page.screencasts.length;

    page.failScreencast(GAVE_UP);
    page.open();
    for (const event of EVENTS) page.emit(event);
    expect(screencastLabel(page)).toContain("ended");
    await page.flush();

    expect(screencastLabel(page)).toContain("ended");
    expect(screencastLabel(page)).not.toContain("retrying");
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened);
  });

  it("aPaneWhoseBootstrapLandsAfterTheRunEndedNeverOpensAStreamAtAll", async () => {
    // The session-row fetch can resolve after run-finished has folded, with a row
    // that still says `active`. Attaching on that stale row opens a socket to a
    // closed port.
    const page = mount({ hash: `#/sessions/${SID}`, routes: DETAIL_ROUTES });
    page.open();
    for (const event of EVENTS) page.emit(event);
    await page.flush();

    expect(page.screencasts).toHaveLength(0);
    expect(screencastLabel(page)).toContain("ended");
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(0);
  });

  it("retriesAStreamThatMightComeBackInsteadOfCallingItEnded", async () => {
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: { ...DETAIL_ROUTES, [`/v1/sessions/${SID}/_screencast`]: new RawResponse(503) },
    });
    await page.flush();
    const opened = page.screencasts.length;

    page.failScreencast(GAVE_UP);
    await page.flush();
    expect(screencastLabel(page)).toContain("connecting");
    expect(page.screencasts).toHaveLength(opened); // delayed, not immediate

    page.advance(1_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened + 1);
  });

  it("leavingTheSessionViewClosesItsStreamSoTheGuestSeesTheLastViewerLeave", async () => {
    // A pane that kept its EventSource open after navigation would leave the host
    // multiplexer holding a viewer, so the guest would keep screencasting.
    const page = mount({ hash: `#/sessions/${SID}`, routes: GANG_ROUTES });
    await page.flush();
    const img = must(byClass(page.root, "screencast__img")[0]) as unknown as { src?: string };
    page.emitFrame(liveFrame(1, "AQID"));
    const first = must(page.screencasts[0]);
    expect(first.closed).toBe(false);

    page.navigate("#/");
    expect(first.closed).toBe(true);
    page.advance(16);
    expect(img.src ?? "").toBe("");
    // The run stream is app-wide and outlives the view: closing it here would make
    // every navigation replay the whole run into the fold.
    expect(page.source().closed).toBe(false);

    page.navigate(`#/sessions/${GANG_SID}`);
    await page.flush();
    expect(page.screencasts).toHaveLength(2);
    expect(page.screencasts[1]?.url).toBe(`/v1/sessions/${GANG_SID}/_screencast`);
    expect(page.screencasts.filter((s) => !s.closed)).toHaveLength(1);
  });

  it("leavingWhileTheStreamIsRetryingCancelsTheRetryRatherThanReopeningIt", async () => {
    const page = mount({
      hash: `#/sessions/${SID}`,
      routes: { ...DETAIL_ROUTES, [`/v1/sessions/${SID}/_screencast`]: new RawResponse(503) },
    });
    await page.flush();
    page.failScreencast(GAVE_UP);
    await page.flush();
    const opened = page.screencasts.length;

    page.navigate("#/");
    page.advance(60_000);
    await page.flush();

    expect(page.screencasts).toHaveLength(opened);
    expect(page.screencasts.every((s) => s.closed)).toBe(true);
  });

  it("leavesTheBrowsersOwnReconnectAloneWhileItIsStillTrying", async () => {
    // CONNECTING means the browser is already re-establishing. A second socket
    // would double the upstream the guest ref-counts.
    const page = await mountDetail();
    const opened = page.screencasts.length;
    page.failScreencast(RETRYING);
    page.advance(60_000);
    await page.flush();
    expect(page.screencasts).toHaveLength(opened);
  });
});
