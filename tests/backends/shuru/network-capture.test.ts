import { describe, expect, it } from "vitest";

import {
  CAPTURED_URL_MAX,
  IN_FLIGHT_HORIZON_MS,
  NETWORK_SPAN_CAP,
  type NetworkRecord,
  type NetworkSpanRecord,
  REPEAT_REQUEST_ANSWERS,
  createNetworkRecorder,
  redactCapturedUrl,
} from "../../../src/backends/shuru/guest/network-capture.js";

// Driven by a fake CDP surface on purpose: these pin the recorder's merge and
// eviction algebra, which does not depend on Chromium.

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function request(requestId: string, url: string, extra: Record<string, unknown> = {}) {
  return { requestId, request: { method: "GET", url }, type: "XHR", ...extra };
}

function parseJsonl(jsonl: string): NetworkRecord[] {
  return jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as NetworkRecord);
}

function parseSpans(jsonl: string): NetworkSpanRecord[] {
  return parseJsonl(jsonl).filter((r): r is NetworkSpanRecord => !("kind" in r));
}

function markerOf<K extends "truncated" | "unavailable" | "coverage">(
  jsonl: string,
  kind: K,
): Extract<NetworkRecord, { kind: K }> | undefined {
  return parseJsonl(jsonl).find(
    (r): r is Extract<NetworkRecord, { kind: K }> => "kind" in r && r.kind === kind,
  );
}

describe("ambient network capture — one merged record per request", () => {
  it("collapsesRequestAndResponseIntoASingleLineSoCountsReconcile", () => {
    const c = clock();
    const rec = createNetworkRecorder({ now: c.now });
    rec.requestWillBeSent(request("r1", "https://app.example/api/items"));
    c.advance(42);
    rec.responseReceived({
      requestId: "r1",
      response: { url: "https://app.example/api/items", status: 200, statusText: "OK" },
    });
    const records = parseSpans(rec.toJsonl());
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual({
      ts: "1970-01-01T00:00:01.000Z",
      requestId: "r1",
      method: "GET",
      url: "https://app.example/api/items",
      resourceType: "XHR",
      status: 200,
      statusText: "OK",
      durationMs: 42,
      outcome: "complete",
    });
  });

  it("aRequestWithNoResponseStaysPendingRatherThanVanishing", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("r1", "https://app.example/slow"));
    const [only] = parseSpans(rec.toJsonl());
    expect(only).toMatchObject({ requestId: "r1", outcome: "pending" });
    expect(only).not.toHaveProperty("status");
  });

  it("mergesTheFailureSideAndNeverLetsALaterResponseUpgradeItBack", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("r1", "https://app.example/api/items"));
    rec.loadingFailed({ requestId: "r1", errorText: "net::ERR_CONNECTION_REFUSED" });
    rec.responseReceived({ requestId: "r1", response: { url: "x", status: 200 } });
    const [only] = parseSpans(rec.toJsonl());
    expect(only).toMatchObject({
      failed: true,
      errorText: "net::ERR_CONNECTION_REFUSED",
      outcome: "failed",
      status: 200,
    });
  });

  it("synthesizesASpanForAResponseWhoseRequestWasNeverSeen", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.responseReceived({
      requestId: "orphan",
      response: { url: "https://app.example/late", status: 204 },
    });
    const [only] = parseSpans(rec.toJsonl());
    expect(only).toMatchObject({
      requestId: "orphan",
      url: "https://app.example/late",
      status: 204,
      outcome: "complete",
    });
  });

  it("aRedirectHopResetsEveryFieldOfThePriorLegNotJustItsStatus", () => {
    const c = clock();
    const rec = createNetworkRecorder({ now: c.now });
    rec.requestWillBeSent({
      requestId: "r1",
      request: { method: "POST", url: "https://app.example/login", postData: "user=a" },
      type: "Document",
    });
    c.advance(7);
    rec.responseReceived({
      requestId: "r1",
      response: {
        url: "https://app.example/login",
        status: 302,
        statusText: "Found",
        fromDiskCache: true,
        headers: { Location: "https://app.example/dashboard?token=abc" },
      },
    });
    rec.loadingFailed({ requestId: "r1", errorText: "net::ERR_ABORTED" });
    // Whole-record equality on purpose: a field the reset forgets would leave the
    // previous hop's response state on a span serialized as pending.
    rec.requestWillBeSent(request("r1", "https://app.example/dashboard"));
    expect(parseSpans(rec.toJsonl())).toEqual([
      {
        ts: "1970-01-01T00:00:01.000Z",
        requestId: "r1",
        method: "GET",
        url: "https://app.example/dashboard",
        // The resource type belongs to the request, not a leg, so it is not reset.
        resourceType: "Document",
        outcome: "pending",
      },
    ]);
  });

  it("keepsTheOriginatingLegOfAFollowedRedirectTheWayChromiumReportsIt", () => {
    // Chromium reports a followed redirect by re-firing `requestWillBeSent` for
    // the same id with a `redirectResponse`, never as a 3xx `responseReceived`.
    const c = clock();
    const rec = createNetworkRecorder({ now: c.now });
    rec.requestWillBeSent({
      requestId: "r1",
      request: { method: "POST", url: "https://app.example/login", postData: "user=a" },
      type: "Document",
    });
    c.advance(5);
    rec.requestWillBeSent({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/dashboard" },
      type: "Document",
      redirectResponse: {
        url: "https://app.example/login",
        status: 302,
        statusText: "Found",
        headers: { location: "https://app.example/dashboard?token=SEEKRIT" },
      },
    });
    c.advance(11);
    rec.responseReceived({
      requestId: "r1",
      response: { url: "https://app.example/dashboard", status: 200 },
    });
    const jsonl = rec.toJsonl();
    expect(parseSpans(jsonl)).toEqual([
      {
        ts: "1970-01-01T00:00:01.000Z",
        requestId: "r1",
        method: "GET",
        url: "https://app.example/dashboard",
        resourceType: "Document",
        status: 200,
        durationMs: 11,
        outcome: "complete",
        redirects: [
          {
            method: "POST",
            postDataLength: 6,
            url: "https://app.example/login",
            status: 302,
            statusText: "Found",
            location: "https://app.example/dashboard?<redacted>",
          },
        ],
      },
    ]);
    expect(jsonl).not.toContain("SEEKRIT");
  });

  it("recordsEveryHopOfAMultiStepChainOldestFirst", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("r1", "https://app.example/a"));
    for (const [from, to, status] of [
      ["https://app.example/a", "https://app.example/b", 301],
      ["https://app.example/b", "https://app.example/c", 302],
    ] as const) {
      rec.requestWillBeSent({
        requestId: "r1",
        request: { method: "GET", url: to },
        type: "XHR",
        redirectResponse: { url: from, status, headers: { Location: to } },
      });
    }
    const [only] = parseSpans(rec.toJsonl());
    expect((only as { redirects: { url: string; status: number }[] }).redirects).toEqual([
      {
        method: "GET",
        url: "https://app.example/a",
        status: 301,
        location: "https://app.example/b",
      },
      {
        method: "GET",
        url: "https://app.example/b",
        status: 302,
        location: "https://app.example/c",
      },
    ]);
  });

  it("surfacesTheRedirectLocationHeaderCaseInsensitivelyAndRedacted", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("r1", "https://app.example/login"));
    rec.responseReceived({
      requestId: "r1",
      response: {
        url: "https://app.example/login",
        status: 302,
        headers: { "content-type": "text/html", LOCATION: "https://app.example/cb?code=SEEKRIT" },
      },
    });
    const [only] = parseSpans(rec.toJsonl());
    expect(only).toMatchObject({ redirectLocation: "https://app.example/cb?<redacted>" });
  });

  it("recordsThePostBodyLengthButNeverTheBodyItself", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent({
      requestId: "r1",
      request: {
        method: "POST",
        url: "https://app.example/api/login",
        postData: '{"password":"hunter2"}',
      },
    });
    const jsonl = rec.toJsonl();
    expect(parseSpans(jsonl)[0]).toMatchObject({ method: "POST", postDataLength: 22 });
    expect(jsonl).not.toContain("hunter2");
  });

  it("aNonAsciiBodyIsMeasuredInBytesNotUtf16CodeUnitsOnEveryLeg", () => {
    // `postDataLength` is bytes, not UTF-16 code units, at both assignment sites:
    // the fresh span and the leg a 3xx pushes onto `redirects`.
    const body = '{"名前":"テスト","emoji":"🎉"}';
    // Guards the premise: the two counts differ for this body.
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(body.length);
    const c = clock();
    const rec = createNetworkRecorder({ now: c.now });
    rec.requestWillBeSent({
      requestId: "r1",
      request: { method: "POST", url: "https://app.example/api/save", postData: body },
    });
    expect(parseSpans(rec.toJsonl())[0]).toMatchObject({
      postDataLength: Buffer.byteLength(body, "utf8"),
    });
    // A 307 keeps the method and the body, so the second assignment site
    // re-measures it.
    c.advance(3);
    const next = '{"名前":"テスト2"}';
    rec.requestWillBeSent({
      requestId: "r1",
      request: { method: "POST", url: "https://app.example/api/save2", postData: next },
      redirectResponse: { url: "https://app.example/api/save", status: 307 },
    });
    expect(parseSpans(rec.toJsonl())[0]).toMatchObject({
      postDataLength: Buffer.byteLength(next, "utf8"),
      redirects: [{ method: "POST", postDataLength: Buffer.byteLength(body, "utf8") }],
    });
  });

  it("aMalformedEventIsIgnoredAndNeverBreaksTheSession", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(undefined);
    rec.requestWillBeSent({ requestId: 7 });
    rec.responseReceived(null);
    rec.loadingFailed({});
    rec.requestWillBeSent(request("r1", "https://app.example/ok"));
    expect(parseSpans(rec.toJsonl())).toHaveLength(1);
  });

  it("anEventWhosePropertyAccessThrowsIsContainedAndLeavesNoHalfBuiltSpan", () => {
    // Reading the payload itself throws here (a proxied CDP transport), which no
    // guard can reject. The handler must contain it: a throw would land on the
    // browser's event loop and take down the session being recorded.
    const rec = createNetworkRecorder({ now: clock().now });
    const detached = (): never => {
      throw new RangeError("detached CDP payload");
    };
    rec.requestWillBeSent({
      requestId: "r1",
      request: {
        method: "GET",
        get url() {
          return detached();
        },
      },
    });
    rec.responseReceived({
      requestId: "r2",
      response: {
        get url() {
          return detached();
        },
      },
    });
    rec.loadingFailed({
      get requestId() {
        return detached();
      },
    });

    rec.requestWillBeSent(request("r3", "https://app.example/ok"));
    rec.responseReceived({
      requestId: "r3",
      response: { url: "https://app.example/ok", status: 200 },
    });
    expect(parseSpans(rec.toJsonl())).toEqual([
      expect.objectContaining({ requestId: "r3", status: 200, outcome: "complete" }),
    ]);
  });

  it("aClockThatThrowsCostsTheEventAndNotTheSession", () => {
    // `new Date(NaN).toISOString()` throws a RangeError: a guest clock that has
    // not synced yet.
    let brokenClock = true;
    const rec = createNetworkRecorder({ now: () => (brokenClock ? Number.NaN : 1_000) });
    rec.requestWillBeSent(request("r1", "https://app.example/1"));
    rec.responseReceived({
      requestId: "r2",
      response: { url: "https://app.example/2", status: 200 },
    });
    rec.loadingFailed({ requestId: "r3", errorText: "net::ERR_CONNECTION_REFUSED" });
    expect(rec.toJsonl()).toBe("");

    brokenClock = false;
    rec.requestWillBeSent(request("r4", "https://app.example/4"));
    expect(parseSpans(rec.toJsonl())).toEqual([
      expect.objectContaining({ requestId: "r4", ts: "1970-01-01T00:00:01.000Z" }),
    ]);
  });
});

describe("ambient network capture — truncation honesty", () => {
  it("evictsTheOldestWholeRequestAtCapAndSaysSoInTheLog", () => {
    const rec = createNetworkRecorder({ cap: 3, now: clock().now });
    for (const n of [1, 2, 3, 4, 5]) {
      rec.requestWillBeSent(request(`r${n}`, `https://app.example/${n}`));
    }
    const jsonl = rec.toJsonl();
    expect(markerOf(jsonl, "truncated")).toEqual({
      kind: "truncated",
      dropped: 2,
      cap: 3,
      note: "2 earlier request(s) evicted; the session network buffer cap (3) was reached",
    });
    expect(parseSpans(jsonl).map((s) => s.requestId)).toEqual(["r3", "r4", "r5"]);
  });

  it("theTruncationMarkerIsAbsentWhileNothingWasDropped", () => {
    const rec = createNetworkRecorder({ cap: 3, now: clock().now });
    for (const n of [1, 2, 3]) rec.requestWillBeSent(request(`r${n}`, `https://app.example/${n}`));
    expect(parseJsonl(rec.toJsonl()).some((r) => "kind" in r && r.kind === "truncated")).toBe(
      false,
    );
  });

  it("anEvictedRequestStaysEvictedInsteadOfDisplacingALiveSpan", () => {
    // A late response for an evicted request must not re-admit it: that would
    // evict a live span and overstate the loss in the truncation marker.
    const rec = createNetworkRecorder({ cap: 2, now: clock().now });
    for (const n of [1, 2, 3]) rec.requestWillBeSent(request(`r${n}`, `https://app.example/${n}`));
    rec.responseReceived({
      requestId: "r1",
      response: { url: "https://app.example/1", status: 200 },
    });
    const jsonl = rec.toJsonl();
    expect(markerOf(jsonl, "truncated")).toMatchObject({ kind: "truncated", dropped: 1 });
    expect(parseSpans(jsonl)).toEqual([
      expect.objectContaining({ requestId: "r2", method: "GET", resourceType: "XHR" }),
      expect.objectContaining({ requestId: "r3", method: "GET", resourceType: "XHR" }),
    ]);
  });

  it("countsEachEvictedRequestExactlyOncePastTheCap", () => {
    const rec = createNetworkRecorder({ cap: 20, now: clock().now });
    const ids = Array.from({ length: 40 }, (_, i) => `r${i + 1}`);
    for (const id of ids) rec.requestWillBeSent(request(id, `https://app.example/${id}`));
    for (const id of ids) {
      rec.responseReceived({
        requestId: id,
        response: { url: `https://app.example/${id}`, status: 200 },
      });
    }
    const jsonl = rec.toJsonl();
    expect(markerOf(jsonl, "truncated")).toMatchObject({ kind: "truncated", dropped: 20, cap: 20 });
    const spans = parseSpans(jsonl);
    expect(spans).toHaveLength(20);
    expect(spans.map((s) => s.requestId)).toEqual(ids.slice(20));
    expect(spans.every((s) => s.method === "GET" && s.resourceType === "XHR")).toBe(true);
  });

  it("aLoadingFailedForAnEvictedRequestNeverWritesABlankUrlRow", () => {
    const rec = createNetworkRecorder({ cap: 2, now: clock().now });
    for (const n of [1, 2, 3]) rec.requestWillBeSent(request(`r${n}`, `https://app.example/${n}`));
    rec.loadingFailed({ requestId: "r1", errorText: "net::ERR_CONNECTION_REFUSED" });
    const jsonl = rec.toJsonl();
    expect(markerOf(jsonl, "truncated")).toMatchObject({ kind: "truncated", dropped: 1 });
    expect(parseSpans(jsonl).map((s) => s.url)).toEqual([
      "https://app.example/2",
      "https://app.example/3",
    ]);
  });

  it("aListenerThatNeverAttachedSaysSoInBandInsteadOfLookingLikeAQuietPage", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markUnavailable("no CDP session was reachable");
    rec.markUnavailable("something else");
    expect(parseJsonl(rec.toJsonl())).toEqual([
      { kind: "unavailable", note: "no CDP session was reachable" },
    ]);
  });

  it("anAttachedListenerThatSawNothingSerializesToNothingAtAll", () => {
    // Empty string, not an empty file: the runner's evidence sink reports a
    // zero-byte artifact as a pull gap.
    expect(createNetworkRecorder({ now: clock().now }).toJsonl()).toBe("");
  });

  it("theDefaultCapFitsARealRequestStormWhole", () => {
    // Sized from a measured worst case (one step firing 168 requests); a small
    // cap would make truncation the norm.
    expect(NETWORK_SPAN_CAP).toBeGreaterThanOrEqual(2000);
  });

  it("snapshotsAreCopiesSoAConsumerCannotMutateLiveState", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("r1", "https://app.example/1"));
    const spanOf = (): { url: string } =>
      rec.records().filter((r) => !("kind" in r))[0] as { url: string };
    spanOf().url = "https://evil.example/";
    expect(spanOf().url).toBe("https://app.example/1");
  });
});

describe("ambient network capture — cross-origin iframe coverage honesty", () => {
  it("twoTargetsReusingOneRequestIdStayTwoRequestsNotOneMergedFiction", () => {
    // A CDP requestId is unique only within its target, and a cross-origin
    // iframe is its own target.
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("1000.1", "https://app.example/api/cart"));
    rec.requestWillBeSent(request("1000.1", "https://pay.example/charge"), "iframe-1");
    rec.responseReceived(
      { requestId: "1000.1", response: { url: "https://pay.example/charge", status: 402 } },
      "iframe-1",
    );
    const spans = parseSpans(rec.toJsonl());
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({ url: "https://app.example/api/cart", outcome: "pending" });
    expect(spans[0]).not.toHaveProperty("target");
    expect(spans[1]).toMatchObject({
      target: "iframe-1",
      url: "https://pay.example/charge",
      status: 402,
      outcome: "complete",
    });
  });

  it("aChildTargetsFailureMergesIntoItsOwnSpanNotThePagesSameNumberedOne", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(request("7.1", "https://app.example/api/cart"));
    rec.requestWillBeSent(request("7.1", "https://pay.example/charge"), "iframe-1");
    rec.loadingFailed({ requestId: "7.1", errorText: "net::ERR_BLOCKED_BY_CLIENT" }, "iframe-1");
    const spans = parseSpans(rec.toJsonl());
    expect(spans.map((s) => s.outcome)).toEqual(["pending", "failed"]);
    expect(spans[1]).toMatchObject({ target: "iframe-1", errorText: "net::ERR_BLOCKED_BY_CLIENT" });
  });

  it("everyLogThatCarriesTrafficStatesTheObservedFacts", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markMainEnable("confirmed");
    rec.requestWillBeSent(request("r1", "https://app.example/"));
    const coverage = markerOf(rec.toJsonl(), "coverage");
    expect(coverage).toMatchObject({
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 0,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
    });
    expect(coverage?.note).toContain("main-frame Network events reached this log");
    expect(coverage?.note).toContain("nothing is claimed about frames that were never announced");
    // Silence about child targets must not read as full child coverage.
    expect(coverage?.note).not.toContain("every one of");
    expect(coverage?.note).not.toContain("capture covers");
  });

  it("aChildTargetSeenButNeverSubscribedIsCountedAsUncapturedRatherThanIgnored", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markMainEnable("confirmed");
    rec.markChildTargetSeen("target-pay");
    rec.markChildTargetSeen("target-map");
    rec.markChildSubscribed("target-map");
    rec.requestWillBeSent(request("r1", "https://app.example/"));
    const coverage = markerOf(rec.toJsonl(), "coverage");
    expect(coverage).toMatchObject({
      childTargetsSeen: 2,
      childTargetsSubscribed: 1,
      childTargetsWithSpans: 0,
    });
    expect(coverage?.note).toContain(
      "requests made by the 1 unsubscribed target(s) are NOT in this log",
    );
    rec.markChildSubscribed("target-map");
    rec.markChildTargetSeen("target-map");
    expect(markerOf(rec.toJsonl(), "coverage")).toMatchObject({
      childTargetsSeen: 2,
      childTargetsSubscribed: 1,
    });
  });

  it("aRefusedMainEnableWithNoMainSpansHedgesThePagesOwnRequestsMayBeMissing", () => {
    // The enable is redundant (understudy pre-enables the domain), so a refusal
    // with zero untagged spans only means the page's requests may be missing.
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markChildTargetSeen("target-pay");
    rec.markChildSubscribed("target-pay");
    rec.markMainEnable("refused");
    rec.markUnavailable("the CDP Network domain could not be enabled on the Stagehand session");
    rec.requestWillBeSent(request("1000.1", "https://pay.example/charge"), "target-pay");
    const coverage = markerOf(rec.toJsonl(), "coverage");
    expect(coverage).toMatchObject({
      mainEnable: "refused",
      mainSpansPresent: false,
      childTargetsSeen: 1,
      childTargetsSubscribed: 1,
      childTargetsWithSpans: 1,
    });
    expect(coverage?.note).toContain("no main-frame request was recorded");
    expect(coverage?.note).toContain("may be missing from this log");
    expect(coverage?.note).not.toContain("are missing from this log");
    rec.markMainEnable("confirmed");
    expect(markerOf(rec.toJsonl(), "coverage")).toMatchObject({ mainEnable: "refused" });
  });

  it("aRefusedRedundantEnableCannotRetractMainSpansThatActuallyArrived", () => {
    // The enable is redundant (understudy pre-enables the domain), so its refusal
    // proves nothing about delivery; an untagged span proves events arrived.
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markMainEnable("refused");
    rec.markUnavailable("transient protocol error");
    rec.requestWillBeSent(request("r1", "https://app.example/api/items"));
    rec.responseReceived({
      requestId: "r1",
      response: { url: "https://app.example/api/items", status: 200 },
    });
    const coverage = markerOf(rec.toJsonl(), "coverage");
    expect(coverage).toMatchObject({ mainEnable: "refused", mainSpansPresent: true });
    expect(coverage?.note).toContain("main-frame Network events reached this log");
    expect(coverage?.note).not.toContain("missing from this log");
    expect(markerOf(rec.toJsonl(), "unavailable")?.note).toBe("transient protocol error");
  });

  it("neverCallsATargetsRequestsAbsentWhenItsOwnSpansAreInTheLog", () => {
    // A target whose subscription was never confirmed still delivers through the
    // listeners attached before the enable. Only an announced target with no
    // spans is one this log cannot speak for.
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markMainEnable("confirmed");
    rec.markChildTargetSeen("target-pay");
    rec.markChildTargetSeen("target-map");
    rec.requestWillBeSent(request("r1", "https://pay.example/charge"), "target-pay");
    const coverage = markerOf(rec.toJsonl(), "coverage");
    expect(coverage).toMatchObject({
      childTargetsSeen: 2,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 1,
    });
    expect(coverage?.note).toContain(
      "requests made by the 1 unsubscribed target(s) are NOT in this log",
    );
    expect(coverage?.note).toContain(
      "1 target(s) whose subscription was never confirmed have requests in this log anyway",
    );
  });

  it("anAnnouncedChildWithZeroSpansAnywhereStillYieldsTheMarker", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.markChildTargetSeen("target-pay");
    const jsonl = rec.toJsonl();
    expect(jsonl).not.toBe("");
    const records = parseJsonl(jsonl);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "coverage",
      mainEnable: "unknown",
      mainSpansPresent: false,
      childTargetsSeen: 1,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
    });
    expect(markerOf(jsonl, "coverage")?.note).toContain(
      "requests made by the 1 unsubscribed target(s) are NOT in this log",
    );
  });

  it("theCoverageMarkerIsAbsentFromALogWithNoFactToState", () => {
    const quiet = createNetworkRecorder({ now: clock().now });
    quiet.markMainEnable("confirmed");
    expect(quiet.toJsonl()).toBe("");

    const broken = createNetworkRecorder({ now: clock().now });
    broken.markUnavailable("no CDP session was reachable");
    expect(markerOf(broken.toJsonl(), "coverage")).toBeUndefined();
  });
});

describe("captured-URL redaction", () => {
  it("keepsOriginAndPathButMarksTheQueryAndFragmentAsRedacted", () => {
    expect(redactCapturedUrl("https://app.example/cb?code=SEEKRIT&state=xy#access_token=T")).toBe(
      "https://app.example/cb?<redacted>#<redacted>",
    );
  });

  it("dropsBasicAuthUserinfo", () => {
    expect(redactCapturedUrl("https://user:pw@app.example/admin")).toBe(
      "https://app.example/admin",
    );
  });

  it.each([
    ["//account:opaqueCredential@192.0.2.10/private", "//192.0.2.10/private"],
    [
      "//account:opaqueCredential@192.0.2.10/private?state=queryValue#fragmentValue",
      "//192.0.2.10/private?<redacted>#<redacted>",
    ],
    ["//account@192.0.2.10/private", "//192.0.2.10/private"],
    ["//:opaqueCredential@[2001:db8::1]/private", "//[2001:db8::1]/private"],
    ["//acc%6funt:opaque%43redential@192.0.2.10/private", "//192.0.2.10/private"],
    ["//account:opaqueCredential@192.0.2.999/private?state=x#y", "//<redacted>"],
    ["//account:opaqueCredential@/private", "//<redacted>"],
    ["//192.0.2.10/private", "//192.0.2.10/private"],
    ["//192.0.2.10:443/private", "//192.0.2.10:443/private"],
    ["//192.0.2.10:80/private", "//192.0.2.10:80/private"],
  ])("redactsProtocolRelativeAuthoritiesAndFailsClosedOnInvalidHosts: %s", (raw, expected) => {
    expect(redactCapturedUrl(raw)).toBe(expected);
  });

  it("leavesACleanUrlIntactSoTheLogStaysReadable", () => {
    expect(redactCapturedUrl("https://app.example/api/items")).toBe(
      "https://app.example/api/items",
    );
  });

  it("neverWritesTheInlineBodyOfADataUrlWhileKeepingItsMediaType", () => {
    // Chromium's Network domain reports `data:` requests, and the payload is the
    // URL itself.
    expect(redactCapturedUrl("data:text/plain;base64,c2VjcmV0LXRva2VuLTEyMw==")).toBe(
      "data:text/plain;base64,<redacted>",
    );
    // For some media types the payload itself contains a `?`.
    expect(redactCapturedUrl('data:image/svg+xml,<svg width="1"?x</svg>')).toBe(
      "data:image/svg+xml,<redacted>",
    );
    expect(redactCapturedUrl("data:c2VjcmV0")).toBe("data:<redacted>");
  });

  it("keepsABlobUrlHierarchicalInsteadOfFabricatingAnAuthority", () => {
    expect(redactCapturedUrl("blob:https://app.example/2f1b-uuid")).toBe(
      "blob:https://app.example/2f1b-uuid",
    );
    expect(redactCapturedUrl("about:blank")).toBe("about:blank");
  });

  it("keepsOnlyTheSchemeOfAnOpaqueUrlThatCouldCarryAnything", () => {
    expect(redactCapturedUrl("javascript:fetch('/x',{headers:{a:'SEEKRIT'}})")).toBe(
      "javascript:<redacted>",
    );
  });

  it("redactsACustomSchemeThatDoesHaveAnAuthorityLikeAnyOtherUrl", () => {
    expect(redactCapturedUrl("myapp://auth/callback?token=SEEKRIT")).toBe(
      "myapp://auth/callback?<redacted>",
    );
    expect(redactCapturedUrl("file:///srv/app/index.html")).toBe("file:///srv/app/index.html");
  });

  it("boundsACapturedUrlSoThePageCannotDecideTheArtifactSize", () => {
    const huge = `https://app.example/${"a".repeat(CAPTURED_URL_MAX * 2)}`;
    const out = redactCapturedUrl(huge);
    expect(out.length).toBe(CAPTURED_URL_MAX + "…<truncated>".length);
    expect(out.endsWith("…<truncated>")).toBe(true);
  });

  it("scrubsAnUnparseableTokenBearingUrlByStringSurgery", () => {
    expect(redactCapturedUrl("/auth/callback?code=SEEKRIT#tok=T")).toBe(
      "/auth/callback?<redacted>#<redacted>",
    );
  });
});

describe("ambient network capture — the quiet clock", () => {
  it("isInfinitelyQuietBeforeAnyRequestAndZeroWhileOneAwaitsItsAnswer", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    expect(r.quietMs()).toBe(Number.POSITIVE_INFINITY);
    r.requestWillBeSent(request("1", "https://app.example/api/team"));
    c.advance(400);
    expect(r.quietMs()).toBe(0);
  });

  it("countsQuietFromTheLastAnswerNotFromTheRequest", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    r.requestWillBeSent(request("1", "https://app.example/api/team"));
    c.advance(300);
    r.responseReceived({
      requestId: "1",
      response: { url: "https://app.example/api/team", status: 200 },
    });
    r.loadingFinished({ requestId: "1" });
    c.advance(120);
    expect(r.quietMs()).toBe(120);
  });

  it("aFailedRequestSettlesTheClockLikeAnAnswer", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    r.requestWillBeSent(request("1", "https://app.example/api/team"));
    c.advance(50);
    r.loadingFailed({ requestId: "1", errorText: "net::ERR_ABORTED" });
    c.advance(30);
    expect(r.quietMs()).toBe(30);
  });

  it("stopsHoldingTheClockForARequestUnansweredPastTheHorizon", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    r.requestWillBeSent(request("poll", "https://app.example/api/events"));
    c.advance(IN_FLIGHT_HORIZON_MS - 1);
    expect(r.quietMs()).toBe(0);
    c.advance(1);
    expect(r.quietMs()).toBe(IN_FLIGHT_HORIZON_MS);
  });
});

describe("ambient network capture — what never holds the quiet clock", () => {
  const headers = (r: ReturnType<typeof createNetworkRecorder>, id: string, url: string) =>
    r.responseReceived({ requestId: id, response: { url, status: 200 } });
  /** Headers and the whole body. */
  const answer = (r: ReturnType<typeof createNetworkRecorder>, id: string, url: string) => {
    headers(r, id, url);
    r.loadingFinished({ requestId: id });
  };

  it.each(["EventSource", "WebSocket"])("aStreamNeitherHoldsNorResetsTheClock (%s)", (type) => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    r.requestWillBeSent(request("1", "https://app.example/api/team"));
    answer(r, "1", "https://app.example/api/team");
    c.advance(300);
    r.requestWillBeSent(request("stream", "https://app.example/events", { type }));
    c.advance(40);
    // Still open, and the clock reads as if it had never started.
    expect(r.quietMs()).toBe(340);
    expect(parseSpans(r.toJsonl()).map((span) => span.requestId)).toEqual(["1", "stream"]);
  });

  it("anIdenticalRequestThatKeepsAnsweringStopsCountingAsAPoll", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const poll = "https://app.example/api/status?room=7";
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(request(`p${i}`, poll));
      expect(r.quietMs()).toBe(0);
      answer(r, `p${i}`, poll);
      c.advance(200);
    }
    r.requestWillBeSent(request("p-next", poll));
    c.advance(50);
    expect(r.quietMs()).toBe(250);
    // The same path with another query is another request, and counts.
    r.requestWillBeSent(request("other", "https://app.example/api/status?room=8"));
    expect(r.quietMs()).toBe(0);
  });

  it("everyDistinctCallToOneUrlHoldsTheClockHoweverManyCameBefore", () => {
    // GraphQL, tRPC and JSON-RPC send everything to one URL: only the body
    // tells a fifth, different query from a poll.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/graphql";
    const post = (id: string, query: string) =>
      request(id, url, {
        request: { method: "POST", url, postData: JSON.stringify({ query }), hasPostData: true },
      });
    for (let i = 1; i <= 5; i++) {
      r.requestWillBeSent(post(`q${i}`, `query Q${i} { item${i} }`));
      c.advance(50);
      expect(r.quietMs()).toBe(0);
      answer(r, `q${i}`, url);
    }
    // The identical body, repeated, is a poll from its fourth send on.
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(post(`same${i}`, "query Unread { count }"));
      expect(r.quietMs()).toBe(0);
      answer(r, `same${i}`, url);
    }
    c.advance(70);
    r.requestWillBeSent(post("same-next", "query Unread { count }"));
    expect(r.quietMs()).toBe(70);
  });

  it("aPostWhoseBodyTheEventDidNotCarryIsNeverTakenForAPoll", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/rpc";
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS + 2; i++) {
      r.requestWillBeSent(
        request(`big${i}`, url, { request: { method: "POST", url, hasPostData: true } }),
      );
      c.advance(40);
      expect(r.quietMs()).toBe(0);
      answer(r, `big${i}`, url);
    }
  });

  it("theBodyOfACountedRequestIsNeverWrittenToTheLog", () => {
    const r = createNetworkRecorder();
    const url = "https://app.example/graphql";
    r.requestWillBeSent(
      request("q", url, {
        request: { method: "POST", url, postData: '{"query":"SEEKRIT-BODY"}', hasPostData: true },
      }),
    );
    expect(r.toJsonl()).not.toContain("SEEKRIT-BODY");
  });

  it("aShortChainToOneEndpointStillHoldsTheClockOnEveryLeg", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(request(`c${i}`, "https://app.example/api/page"));
      c.advance(100);
      expect(r.quietMs()).toBe(0);
      answer(r, `c${i}`, "https://app.example/api/page");
    }
  });

  it("aRequestInFlightBeforeTheActionBeganDoesNotHoldItsClock", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    r.requestWillBeSent(request("long-poll", "https://app.example/hmr"));
    c.advance(500);
    const began = c.now();
    c.advance(20);
    expect(r.quietMs()).toBe(0);
    expect(r.quietMs(began)).toBe(520);
    // One the action caused does hold it.
    r.requestWillBeSent(request("mine", "https://app.example/api/save"));
    expect(r.quietMs(began)).toBe(0);
  });

  it("aNavigationOfThePageForgetsWhatTheOldDocumentAwaitedAndItsPolls", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const poll = "https://app.example/api/status";
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(request(`p${i}`, poll));
      answer(r, `p${i}`, poll);
    }
    // Never answered and never reported failed: the old document's request.
    r.requestWillBeSent(request("orphan", "https://app.example/api/slow"));
    c.advance(100);
    // An iframe's document is not the page navigating.
    r.requestWillBeSent(
      request("frame", "https://ads.example/", { type: "Document", frameId: "child" }),
    );
    answer(r, "frame", "https://ads.example/");
    expect(r.quietMs()).toBe(0);
    r.requestWillBeSent(
      request("nav", "https://app.example/next", {
        type: "Document",
        frameId: "main",
        loaderId: "nav",
      }),
    );
    // Still the old page until the new document commits.
    expect(r.quietMs()).toBe(0);
    r.frameNavigated({ frame: { id: "main", loaderId: "nav" } });
    answer(r, "nav", "https://app.example/next");
    c.advance(300);
    expect(r.quietMs()).toBe(300);
    // The new document's first call to the old poll endpoint counts again.
    r.requestWillBeSent(request("fresh", poll));
    expect(r.quietMs()).toBe(0);
  });

  it("aRequestHoldsUntilItsBodyHasArrivedNotJustItsHeaders", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/report";
    r.requestWillBeSent(request("1", url));
    headers(r, "1", url);
    c.advance(900);
    // The page draws after response.json(): until then it is still loading.
    expect(r.quietMs()).toBe(0);
    r.loadingFinished({ requestId: "1" });
    c.advance(120);
    expect(r.quietMs()).toBe(120);
  });

  it("aBodyThePageNeverReadsStopsHoldingOnceItsDeclaredLengthHasArrived", () => {
    // Chromium sends no loadingFinished for a fetch that only checks response.ok.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/save";
    r.requestWillBeSent(request("1", url, { type: "Fetch" }));
    r.responseReceived({
      requestId: "1",
      response: { url, status: 200, headers: { "Content-Length": "10" } },
    });
    r.dataReceived({ requestId: "1", dataLength: 4, encodedDataLength: 0 });
    c.advance(50);
    expect(r.quietMs()).toBe(0);
    r.dataReceived({ requestId: "1", dataLength: 6, encodedDataLength: 0 });
    c.advance(70);
    expect(r.quietMs()).toBe(70);
  });

  it("aCompressedBodyIsMeasuredInTheBytesItsLengthCounts", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/report";
    r.requestWillBeSent(request("1", url, { type: "Fetch" }));
    r.responseReceived({
      requestId: "1",
      response: {
        url,
        status: 200,
        headers: { "content-length": "100", "content-encoding": "gzip" },
      },
    });
    // 900 unpacked bytes are only 40 of the 100 on the wire.
    r.dataReceived({ requestId: "1", dataLength: 900, encodedDataLength: 40 });
    expect(r.quietMs()).toBe(0);
    r.dataReceived({ requestId: "1", dataLength: 1_400, encodedDataLength: 60 });
    c.advance(30);
    expect(r.quietMs()).toBe(30);
  });

  it.each([
    { name: "a 204", extra: {}, response: { status: 204 } },
    {
      name: "an empty body",
      extra: {},
      response: { status: 200, headers: { "content-length": "0" } },
    },
    {
      name: "a HEAD",
      extra: { request: { method: "HEAD", url: "https://app.example/api/ping" } },
      response: { status: 200, headers: { "content-length": "512" } },
    },
  ])("$nameHasNoBodyToWaitFor", ({ extra, response }) => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/ping";
    r.requestWillBeSent(request("1", url, extra));
    r.responseReceived({ requestId: "1", response: { url, ...response } });
    c.advance(25);
    expect(r.quietMs()).toBe(25);
  });

  it("aFetchThatDeclaresItselfAnEventStreamStopsHoldingAtItsHeaders", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/events";
    r.requestWillBeSent(request("1", url, { type: "Fetch" }));
    expect(r.quietMs()).toBe(0);
    r.responseReceived({
      requestId: "1",
      response: { url, status: 200, mimeType: "text/event-stream" },
    });
    c.advance(10);
    expect(r.quietMs()).toBeGreaterThan(0);
  });

  it.each([
    { name: "GET refetch", extra: {} },
    {
      name: "POST",
      extra: {
        request: {
          method: "POST",
          url: "https://app.example/api/todos",
          postData: '{"op":"increment"}',
          hasPostData: true,
        },
      },
    },
  ])("theSame$nameSentOncePerActionAlwaysHolds", ({ extra }) => {
    // Four clicks, each refetching the same list or sending the same POST.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/todos";
    for (let click = 1; click <= 6; click++) {
      r.actionBegan();
      r.requestWillBeSent(request(`c${click}`, url, extra));
      c.advance(300);
      expect(r.quietMs(), `click ${click}`).toBe(0);
      answer(r, `c${click}`, url);
      c.advance(400);
    }
  });

  it("aRequestThatRepeatsItselfWithinOneActionIsAPollInLaterActionsToo", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const poll = "https://app.example/api/status";
    r.actionBegan();
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(request(`p${i}`, poll));
      answer(r, `p${i}`, poll);
      c.advance(200);
    }
    r.actionBegan();
    r.requestWillBeSent(request("later", poll));
    c.advance(50);
    expect(r.quietMs()).toBe(250);
  });

  it("copiesOfOneRequestSentSideBySideAreNotAPoll", () => {
    // Three components mount and each fetches the same list.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const url = "https://app.example/api/me";
    for (let round = 0; round < 2; round++) {
      r.actionBegan();
      for (const id of ["a", "b", "c", "d"]) r.requestWillBeSent(request(`${round}${id}`, url));
      expect(r.quietMs()).toBe(0);
      for (const id of ["a", "b", "c", "d"]) answer(r, `${round}${id}`, url);
      c.advance(300);
    }
    r.requestWillBeSent(request("again", url));
    expect(r.quietMs()).toBe(0);
  });

  it("aPageRestoredFromTheBackForwardCacheHasItsRequestsWaitedFor", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("list", "https://app.example/list"));
    answer(r, "list", "https://app.example/list");
    r.requestWillBeSent(doc("detail", "https://app.example/detail"));
    answer(r, "detail", "https://app.example/detail");
    // Back: the list page returns with no document request of its own.
    r.frameNavigated({ frame: { id: "main", loaderId: "list" } });
    r.frameNavigated({ frame: { id: "child", parentId: "main", loaderId: "ad" } });
    c.advance(100);
    r.requestWillBeSent(
      request("refresh", "https://app.example/api/list", { frameId: "main", loaderId: "list" }),
    );
    expect(r.quietMs()).toBe(0);
  });

  it("aRequestTheOutgoingDocumentSendsAfterTheNavigationBeganNeverHoldsTheNewPage", () => {
    // Until the new document commits, the old one keeps running its timers. A
    // poll it sends in that gap is torn down with it, and Chromium reports
    // neither an answer nor a failure for it.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("old-doc", "https://app.example/"));
    answer(r, "old-doc", "https://app.example/");
    r.requestWillBeSent(doc("new-doc", "https://app.example/next"));
    r.requestWillBeSent(
      request("late", "https://app.example/poll", { frameId: "main", loaderId: "old-doc" }),
    );
    r.frameNavigated({ frame: { id: "main", loaderId: "new-doc" } });
    answer(r, "new-doc", "https://app.example/next");
    // One more, whose event was still on its way when the page changed.
    r.requestWillBeSent(
      request("later", "https://app.example/poll", { frameId: "main", loaderId: "old-doc" }),
    );
    c.advance(300);
    expect(r.quietMs()).toBe(300);
    // The new document's own request, and an iframe's, still hold it.
    r.requestWillBeSent(
      request("own", "https://app.example/api", { frameId: "main", loaderId: "new-doc" }),
    );
    expect(r.quietMs()).toBe(0);
    answer(r, "own", "https://app.example/api");
    r.requestWillBeSent(
      request("framed", "https://ads.example/x", { frameId: "child", loaderId: "child-doc" }),
    );
    expect(r.quietMs()).toBe(0);
  });

  it.each([
    {
      name: "is canceled or becomes a download",
      end: (r: ReturnType<typeof createNetworkRecorder>) =>
        r.loadingFailed({ requestId: "nav", errorText: "net::ERR_ABORTED" }),
    },
    {
      name: "answers 204",
      end: (r: ReturnType<typeof createNetworkRecorder>) => {
        r.responseReceived({
          requestId: "nav",
          response: { url: "https://app.example/export", status: 204 },
        });
        r.loadingFinished({ requestId: "nav" });
      },
    },
    { name: "is still undecided", end: () => undefined },
  ])("aSaveAlreadyRunningStillHoldsWhenANavigation$name", ({ name, end }) => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("page", "https://app.example/"));
    answer(r, "page", "https://app.example/");
    r.frameNavigated({ frame: { id: "main", loaderId: "page" } });
    // A poll the page has proved, and a save it is waiting on.
    const poll = "https://app.example/api/status";
    for (let i = 0; i < REPEAT_REQUEST_ANSWERS; i++) {
      r.requestWillBeSent(request(`p${i}`, poll, { frameId: "main", loaderId: "page" }));
      answer(r, `p${i}`, poll);
    }
    r.requestWillBeSent(
      request("save", "https://app.example/api/save", { frameId: "main", loaderId: "page" }),
    );
    r.requestWillBeSent(doc("nav", "https://app.example/export"));
    end(r);
    c.advance(400);
    // The page never left: its save still holds, and its poll is still a poll.
    expect(r.quietMs()).toBe(0);
    answer(r, "save", "https://app.example/api/save");
    // A navigation still under way is itself something to wait for.
    if (name === "is still undecided") {
      expect(r.quietMs()).toBe(0);
      return;
    }
    c.advance(300);
    r.requestWillBeSent(request("p-next", poll, { frameId: "main", loaderId: "page" }));
    c.advance(50);
    expect(r.quietMs()).toBe(350);
  });

  it("aNewDocumentsOwnRequestCommitsItWhenNoFrameEventWasHeard", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("page", "https://app.example/"));
    answer(r, "page", "https://app.example/");
    r.requestWillBeSent(
      request("orphan", "https://app.example/api/slow", { frameId: "main", loaderId: "page" }),
    );
    r.requestWillBeSent(doc("next", "https://app.example/next"));
    r.responseReceived({
      requestId: "next",
      response: { url: "https://app.example/next", status: 200 },
    });
    r.requestWillBeSent(
      request("css", "https://app.example/app.css", { frameId: "main", loaderId: "next" }),
    );
    answer(r, "css", "https://app.example/app.css");
    r.loadingFinished({ requestId: "next" });
    c.advance(250);
    expect(r.quietMs()).toBe(250);
  });

  it("aRequestFromADocumentNeverSeenReplacedIsWaitedForNotPresumedStale", () => {
    // A commit that went unheard (a frame swapped with its renderer): the
    // requests of the page now on screen carry a loader nothing announced.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("page", "https://app.example/"));
    answer(r, "page", "https://app.example/");
    r.frameNavigated({ frame: { id: "main", loaderId: "page" } });
    c.advance(500);
    r.requestWillBeSent(
      request("x", "https://other.example/api", { frameId: "main", loaderId: "unannounced" }),
    );
    c.advance(100);
    expect(r.quietMs()).toBe(0);
  });

  it("aPendingRequestPushedOutOfTheLogByABurstStillHolds", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, cap: 4 });
    r.requestWillBeSent(request("save", "https://app.example/api/save"));
    for (let i = 0; i < 6; i++) {
      r.requestWillBeSent(request(`img${i}`, `https://app.example/img/${i}.png`));
      answer(r, `img${i}`, `https://app.example/img/${i}.png`);
    }
    c.advance(400);
    expect(r.quietMs()).toBe(0);
    // Its answer still ends the wait, though the log no longer has the request.
    r.loadingFinished({ requestId: "save" });
    c.advance(90);
    expect(r.quietMs()).toBe(90);
  });

  it("aRequestThatFailsAfterABurstPushedItOutOfTheLogStopsHolding", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, cap: 4 });
    r.requestWillBeSent(request("save", "https://app.example/api/save"));
    for (let i = 0; i < 6; i++) {
      r.requestWillBeSent(request(`img${i}`, `https://app.example/img/${i}.png`));
      answer(r, `img${i}`, `https://app.example/img/${i}.png`);
    }
    expect(r.quietMs()).toBe(0);
    r.loadingFailed({ requestId: "save", errorText: "net::ERR_FAILED" });
    c.advance(90);
    expect(r.quietMs()).toBe(90);
  });

  it("aPendingRequestDroppedToBoundMemoryIsStillReportedToAStepThatAskedAboutIt", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const since = c.now();
    r.requestWillBeSent(request("save", "https://app.example/api/save"));
    c.advance(IN_FLIGHT_HORIZON_MS + 1);
    for (let i = 0; i < 600; i++)
      r.requestWillBeSent(request(`img${i}`, `https://app.example/img/${i}.png`));
    for (let i = 0; i < 600; i++) answer(r, `img${i}`, `https://app.example/img/${i}.png`);
    c.advance(400);
    expect(r.quietMs(since)).toBe(0);
    // A later step did not ask about it, and a new page has nothing to do with it.
    expect(r.quietMs(c.now() - 400)).toBeGreaterThan(0);
    r.frameNavigated({ frame: { id: "main", loaderId: "next" } });
    expect(r.quietMs(since)).toBeGreaterThan(0);
  });

  it("aRequestStartedWithinTheAskedSpanHoldsHoweverLongItHasRun", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now });
    const since = c.now();
    c.advance(1_000);
    r.requestWillBeSent(request("export", "https://app.example/api/export"));
    // The step before this one waited 12 s on something else.
    c.advance(IN_FLIGHT_HORIZON_MS + 2_000);
    expect(r.quietMs(since)).toBe(0);
    // With no span asked for, a request that old is taken for lost, as before.
    expect(r.quietMs()).toBeGreaterThan(0);
  });

  it("aNavigationReplacedByAnotherCommitsOnlyTheOneThatArrives", () => {
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("page", "https://app.example/"));
    answer(r, "page", "https://app.example/");
    r.frameNavigated({ frame: { id: "main", loaderId: "page" } });
    r.requestWillBeSent(
      request("save", "https://app.example/api/save", { frameId: "main", loaderId: "page" }),
    );
    r.requestWillBeSent(doc("first", "https://app.example/a"));
    r.requestWillBeSent(doc("second", "https://app.example/b"));
    r.loadingFailed({ requestId: "first", errorText: "net::ERR_ABORTED" });
    // Still on the old page until the second one arrives.
    expect(r.quietMs()).toBe(0);
    answer(r, "second", "https://app.example/b");
    r.frameNavigated({ frame: { id: "main", loaderId: "second" } });
    c.advance(200);
    // The old page's save left with it.
    expect(r.quietMs()).toBe(200);
  });

  it("aNavigationThatNeverCommitsLeavesTheStayingDocumentsRequestsCounting", () => {
    // A download or a 204 starts a navigation the page never makes.
    const c = clock();
    const r = createNetworkRecorder({ now: c.now, mainFrameId: () => "main" });
    const doc = (id: string, url: string) =>
      request(id, url, { type: "Document", frameId: "main", loaderId: id });
    r.requestWillBeSent(doc("page", "https://app.example/"));
    answer(r, "page", "https://app.example/");
    r.requestWillBeSent(doc("download", "https://app.example/report.csv"));
    r.loadingFailed({ requestId: "download", errorText: "net::ERR_ABORTED" });
    c.advance(100);
    r.requestWillBeSent(
      request("after", "https://app.example/api", { frameId: "main", loaderId: "page" }),
    );
    expect(r.quietMs()).toBe(0);
  });
});

describe("sent-request ring is opt-in", () => {
  const post = request("r1", "https://app.example/api/items", {
    request: {
      method: "POST",
      url: "https://app.example/api/items",
      postData: JSON.stringify({ name: "x" }),
      headers: { "content-type": "application/json" },
    },
  });

  it("collectsNothingUnlessTheSuiteOptedIn", () => {
    const rec = createNetworkRecorder({ now: clock().now });
    rec.requestWillBeSent(post);
    expect(rec.requestCursor()).toBe(0);
    expect(rec.requestsSince(0)).toEqual({ requests: [], lost: false });
    // the span log is unaffected
    expect(parseSpans(rec.toJsonl())).toHaveLength(1);
  });

  it("collectsTheSentRequestWhenOptedIn", () => {
    const rec = createNetworkRecorder({ now: clock().now, trackSent: true });
    rec.requestWillBeSent(post);
    expect(rec.requestCursor()).toBe(1);
    expect(rec.requestsSince(0).requests).toEqual([
      { method: "POST", url: "https://app.example/api/items", keys: ["name"] },
    ]);
  });
});
