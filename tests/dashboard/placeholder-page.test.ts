import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { placeholderPage } from "../../src/dashboard/index.js";

// Runs the page's real client script against a fake DOM and a fake EventSource:
// asserting that the message strings appear in the HTML cannot show that any
// path reaches them. Per the HTML standard, a dropped or refused connection
// leaves `readyState === CONNECTING` while the browser retries; CLOSED happens
// only on a failed handshake or an explicit `close()`.

interface FakeNode {
  textContent: string;
  className: string;
  innerHTML: string;
  scrollTop: number;
  readonly scrollHeight: number;
  readonly children: FakeNode[];
  appendChild(child: FakeNode): void;
}

function node(): FakeNode {
  const children: FakeNode[] = [];
  return {
    textContent: "",
    className: "",
    innerHTML: "",
    scrollTop: 0,
    scrollHeight: 0,
    children,
    appendChild(child: FakeNode): void {
      children.push(child);
    },
  };
}

interface FakeEventSource {
  readonly url: string;
  readyState: number;
  closed: boolean;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  onopen: (() => void) | null;
  close(): void;
}

// The script is stripped first: only elements count, not the strings the
// script passes to `el`.
function declaredIds(html: string): Set<string> {
  const markup = html.replace(/<script>[\s\S]*?<\/script>/g, "");
  return new Set([...markup.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1] as string));
}

function mountPage(runsRoot: string | null): {
  state: FakeNode;
  ids: Record<string, FakeNode>;
  source: FakeEventSource;
  emit(event: Record<string, unknown>): void;
  fail(readyState: number): void;
  open(): void;
} {
  const html = placeholderPage({ runsRoot });
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (script === undefined) throw new Error("the placeholder page served no inline script");

  // An id the served markup does not declare resolves to null, as
  // `document.getElementById` does. A DOM that invented a node for every id
  // would let the script and its markup drift apart with the suite green.
  const allowed = declaredIds(html);
  const ids: Record<string, FakeNode> = {};
  const forId = (id: string): FakeNode | null => {
    if (!allowed.has(id)) return null;
    const existing = ids[id];
    if (existing !== undefined) return existing;
    const created = node();
    ids[id] = created;
    return created;
  };
  const required = (id: string): FakeNode => {
    const found = forId(id);
    if (found === null) throw new Error(`the placeholder page declares no element with id "${id}"`);
    return found;
  };

  let source: FakeEventSource | undefined;
  class EventSourceStub implements FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = EventSourceStub.CONNECTING;
    closed = false;
    onmessage: ((message: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    constructor(readonly url: string) {
      source = this;
    }
    close(): void {
      this.closed = true;
      this.readyState = EventSourceStub.CLOSED;
    }
  }

  runInNewContext(script, {
    document: {
      getElementById: forId,
      createElement: () => node(),
    },
    EventSource: EventSourceStub,
  });

  const mounted = source;
  if (mounted === undefined) throw new Error("the page never opened an EventSource");
  return {
    state: required("state"),
    ids,
    source: mounted,
    emit: (event) => {
      mounted.readyState = EventSourceStub.OPEN;
      mounted.onmessage?.({ data: JSON.stringify(event) });
    },
    fail: (readyState) => {
      mounted.readyState = readyState;
      mounted.onerror?.();
    },
    open: () => {
      mounted.readyState = EventSourceStub.OPEN;
      mounted.onopen?.();
    },
  };
}

const RUN_STARTED = {
  seq: 1,
  kind: "run-started",
  runId: "run-abc",
  features: ["features/checkout.feature"],
};
const RUN_FINISHED = { seq: 2, kind: "run-finished", finalizeStatus: "passed", durationMs: 12 };

const RETRYING = 0; // network error → the browser is re-establishing, forever
const GAVE_UP = 2; // failed handshake, or our own close()

describe("the placeholder page never ends on a dead spinner", () => {
  it("aDroppedStreamMidRunReplacesRunInProgressWithAnHonestSentence", async () => {
    // A dropped socket is a network error: the browser retries and readyState
    // stays CONNECTING.
    const page = mountPage("/tmp/attest-runs");
    page.emit(RUN_STARTED);
    expect(page.state.textContent).toBe("Run in progress…");

    page.fail(RETRYING);
    expect(page.state.textContent).not.toContain("Run in progress");
    expect(page.state.textContent).toContain("Lost the run stream");
    expect(page.state.textContent).toContain("without a run-finished event");
    expect(page.ids.report?.children[0]?.textContent).toBe(
      "/tmp/attest-runs/run-abc/run-report.json",
    );
    expect(page.state.className).toContain("bad");
  });

  it("aStreamThatWasNeverReachableSaysSoInsteadOfConnectingForever", async () => {
    const page = mountPage("/tmp/attest-runs");
    page.fail(RETRYING);
    expect(page.state.textContent).toContain("Cannot reach the run stream");
    expect(page.state.textContent).toContain("attest exec may have exited");
    expect(page.state.className).toContain("bad");
  });

  it("aFatalHandshakeFailureAlsoResolvesToASentence", async () => {
    const page = mountPage(null);
    page.emit(RUN_STARTED);
    page.fail(GAVE_UP);
    expect(page.state.textContent).toContain("The run stream ended");
    expect(page.state.textContent).toContain("without a run-finished event");
    expect(page.ids.report?.textContent).toBe("not persisted (no runs root)");
  });

  it("aFinishedRunClosesTheStreamSoTheBrowserStopsReconnectingToIt", async () => {
    // The server ends the stream after `run-finished`; a browser reads that end
    // as a network error and retries unless the page closes its own side.
    const page = mountPage("/tmp/attest-runs");
    page.emit(RUN_STARTED);
    page.emit(RUN_FINISHED);
    expect(page.source.closed).toBe(true);
    expect(page.state.textContent).toContain("Run complete — passed");
    expect(page.state.className).toContain("done");

    page.fail(GAVE_UP);
    expect(page.state.textContent).toContain("Run complete — passed");
    expect(page.state.className).not.toContain("bad");
  });

  it("aSuccessfulReconnectClearsTheFailureTextItLeftOnScreen", async () => {
    const page = mountPage("/tmp/attest-runs");
    page.emit(RUN_STARTED);
    page.fail(RETRYING);
    expect(page.state.textContent).toContain("Lost the run stream");
    page.open();
    expect(page.state.textContent).toBe("Run in progress…");
    expect(page.state.className).toBe("state");
  });

  it("everyStreamedEventUpdatesTheCountsTheViewIsMadeOf", async () => {
    const page = mountPage("/tmp/attest-runs");
    page.emit(RUN_STARTED);
    page.emit({
      seq: 2,
      kind: "scenario-started",
      scenarioInstanceId: "checkout-i0",
      feature: "features/checkout.feature",
      scenario: "Casey checks out",
    });
    page.emit({ seq: 3, kind: "step-finished" });
    page.emit({
      seq: 4,
      kind: "scenario-finished",
      scenarioInstanceId: "checkout-i0",
      outcome: "failed",
    });
    expect(page.ids.scenarios?.textContent).toBe("1 started · 1 finished");
    expect(page.ids.steps?.textContent).toBe("1 finished");
    expect(page.ids.log?.children.map((c) => c.className)).toEqual(["", "failed"]);
  });

  it("everyElementTheScriptReachesForIsDeclaredInTheMarkupItIsServedWith", () => {
    // `document.getElementById` returns null for an id that moved, `apply()`
    // throws on it, and the `onmessage` try/catch swallows the throw, leaving the
    // spinner up for the whole run.
    const html = placeholderPage({ runsRoot: "/tmp/attest-runs" });
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] as string;
    const reached = [...script.matchAll(/\bel\("([^"]+)"\)/g)].map((match) => match[1] as string);
    expect(reached.length, "the script reaches for no element at all").toBeGreaterThan(0);
    const declared = declaredIds(html);
    expect([...new Set(reached)].filter((id) => !declared.has(id))).toEqual([]);
  });

  it("aMalformedFrameIsIgnoredRatherThanKillingTheView", async () => {
    const page = mountPage("/tmp/attest-runs");
    page.emit(RUN_STARTED);
    page.source.onmessage?.({ data: "{not json" });
    expect(page.state.textContent).toBe("Run in progress…");
    page.emit(RUN_FINISHED);
    expect(page.state.textContent).toContain("Run complete");
  });
});
