// The status wait's eviction guarantee, made deterministic. A real PTY
// delivers a burst in ~1 KiB chunks, so whether a late check would still find
// a report in the reader's 256-event log depends on timing. Here one chunk
// carries 302 reports, so the log has evicted `done` before any check can run:
// only a waiter registered before the chunk arrived can see it.
import { describe, expect, it } from "vitest";
import type { PtyBackend, PtyEvents } from "../../../src/executors/tui/pty/backend.js";
import { TuiSession } from "../../../src/executors/tui/session.js";

const report = (pairs: string) => `\x1b]7501;${pairs}\x07`;

function scriptedBackend() {
  let events: PtyEvents | undefined;
  const backend: PtyBackend = {
    name: "script",
    canResize: false,
    spawn(_request, handlers) {
      events = handlers;
      return {
        write: () => undefined,
        resize: () => undefined,
        pause: () => undefined,
        resume: () => undefined,
        signal: () => events?.exit({ code: null, signal: "SIGKILL" }),
        alive: () => false,
        release: () => undefined,
        helperOutput: () => "",
      };
    },
  };
  const deliver = (text: string) => events?.data(Buffer.from(text, "latin1"));
  return { backend, deliver };
}

describe("a status wait", () => {
  it("is satisfied by a report evicted from the log within the same chunk", async () => {
    const { backend, deliver } = scriptedBackend();
    const session = new TuiSession({
      handle: "tui-1",
      backend,
      command: "fake",
      args: [],
      cwd: "/",
      env: {},
      token: null,
      columns: 20,
      rows: 4,
      tag: null,
    });
    deliver(report("state=blocked:kind=permission"));
    const waiting = session.waitFor(
      { kind: "status", wait: { state: "done", after: 1 } },
      5_000,
      new AbortController().signal,
    );
    deliver(report("state=done") + report("state=working").repeat(300));
    const result = await waiting;
    expect(result).toMatchObject({ kind: "matched", statusMatch: { state: "done", seq: 2 } });
    const observed = await session.observe();
    expect(observed.program.events.some((event) => event.seq === 2)).toBe(false);
    expect(observed.program.counts.dropped).toBe(46);
    await session.dispose();
  });
});
