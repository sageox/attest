import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { parseRunEvent } from "../../src/contracts/events.js";
import type { RunEvent } from "../../src/contracts/events.js";
import {
  type DashboardServer,
  type RunEventPublisher,
  createRunEventChannel,
  startDashboardServer,
} from "../../src/dashboard/index.js";
import type { OrchestratorSnapshot } from "../../src/runtime/index.js";
import { must } from "../helpers/must.js";
import { getText, openSse } from "./sse-client.js";

const live: DashboardServer[] = [];

const SHELL_HTML = readFileSync(
  fileURLToPath(new URL("../../src/dashboard/spa/index.html", import.meta.url)),
  "utf8",
);

const FIXTURE_ASSETS: Readonly<Record<string, string>> = {
  "bundle.js": 'export const attestFixtureBundle = "bundle";\n',
  "bundle.js.map": '{"version":3,"sources":["main.ts"],"mappings":""}\n',
  "style.css": ".dashboard__fixture { color: rebeccapurple }\n",
  "scenario.css": ".scenario__fixture { color: teal }\n",
};

// A file in the assets directory that the shell does not ask for: the
// difference between serving the directory and serving the known files.
const UNLISTED_FILE = ".env";
const UNLISTED_CONTENT = "ATTEST_FIXTURE_VALUE=synthetic-fixture-not-a-credential\n";

// A file one level above the assets directory, what a path-traversal probe
// reaches for.
const SENTINEL_FILE = "above-the-assets-dir.txt";
const SENTINEL_CONTENT = "attest-fixture-sentinel-must-never-be-served\n";

let fixtureRoot: string;
let builtAssets: string;
let missingAssets: string;

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "attest-dash-assets-"));
  builtAssets = join(fixtureRoot, "spa");
  missingAssets = join(fixtureRoot, "no-build");
  mkdirSync(builtAssets, { recursive: true });
  mkdirSync(missingAssets, { recursive: true });
  writeFileSync(join(builtAssets, "index.html"), SHELL_HTML);
  for (const [file, content] of Object.entries(FIXTURE_ASSETS)) {
    writeFileSync(join(builtAssets, file), content);
  }
  writeFileSync(join(builtAssets, UNLISTED_FILE), UNLISTED_CONTENT);
  writeFileSync(join(fixtureRoot, SENTINEL_FILE), SENTINEL_CONTENT);
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

afterEach(async () => {
  for (const server of live.splice(0)) await server.close();
});

// Parsed at the trust boundary, so a fixture that drifts from the contract
// fails here.
function event(seq: number, body: Record<string, unknown>): RunEvent {
  return parseRunEvent({
    seq,
    ts: new Date(Date.UTC(2026, 7, 25, 12, 0, seq)).toISOString(),
    ...body,
  });
}

const RUN_STARTED = (seq: number): RunEvent =>
  event(seq, {
    kind: "run-started",
    runId: "run-abc",
    features: ["features/checkout.feature"],
    network: { allowHosts: [], enforced: true, unrestricted: false },
  });

const SCENARIO_STARTED = (seq: number, id: string): RunEvent =>
  event(seq, {
    kind: "scenario-started",
    scenarioInstanceId: id,
    feature: "features/checkout.feature",
    scenario: "Casey checks out",
    rule: null,
    personas: ["casey"],
  });

const RUN_FINISHED = (seq: number): RunEvent =>
  event(seq, { kind: "run-finished", finalizeStatus: "passed", durationMs: 1234 });

function emptySnapshot(): OrchestratorSnapshot {
  return {
    pool: {
      cap: 4,
      active: 0,
      queued: 0,
      queuedSlots: 0,
      gangsQueued: 0,
      oldestWaitMs: 0,
      queueWaitWarnMs: 600_000,
      queueWaitExceeded: false,
      longestHeldMs: 0,
      longestHeldSessionId: null,
      slotHeldWarnMs: 1_200_000,
      slotHeldExceeded: false,
    },
    runs: [],
    sessions: [],
  };
}

// The success envelope the dashboard's fetch helper requires: it throws unless
// `ok === true` and `data` is present.
function okEnvelope<T extends z.ZodTypeAny>(data: T) {
  return z.strictObject({ ok: z.literal(true), data });
}

const ERR_ENVELOPE = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({ code: z.string(), message: z.string() }),
});

const POOL_SHAPE = z.strictObject({
  cap: z.number(),
  active: z.number(),
  queued: z.number(),
  queuedSlots: z.number(),
  gangsQueued: z.number(),
  oldestWaitMs: z.number(),
  queueWaitWarnMs: z.number(),
  queueWaitExceeded: z.boolean(),
  longestHeldMs: z.number(),
  longestHeldSessionId: z.string().nullable(),
  slotHeldWarnMs: z.number(),
  slotHeldExceeded: z.boolean(),
});

async function serve(
  opts: {
    snapshot?: () => OrchestratorSnapshot;
    runsRoot?: string;
    // Always explicit, so the suite does not depend on whether the checkout has
    // been built. Defaults to the stand-in build.
    assetsDir?: string;
  } = {},
): Promise<{ server: DashboardServer; publish: RunEventPublisher }> {
  const { channel, publish } = createRunEventChannel();
  const server = await startDashboardServer({
    channel,
    snapshot: opts.snapshot ?? emptySnapshot,
    assetsDir: opts.assetsDir ?? builtAssets,
    ...(opts.runsRoot !== undefined ? { runsRoot: opts.runsRoot } : {}),
  });
  live.push(server);
  return { server, publish };
}

// Sends a raw request-target. `getText` builds a `URL`, which resolves `..`
// before the request is sent.
async function getRaw(
  server: DashboardServer,
  path: string,
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: server.port, method: "GET", path, headers: { host: "127.0.0.1" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("GET /v1/events replays then goes live, seq-exactly", () => {
  it("aMidRunConnectAtSinceZeroSeesTheBacklogThenTheLiveTail", async () => {
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    publish(SCENARIO_STARTED(2, "checkout-i0"));

    const stream = await openSse(`${server.url}/v1/events?since=0`);
    await stream.waitForFrames(2);
    // The seq is the SSE id, which a browser replays as Last-Event-ID on reconnect.
    expect(stream.frames.map((f) => f.id)).toEqual(["1", "2"]);
    expect(stream.frames[0]?.data.kind).toBe("run-started");

    publish(SCENARIO_STARTED(3, "checkout-i1"));
    await stream.waitForFrames(3);
    expect(stream.frames.map((f) => f.id)).toEqual(["1", "2", "3"]);

    publish(RUN_FINISHED(4));
    await stream.ended;
    expect(stream.frames.map((f) => f.id)).toEqual(["1", "2", "3", "4"]);
  });

  it("aReconnectAtSinceNResumesWithoutRepeatingWhatItAlreadyHas", async () => {
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    publish(SCENARIO_STARTED(2, "checkout-i0"));
    publish(SCENARIO_STARTED(3, "checkout-i1"));

    const stream = await openSse(`${server.url}/v1/events?since=2`);
    await stream.waitForFrames(1);
    expect(stream.frames.map((f) => f.id)).toEqual(["3"]);
  });

  it("aBrowserReconnectResumesFromLastEventIdEvenWhenTheUrlStillSaysSinceZero", async () => {
    // EventSource re-requests the original url on reconnect and carries its cursor
    // in the header, so the header must win over `since=0`.
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    publish(SCENARIO_STARTED(2, "checkout-i0"));

    const stream = await openSse(`${server.url}/v1/events?since=0`, { lastEventId: "1" });
    await stream.waitForFrames(1);
    expect(stream.frames.map((f) => f.id)).toEqual(["2"]);
  });

  it("aConnectAfterTheRunEndedReplaysEverythingAndClosesCleanly", async () => {
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    publish(RUN_FINISHED(2));

    const stream = await openSse(`${server.url}/v1/events?since=0`);
    await stream.ended;
    expect(stream.status).toBe(200);
    expect(stream.frames.map((f) => f.id)).toEqual(["1", "2"]);
    expect(stream.frames[1]?.data.finalizeStatus).toBe("passed");
  });

  it("theStreamEndsAfterTheTerminalEventAndNothingLaterIsWritten", async () => {
    const { server, publish } = await serve();
    const stream = await openSse(`${server.url}/v1/events?since=0`);
    publish(RUN_STARTED(1));
    publish(RUN_FINISHED(2));
    await stream.ended;
    // The channel outlives the run's terminal event by design.
    publish(event(3, { kind: "run-finished", finalizeStatus: "failed", durationMs: 9 }));
    expect(stream.frames.map((f) => f.id)).toEqual(["1", "2"]);
  });

  it("aClientConnectingBeforeTheRunEmitsAnythingGetsAResponseAnyway", async () => {
    // If the response headers waited for the first frame, this connect would hang.
    const { server, publish } = await serve();
    const stream = await openSse(`${server.url}/v1/events?since=0`);
    expect(stream.status).toBe(200);
    expect(stream.frames).toEqual([]);
    publish(RUN_STARTED(1));
    await stream.waitForFrames(1);
    expect(stream.frames.map((f) => f.id)).toEqual(["1"]);
  });

  it("aNonNumericCursorIsRefusedRatherThanSilentlyReplayingTheWholeRun", async () => {
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    const res = await getText(`${server.url}/v1/events?since=abc`);
    expect(res.status).toBe(400);
    const decoded = ERR_ENVELOPE.parse(JSON.parse(res.body));
    expect(decoded.error.code).toBe("INVALID_ARGS");
    expect(decoded.error.message).toMatch(/non-negative integer/);
  });

  it("aCursorAtOrPastTheTerminalEventClosesInsteadOfHangingForever", async () => {
    // Nothing is left to replay, so no `run-finished` frame can end the stream;
    // the server has to read the channel's terminated flag.
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    publish(RUN_FINISHED(2));

    const atTerminal = await openSse(`${server.url}/v1/events?since=2`);
    await atTerminal.ended;
    expect(atTerminal.status).toBe(200);
    expect(atTerminal.frames).toEqual([]);

    const reconnect = await openSse(`${server.url}/v1/events?since=0`, { lastEventId: "2" });
    await reconnect.ended;
    expect(reconnect.frames).toEqual([]);

    const past = await openSse(`${server.url}/v1/events?since=99`);
    await past.ended;
    expect(past.frames).toEqual([]);
  });

  it("aCursorAtTheHeadOfALiveRunStaysOpenRatherThanClosingEarly", async () => {
    // Only the terminated flag may end a stream that replayed nothing.
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    const stream = await openSse(`${server.url}/v1/events?since=1`);
    expect(stream.frames).toEqual([]);
    publish(SCENARIO_STARTED(2, "checkout-i0"));
    await stream.waitForFrames(1);
    expect(stream.frames.map((f) => f.id)).toEqual(["2"]);
  });
});

// Each event carries its nested members, the parts a projection drops first.
function everyKindOfEvent(): RunEvent[] {
  return [
    event(1, {
      kind: "run-started",
      runId: "run-abc",
      features: ["features/checkout.feature"],
      network: { allowHosts: ["sut.example"], enforced: true, unrestricted: false },
    }),
    SCENARIO_STARTED(2, "checkout-i0"),
    event(3, {
      kind: "session-ready",
      scenarioInstanceId: "checkout-i0",
      persona: "casey",
      sessionId: "sid_1",
      baseRelease: "fixture-1.0",
    }),
    event(4, {
      kind: "step-started",
      scenarioInstanceId: "checkout-i0",
      stepText: "Casey checks out",
      phase: "when",
      persona: "casey",
      source: { l2File: "business-actions/checkout.md", kind: "action" },
    }),
    event(5, {
      kind: "operation-finished",
      scenarioInstanceId: "checkout-i0",
      operation: {
        call: { surface: "web", module: "cart", verb: "checkout" },
        status: "failed",
        durationMs: 42,
        diagnostics: [
          { severity: "error", code: "attest.assert.failed", message: "total was wrong" },
        ],
        evidence: [{ kind: "screenshot", path: "casey/checkout.png", label: "after checkout" }],
        envelope: {
          version: 1,
          status: "completed",
          data: { total: "13.00", lines: [{ sku: "sku-1", qty: 2 }] },
          diagnostics: [],
          evidence: [{ kind: "screenshot", path: "casey/checkout.png" }],
          llm: [],
          timing: { startedAt: "2026-08-25T12:00:05.000Z", durationMs: 41 },
        },
        checks: [
          {
            check: "the cart totals correctly",
            expr: '.data.total == "12.00"',
            outcome: "failed" as const,
            actual: "13.00",
          },
        ],
      },
    }),
    event(6, {
      kind: "step-finished",
      scenarioInstanceId: "checkout-i0",
      status: "failed",
      durationMs: 44,
    }),
    event(7, {
      kind: "evidence-pulled",
      scenarioInstanceId: "checkout-i0",
      refs: [{ persona: "casey", path: "casey/checkout.png" }],
    }),
    event(8, {
      kind: "scenario-finished",
      scenarioInstanceId: "checkout-i0",
      outcome: "failed",
      sessionStatus: "completed",
      diagnostics: [
        { severity: "warning", code: "attest.evidence.partial", message: "one ref never landed" },
      ],
    }),
    event(9, {
      kind: "run-finished",
      finalizeStatus: "failed",
      durationMs: 1234,
      browser: { mode: "simulated" },
      diagnostics: [
        {
          severity: "error",
          code: "attest.runner.journal-write-failed",
          message: "the journal could not be appended to",
        },
      ],
    }),
  ];
}

describe("an SSE frame carries the whole event", () => {
  it("everyFrameDecodesBackIntoExactlyTheRunEventThatWasPublished", async () => {
    // ADR-007: the live view folds the same events `run-report.json` is folded
    // from, so a frame must be lossless.
    const { server, publish } = await serve();
    const published = everyKindOfEvent();
    // Split across the handoff: replay and live delivery must both be lossless.
    for (const e of published.slice(0, 4)) publish(e);
    const stream = await openSse(`${server.url}/v1/events?since=0`);
    await stream.waitForFrames(4);
    for (const e of published.slice(4)) publish(e);
    await stream.ended;

    expect(stream.frames.map((f) => f.id)).toEqual(published.map((e) => String(e.seq)));
    const decoded = stream.frames.map((f) => parseRunEvent(f.data));
    expect(decoded).toEqual(published);
  });
});

describe("every route announces itself with the content type its reader requires", () => {
  it("theEventStreamIsServedAsTextEventStreamOrNoEventSourceWillConnect", async () => {
    // A browser fails an EventSource for good when the MIME type is not
    // `text/event-stream`, while this suite's raw socket reader parses the frames
    // either way.
    // @see https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model
    const { server, publish } = await serve();
    publish(RUN_STARTED(1));
    const stream = await openSse(`${server.url}/v1/events?since=0`);
    await stream.waitForFrames(1);
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toMatch(/^text\/event-stream\b/);
    // A proxy that buffers the stream delivers the live view in one lump at the end.
    expect(stream.headers["cache-control"]).toContain("no-store");
    expect(stream.headers["x-accel-buffering"]).toBe("no");
    expect(stream.headers["content-length"]).toBeUndefined();
  });

  it("thePageIsServedAsHtmlRatherThanTextTheBrowserWouldRenderAsSource", async () => {
    const { server } = await serve();
    const res = await getText(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html\b/);
    // The bundle is rebuilt between runs, so a cached shell loads a stale build.
    expect(res.headers["cache-control"]).toContain("no-store");
  });

  it("everyJsonRouteAnswersAsJsonIncludingTheErrorEnvelopes", async () => {
    const { server } = await serve();
    for (const path of ["/v1/pool", "/v1/sessions", "/v1/runs"]) {
      const res = await getText(`${server.url}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers["content-type"], path).toMatch(/^application\/json\b/);
      expect(res.headers["cache-control"], path).toContain("no-store");
    }
    const notFound = await getText(`${server.url}/v1/nope`);
    expect(notFound.status).toBe(404);
    expect(notFound.headers["content-type"]).toMatch(/^application\/json\b/);
    const badCursor = await getText(`${server.url}/v1/events?since=abc`);
    expect(badCursor.status).toBe(400);
    expect(badCursor.headers["content-type"]).toMatch(/^application\/json\b/);
  });
});

describe("the polled surfaces render from an orchestrator snapshot", () => {
  it("everyPolledSurfaceAnswersInTheEnvelopeTheDashboardUnwraps", async () => {
    const { server } = await serve();
    const pool = await getText(`${server.url}/v1/pool`);
    expect(pool.status).toBe(200);
    expect(okEnvelope(POOL_SHAPE).parse(JSON.parse(pool.body)).data.cap).toBe(4);

    const sessions = await getText(`${server.url}/v1/sessions`);
    expect(okEnvelope(z.array(z.unknown())).parse(JSON.parse(sessions.body)).data).toEqual([]);

    const runs = await getText(`${server.url}/v1/runs`);
    expect(okEnvelope(z.array(z.unknown())).parse(JSON.parse(runs.body)).data).toEqual([]);
  });

  it("anErrorAnswersInTheSameEnvelopeSoTheDashboardCanShowTheReason", async () => {
    const { server } = await serve();
    const res = await getText(`${server.url}/v1/nope`);
    expect(res.status).toBe(404);
    const decoded = ERR_ENVELOPE.parse(JSON.parse(res.body));
    expect(decoded.error.code).toBe("NOT_FOUND");
    expect(decoded.error.message).toContain("/v1/nope");
  });

  it("poolServesTheWatchdogShapeTheWidgetReads", async () => {
    const snapshot = (): OrchestratorSnapshot => ({
      ...emptySnapshot(),
      pool: {
        cap: 4,
        active: 3,
        queued: 5,
        queuedSlots: 5,
        gangsQueued: 2,
        oldestWaitMs: 700_000,
        queueWaitWarnMs: 600_000,
        queueWaitExceeded: true,
        longestHeldMs: 1_300_000,
        longestHeldSessionId: "sess-runaway",
        slotHeldWarnMs: 1_200_000,
        slotHeldExceeded: true,
      },
    });
    const { server } = await serve({ snapshot });
    const res = await getText(`${server.url}/v1/pool`);
    expect(res.status).toBe(200);
    expect(okEnvelope(POOL_SHAPE).parse(JSON.parse(res.body)).data).toEqual(snapshot().pool);
  });

  it("sessionsServesTheListTheEventFoldDoesNotCarry", async () => {
    const snapshot = (): OrchestratorSnapshot => ({
      ...emptySnapshot(),
      sessions: [
        {
          sessionId: "sess-1",
          status: "active",
          persona: "casey",
          baseUrl: "https://sut.example",
          createdAt: "2026-08-25T12:00:00.000Z",
          substrateUnreaped: false,
        },
      ],
    });
    const { server } = await serve({ snapshot });
    const res = await getText(`${server.url}/v1/sessions`);
    expect(res.status).toBe(200);
    const decoded = okEnvelope(
      z.array(z.looseObject({ sessionId: z.string(), status: z.string() })),
    ).parse(JSON.parse(res.body));
    expect(decoded.data).toEqual(snapshot().sessions);
  });

  it("everyPollIsAFreshReadRatherThanAStartupSnapshot", async () => {
    let active = 0;
    const { server } = await serve({
      snapshot: () => ({ ...emptySnapshot(), pool: { ...emptySnapshot().pool, active } }),
    });
    const readActive = async (): Promise<number> =>
      okEnvelope(POOL_SHAPE).parse(JSON.parse((await getText(`${server.url}/v1/pool`)).body)).data
        .active;
    expect(await readActive()).toBe(0);
    active = 2;
    expect(await readActive()).toBe(2);
  });
});

describe("the page served at / is the built dashboard SPA", () => {
  it("theShellAtSlashIsTheDocumentTheBuildShipsRatherThanAStandInPage", async () => {
    const { server } = await serve();
    const res = await getText(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html\b/);
    expect(res.body).toBe(SHELL_HTML);
    expect(res.body).not.toContain("fallback view");

    const indexHtml = await getText(`${server.url}/index.html`);
    expect(indexHtml.body).toBe(SHELL_HTML);
  });

  it("everyAssetTheShellReferencesIsRoutedWithTheContentTypeItsReaderRequires", async () => {
    // Derived from the shell rather than hard-coded: what the page asks for is
    // what this server answers.
    const { server } = await serve();
    const referenced = [...SHELL_HTML.matchAll(/(?:href|src)="\.\/([^"]+)"/g)].map(
      (match) => match[1] as string,
    );
    expect(referenced.sort()).toEqual(["bundle.js", "scenario.css", "style.css"]);

    for (const file of referenced) {
      const res = await getText(`${server.url}/${file}`);
      expect(res.status, `${file} is referenced by the shell and not served`).toBe(200);
      expect(res.body, file).toBe(FIXTURE_ASSETS[file]);
      expect(res.headers["content-type"], file).toMatch(
        file.endsWith(".css") ? /^text\/css\b/ : /javascript/,
      );
      expect(res.headers["cache-control"], file).toContain("no-store");
    }

    const map = await getText(`${server.url}/bundle.js.map`);
    expect(map.status).toBe(200);
    expect(map.body).toBe(FIXTURE_ASSETS["bundle.js.map"]);
  });

  it("aFileSittingInTheAssetsDirectoryThatTheShellNeverAsksForIsNotServable", async () => {
    const { server } = await serve();
    const res = await getText(`${server.url}/${UNLISTED_FILE}`);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("ATTEST_FIXTURE_VALUE");
    expect(ERR_ENVELOPE.parse(JSON.parse(res.body)).error.code).toBe("NOT_FOUND");
  });

  it("aTraversalProbeCannotNameAFileOutsideTheAssetsDirectory", async () => {
    // Sent as raw request-targets: a client that normalizes `..` cannot express
    // this, and in the percent-encoded forms a server that decodes before joining
    // never sees a `..` to strip.
    const { server } = await serve();
    for (const probe of [
      `/../${SENTINEL_FILE}`,
      `/%2e%2e/${SENTINEL_FILE}`,
      `/..%2f${SENTINEL_FILE}`,
      `/bundle.js/../../${SENTINEL_FILE}`,
      "/../../package.json",
      "/../../../../../../etc/passwd",
    ]) {
      const res = await getRaw(server, probe);
      expect(res.status, `${probe} was answered`).toBe(404);
      expect(res.body, probe).not.toContain(SENTINEL_CONTENT.trim());
      expect(res.body, probe).not.toContain("@sageox/attest");
      expect(res.body, probe).not.toContain("root:");
    }
  });
});

describe("a run whose dashboard bundle is missing degrades honestly", () => {
  it("theFallbackPageSaysItIsTheFallbackAndNamesWhereTheBundleWasLookedFor", async () => {
    const { server } = await serve({ assetsDir: missingAssets, runsRoot: "/tmp/attest-runs" });
    const res = await getText(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html\b/);
    expect(res.body).toContain("The dashboard bundle is missing");
    expect(res.body).toContain(missingAssets);
    expect(res.body).not.toBe(SHELL_HTML);
  });

  it("theFallbackPageNamesTheReportPathAndHandlesEveryTerminalState", async () => {
    const { server } = await serve({ assetsDir: missingAssets, runsRoot: "/tmp/attest-runs" });
    const res = await getText(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"/tmp/attest-runs"');
    expect(res.body).toContain("run-report.json");
    expect(res.body).toContain("Run complete");
    expect(res.body).toContain("without a run-finished event");
  });

  it("theFallbackPagesInlineScriptActuallyParses", async () => {
    // The page is authored as a template literal, where a stray backtick or `${`
    // changes the script. The Function constructor compiles the body without
    // running it and throws on a syntax error.
    const { server } = await serve({ assetsDir: missingAssets, runsRoot: "/tmp/attest-runs" });
    const body = (await getText(`${server.url}/`)).body;
    const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1];
    expect(script, "the page served no inline script at all").toBeTruthy();
    expect(() => new Function(script as string)).not.toThrow();
    expect(script).toContain('var RUNS_ROOT = "/tmp/attest-runs"');
  });

  it("aRunsRootWithAScriptCloseSequenceCannotBreakOutOfTheScript", async () => {
    // `</script>` inside the runs root ends the script element however the
    // JavaScript string is quoted, so the escape has to happen at the HTML level.
    const { server } = await serve({ assetsDir: missingAssets, runsRoot: "/tmp/</script><b>x" });
    const body = (await getText(`${server.url}/`)).body;
    expect(body.match(/<\/script>/g)).toHaveLength(1);
    expect(body).toContain("\\u003c/script>");
  });

  it("anAssetRequestIs404RatherThanAnEmptyTwoHundred", async () => {
    const { server } = await serve({ assetsDir: missingAssets });
    for (const path of ["/bundle.js", "/style.css", "/scenario.css"]) {
      const res = await getText(`${server.url}${path}`);
      expect(res.status, path).toBe(404);
      expect(ERR_ENVELOPE.parse(JSON.parse(res.body)).error.message).toContain(
        "no dashboard build is installed",
      );
    }
  });

  it("anIncompleteBuildCountsAsNoBuildRatherThanHalfAPage", async () => {
    // All-or-nothing: a shell without its bundle would render an empty page
    // instead of the fallback.
    const partial = mkdtempSync(join(fixtureRoot, "partial-"));
    writeFileSync(join(partial, "index.html"), SHELL_HTML);
    writeFileSync(join(partial, "style.css"), FIXTURE_ASSETS["style.css"] as string);
    const { server } = await serve({ assetsDir: partial, runsRoot: "/tmp/attest-runs" });
    expect(server.assetsDir).toBeNull();
    const res = await getText(`${server.url}/`);
    expect(res.body).not.toBe(SHELL_HTML);
    expect(res.body).toContain("The dashboard bundle is missing");
  });
});

describe("the served page and the server's posture", () => {
  it("aWriteMethodIsRefusedOutrightBecauseNothingHereMutates", async () => {
    const { server } = await serve();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${server.url}/v1/events`, { method: "POST" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(405);
  });

  it("aForeignHostHeaderIsRefused (DNS-rebinding guard)", async () => {
    const { server } = await serve();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${server.url}/v1/pool`,
        { method: "GET", headers: { host: "evil.example.com" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("bindsLoopbackOnlyAndPicksAnEphemeralPort", async () => {
    const { server } = await serve();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.port).toBeGreaterThan(0);
    const other = await serve();
    expect(other.server.port).not.toBe(server.port);
  });

  it("anUnknownRouteIs404RatherThanThePage", async () => {
    const { server } = await serve();
    const res = await getText(`${server.url}/v1/nope`);
    expect(res.status).toBe(404);
  });

  it("aPortThatCannotBeBoundRejectsInsteadOfEscapingAsAProcessLevelErrorEvent", async () => {
    // An http.Server reports a bind refusal as an `error` event, which throws when
    // unhandled. The caller can downgrade it only if it arrives as a rejection.
    const held = await occupiedPort();
    try {
      const { channel } = createRunEventChannel();
      await expect(
        startDashboardServer({ channel, snapshot: emptySnapshot, port: held.port }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await held.release();
    }
  });
});

// Held on 127.0.0.1, the address the dashboard binds.
async function occupiedPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const holder = createNetServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const address = holder.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => holder.close(() => resolve())),
  };
}

describe("the dashboard page runs only its own script", () => {
  const directives = (policy: string) => {
    const entries = policy
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0] !== undefined && d[0] !== "")
      .map(([name, ...sources]) => [must(name), sources] as const);
    // CSP honours the FIRST of duplicate directives, so a duplicate could hide
    // a weaker policy behind the one a test reads.
    const names = entries.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
    const map = new Map(entries);
    // No narrower directive that would override script-src.
    expect(map.has("script-src-elem")).toBe(false);
    expect(map.has("script-src-attr")).toBe(false);
    return map;
  };

  it("servesTheDashboardWithAPolicyThatAllowsOnlyItsOwnScript", async () => {
    const { server } = await serve();
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    await res.text();
    const policy = directives(must(res.headers.get("content-security-policy")));
    expect(policy.get("default-src")).toEqual(["'none'"]);
    expect(policy.get("script-src")).toEqual(["'self'"]);
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("allowsThePlaceholdersOwnInlineScriptByItsHashOnly", async () => {
    const { server } = await serve({ assetsDir: missingAssets });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    const page = await res.text();
    const script = must(/<script>([\s\S]*?)<\/script>/.exec(page)?.[1]);
    const hash = createHash("sha256").update(script).digest("base64");
    const policy = directives(must(res.headers.get("content-security-policy")));
    expect(policy.get("script-src")).toEqual(["'self'", `'sha256-${hash}'`]);
  });
});
