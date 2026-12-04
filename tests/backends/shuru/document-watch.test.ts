import { describe, expect, it } from "vitest";
import { createDocumentWatch } from "../../../src/backends/shuru/guest/document-watch.js";

const doc = (over: object = {}, headers: object = {}) => ({
  type: "Document",
  frameId: "main",
  response: { status: 200, url: "https://app.test/", headers: { "X-Zone": "docs", ...headers } },
  ...over,
});
const watchOn = (main: string | undefined = "main") => createDocumentWatch(() => main);

describe("createDocumentWatch", () => {
  it("reads nothing until a main-frame document answers", () => {
    const { read } = watchOn().begin(["x-zone"]);
    expect(read()).toBeNull();
  });

  it("answers from the main frame's document, by lowercase header name", () => {
    const watch = watchOn();
    const cursor = watch.begin(["x-zone", "x-absent"]);
    watch.responseReceived(doc());
    expect(cursor.read()).toEqual({
      status: 200,
      url: "https://app.test/",
      headers: { "x-zone": "docs", "x-absent": null },
    });
  });

  it("keeps only the headers it was asked for", () => {
    const watch = watchOn();
    const cursor = watch.begin(["x-zone"]);
    watch.responseReceived(doc({}, { "Set-Cookie": "session=secret" }));
    expect(cursor.read()?.headers).toEqual({ "x-zone": "docs" });
  });

  it.each([
    ["an iframe's document", doc({ frameId: "child" })],
    ["a script response", doc({ type: "Script" })],
    ["a fetch from the page", doc({ type: "Fetch" })],
  ])("never takes %s", (_name, event) => {
    const watch = watchOn();
    const cursor = watch.begin(["x-zone"]);
    watch.responseReceived(doc());
    watch.responseReceived({ ...event, response: { status: 500, headers: {} } });
    expect(cursor.read()?.status).toBe(200);
  });

  it("the latest main-frame document wins, as after a retried navigation", () => {
    const watch = watchOn();
    const cursor = watch.begin(["x-zone"]);
    watch.responseReceived(doc({ response: { status: 503, headers: {} } }));
    watch.responseReceived(doc());
    expect(cursor.read()?.status).toBe(200);
  });

  it("attributes nothing when the main frame is unknown", () => {
    const watch = watchOn(undefined);
    const cursor = watch.begin(["x-zone"]);
    watch.responseReceived({ ...doc(), frameId: undefined });
    expect(cursor.read()).toBeNull();
  });

  it("ignores a document from before it opened, and after it closed", () => {
    const watch = watchOn();
    watch.responseReceived(doc());
    const cursor = watch.begin(["x-zone"]);
    expect(cursor.read()).toBeNull();
    cursor.close();
    watch.responseReceived(doc());
    expect(cursor.read()).toBeNull();
  });
});
