import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTURED_URL_MAX } from "../../../src/backends/shuru/guest/network-capture.js";
import {
  OTHER_IN_FLIGHT_CAP,
  SEEN_CAP,
  createResponseWatch,
} from "../../../src/backends/shuru/guest/response-watch.js";

const REACT = { method: "POST", urlPath: "/rooms/react" };
const sent = (requestId: string, url: string, method = "POST", extra: object = {}) => ({
  requestId,
  request: { method, url },
  ...extra,
});
const answered = (requestId: string, status: number) => ({
  requestId,
  response: { url: "ignored", status },
});
const signal = () => new AbortController().signal;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a response cursor", () => {
  it.each([202, 403, 500])(
    "returns the status (%i) of the first matching response after it opened",
    async (status) => {
      const watch = createResponseWatch();
      const cursor = watch.begin(REACT);
      const waiting = cursor.wait(1000, signal());
      watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react?x=1"));
      watch.responseReceived(answered("r1", status));
      await expect(waiting).resolves.toEqual({ matched: true, status, failed: false });
    },
  );

  it("answers at once when the response already arrived during the press", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react"));
    watch.responseReceived(answered("r1", 202));
    await expect(cursor.wait(1000, signal())).resolves.toEqual({
      matched: true,
      status: 202,
      failed: false,
    });
  });

  it("ignores a request issued BEFORE it opened, even when its response arrives after", async () => {
    const watch = createResponseWatch();
    watch.requestWillBeSent(sent("early", "https://app.example/rooms/react"));
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(1000, signal());
    watch.responseReceived(answered("early", 202));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(waiting).resolves.toEqual({ matched: false, started: false, seen: [] });
  });

  it("ignores other paths and methods, and lists them (redacted) when nothing matches", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(500, signal());
    watch.requestWillBeSent(sent("a", "https://app.example/rooms/other?t=secret-token"));
    watch.responseReceived(answered("a", 200));
    watch.requestWillBeSent(sent("b", "https://app.example/rooms/react", "GET"));
    watch.responseReceived(answered("b", 200));
    watch.requestWillBeSent(sent("c", "https://app.example/rooms/react/more"));
    watch.loadingFailed({ requestId: "c" });
    await vi.advanceTimersByTimeAsync(500);
    await expect(waiting).resolves.toEqual({
      matched: false,
      started: false,
      seen: [
        { method: "POST", url: "https://app.example/rooms/other?<redacted>", status: 200 },
        { method: "GET", url: "https://app.example/rooms/react", status: 200 },
        { method: "POST", url: "https://app.example/rooms/react/more", status: 0 },
      ],
    });
  });

  it("lists a request the page started and left open, with no status", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(500, signal());
    watch.requestWillBeSent(sent("hang", "https://app.example/events?t=secret-token", "GET"));
    await vi.advanceTimersByTimeAsync(500);
    await expect(waiting).resolves.toEqual({
      matched: false,
      started: false,
      seen: [{ method: "GET", url: "https://app.example/events?<redacted>", status: null }],
    });
  });

  it("matches the method case-insensitively and ignores the query", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin({ method: "post", urlPath: "/rooms/react" });
    const waiting = cursor.wait(1000, signal());
    watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react?t=1#f"));
    watch.responseReceived(answered("r1", 201));
    await expect(waiting).resolves.toMatchObject({ matched: true, status: 201 });
  });

  it("reports a request that got no response as failed, status 0", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(1000, signal());
    watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react"));
    watch.loadingFailed({ requestId: "r1", errorText: "net::ERR_CONNECTION_RESET" });
    await expect(waiting).resolves.toEqual({ matched: true, status: 0, failed: true });
  });

  it("follows a redirect of the click's own request to its final status", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(1000, signal());
    watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react"));
    watch.requestWillBeSent(
      sent("r1", "https://app.example/joined", "GET", {
        redirectResponse: { url: "https://app.example/rooms/react", status: 303 },
      }),
    );
    watch.responseReceived(answered("r1", 200));
    await expect(waiting).resolves.toEqual({ matched: true, status: 200, failed: false });
  });

  it("keeps requests from different targets apart even with the same request id", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(1000, signal());
    watch.requestWillBeSent(sent("1", "https://app.example/rooms/react"), "frame-a");
    watch.requestWillBeSent(sent("1", "https://app.example/other"), "frame-b");
    watch.responseReceived(answered("1", 500), "frame-b");
    watch.responseReceived(answered("1", 202), "frame-a");
    await expect(waiting).resolves.toEqual({ matched: true, status: 202, failed: false });
  });

  it("stops counting once closed", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    cursor.close();
    watch.requestWillBeSent(sent("r1", "https://app.example/rooms/react"));
    watch.responseReceived(answered("r1", 202));
    const waiting = cursor.wait(100, signal());
    await vi.advanceTimersByTimeAsync(100);
    await expect(waiting).resolves.toEqual({ matched: false, started: false, seen: [] });
  });

  it("rejects when the invocation aborts", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const controller = new AbortController();
    const waiting = cursor.wait(1000, controller.signal);
    controller.abort(new Error("invocation aborted"));
    await expect(waiting).rejects.toThrow("invocation aborted");
  });
});

describe("a response cursor's budgets", () => {
  it("keeps the click's settled answer through a flood of later requests (the pin)", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    watch.requestWillBeSent(sent("mine", "https://app.example/rooms/react"));
    watch.responseReceived(answered("mine", 202));
    for (let i = 0; i < OTHER_IN_FLIGHT_CAP * 4; i += 1) {
      watch.requestWillBeSent(sent(`n${i}`, `https://app.example/asset/${i}.js`, "GET"));
      watch.responseReceived(answered(`n${i}`, 200));
    }
    await expect(cursor.wait(1000, signal())).resolves.toEqual({
      matched: true,
      status: 202,
      failed: false,
    });
  });

  it.each([
    ["the click's request fails after a later one answered", "failed", 202],
    ["the click's request answers after a later one failed", 403, "failed"],
  ] as const)("pins the FIRST matching request to start: %s", async (_label, first, second) => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    watch.requestWillBeSent(sent("first", "https://app.example/rooms/react"));
    watch.requestWillBeSent(sent("second", "https://app.example/rooms/react"));
    // The later request settles FIRST; it must never decide the result.
    if (second === "failed") watch.loadingFailed({ requestId: "second" });
    else watch.responseReceived(answered("second", second));
    if (first === "failed") watch.loadingFailed({ requestId: "first" });
    else watch.responseReceived(answered("first", first));
    await expect(cursor.wait(1000, signal())).resolves.toEqual(
      first === "failed"
        ? { matched: true, status: 0, failed: true }
        : { matched: true, status: first, failed: false },
    );
  });

  it("reports a pinned request that never answers as started, not as unseen", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(500, signal());
    watch.requestWillBeSent(sent("first", "https://app.example/rooms/react"));
    watch.requestWillBeSent(sent("second", "https://app.example/rooms/react"));
    watch.responseReceived(answered("second", 202));
    await vi.advanceTimersByTimeAsync(500);
    await expect(waiting).resolves.toEqual({
      matched: false,
      started: true,
      seen: [{ method: "POST", url: "https://app.example/rooms/react", status: 202 }],
    });
  });

  it("bounds what it keeps of other requests, in count and in bytes", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    const waiting = cursor.wait(100, signal());
    // Enough requests to overflow both OTHER_IN_FLIGHT_CAP and SEEN_CAP
    // several times without parsing a gigabyte of synthetic URLs.
    const floodCount = OTHER_IN_FLIGHT_CAP * 4;
    const long = `https://app.example/${"x".repeat(CAPTURED_URL_MAX * 2)}`;
    for (let i = 0; i < floodCount - 1; i += 1)
      watch.requestWillBeSent(sent(`p${i}`, `${long}/${i}`, "GET"));
    const huge = `https://app.example/${"x".repeat(100_000)}/${floodCount - 1}`;
    watch.requestWillBeSent(sent(`p${floodCount - 1}`, huge, "GET"));
    watch.responseReceived(answered(`p${floodCount - 1}`, 200));
    await vi.advanceTimersByTimeAsync(100);
    const answer = await waiting;
    expect(answer.matched).toBe(false);
    const seen = answer.matched ? [] : answer.seen;
    expect(seen).toHaveLength(SEEN_CAP);
    // Half settled (the one that answered is the newest of those), half the
    // newest of the requests still open.
    const settled = seen.slice(0, SEEN_CAP / 2);
    expect(settled.at(-1)?.status).toBe(200);
    expect(seen.slice(SEEN_CAP / 2).every((entry) => entry.status === null)).toBe(true);
    for (const entry of seen)
      expect(entry.url.length).toBeLessThanOrEqual(CAPTURED_URL_MAX + "…<truncated>".length);
  });

  it("tracks nothing more once answered, however many requests follow", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin(REACT);
    watch.requestWillBeSent(sent("mine", "https://app.example/rooms/react"));
    watch.responseReceived(answered("mine", 202));
    for (let i = 0; i < 1000; i += 1)
      watch.requestWillBeSent(sent(`later${i}`, "https://app.example/rooms/react"));
    await expect(cursor.wait(1000, signal())).resolves.toEqual({
      matched: true,
      status: 202,
      failed: false,
    });
  });
});

describe("response watch — named request fields", () => {
  const sent = (id: string, request: object) => ({
    requestId: id,
    request: { url: "https://app.test/consent", method: "POST", ...request },
  });
  const answered = (id: string) => ({ requestId: id, response: { status: 201 } });
  const signal = () => new AbortController().signal;
  const fieldsFrom = async (request: object, requestFields: string[] = ["terms_version"]) => {
    const watch = createResponseWatch();
    const cursor = watch.begin({ method: "POST", urlPath: "/consent", requestFields });
    watch.requestWillBeSent(sent("1", request));
    watch.responseReceived(answered("1"));
    const answer = await cursor.wait(10, signal());
    cursor.close();
    return answer.matched ? answer.requestFields : "unmatched";
  };

  it("returns only the named field of a JSON body", async () => {
    const postData = JSON.stringify({ terms_version: "v3", token: "secret" });
    await expect(fieldsFrom({ postData })).resolves.toEqual({ terms_version: "v3" });
  });

  it("reads a body Chromium reports only as base64 entries", async () => {
    const bytes = Buffer.from(JSON.stringify({ terms_version: "v3" })).toString("base64");
    await expect(fieldsFrom({ postDataEntries: [{ bytes }] })).resolves.toEqual({
      terms_version: "v3",
    });
  });

  it("joins a body split across entries", async () => {
    const whole = Buffer.from(JSON.stringify({ terms_version: "v3" }));
    const postDataEntries = [whole.subarray(0, 5), whole.subarray(5)].map((part) => ({
      bytes: part.toString("base64"),
    }));
    await expect(fieldsFrom({ postDataEntries })).resolves.toEqual({ terms_version: "v3" });
  });

  it.each([
    ["no body", {}],
    ["a body that is not JSON", { postData: "terms_version=v3" }],
    ["a JSON array", { postData: '["terms_version"]' }],
    ["a body without the field", { postData: '{"other":1}' }],
    ["an object value", { postData: '{"terms_version":{"a":1}}' }],
    ["an array value", { postData: '{"terms_version":[1]}' }],
    ["a value over the limit", { postData: JSON.stringify({ terms_version: "x".repeat(1025) }) }],
    [
      "a value over the limit in bytes",
      { postData: JSON.stringify({ terms_version: "é".repeat(600) }) },
    ],
    [
      "a body over the limit only in bytes",
      { postData: JSON.stringify({ terms_version: "v3", pad: "é".repeat(40 * 1024) }) },
    ],
    ["only an inherited name", { postData: '{"a":1}', name: "toString" }],
    [
      "a body over the limit",
      { postData: JSON.stringify({ terms_version: "v3", pad: "x".repeat(70 * 1024) }) },
    ],
    [
      "entries over the limit",
      {
        postDataEntries: [
          {
            bytes: Buffer.from(
              JSON.stringify({ terms_version: "v3", pad: "x".repeat(70 * 1024) }),
            ).toString("base64"),
          },
        ],
      },
    ],
  ])("leaves the field out for %s, and the click still answers", async (_name, request) => {
    const { name, ...rest } = request as { name?: string };
    await expect(fieldsFrom(rest, [name ?? "terms_version"])).resolves.toEqual({});
  });

  it.each([
    ["a number", 3],
    ["a boolean", false],
    ["null", null],
  ])("keeps %s", async (_name, value) => {
    await expect(
      fieldsFrom({ postData: JSON.stringify({ terms_version: value }) }),
    ).resolves.toEqual({ terms_version: value });
  });

  it("leaves out a number JSON.parse could only hold as Infinity", async () => {
    await expect(fieldsFrom({ postData: '{"terms_version":1e400}' })).resolves.toEqual({});
  });

  it("keeps a field named __proto__ as an ordinary field", async () => {
    const answer = await fieldsFrom({ postData: '{"__proto__":"v3"}' }, ["__proto__"]);
    expect(Object.entries(answer as object)).toEqual([["__proto__", "v3"]]);
  });

  it("reads the pinned request's body, never a later matching request's", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin({ method: "POST", urlPath: "/consent", requestFields: ["v"] });
    watch.requestWillBeSent(sent("1", { postData: '{"v":"mine"}' }));
    watch.requestWillBeSent(sent("2", { postData: '{"v":"later"}' }));
    watch.responseReceived(answered("2"));
    watch.responseReceived(answered("1"));
    const answer = await cursor.wait(10, signal());
    cursor.close();
    expect(answer).toEqual({
      matched: true,
      status: 201,
      failed: false,
      requestFields: { v: "mine" },
    });
  });

  it("carries the fields on a request that got no response", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin({ method: "POST", urlPath: "/consent", requestFields: ["v"] });
    watch.requestWillBeSent(sent("1", { postData: '{"v":"mine"}' }));
    watch.loadingFailed({ requestId: "1" });
    const answer = await cursor.wait(10, signal());
    cursor.close();
    expect(answer).toEqual({
      matched: true,
      status: 0,
      failed: true,
      requestFields: { v: "mine" },
    });
  });

  it("adds no field record when none was asked for", async () => {
    const watch = createResponseWatch();
    const cursor = watch.begin({ method: "POST", urlPath: "/consent" });
    watch.requestWillBeSent(sent("1", { postData: '{"v":"mine"}' }));
    watch.responseReceived(answered("1"));
    const answer = await cursor.wait(10, signal());
    cursor.close();
    expect(answer).toEqual({ matched: true, status: 201, failed: false });
  });
});
