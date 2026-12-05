import { describe, expect, it } from "vitest";
import { verbs } from "../../../examples/tui-claude-code/acceptance/drivers/terminal/claude.js";
// The Claude Code example's `open` verb against a stubbed executor: only the
// driver's own decisions are under test, not Claude Code or a PTY.
import type { VerbContext } from "../../../src/index.js";

interface Outcome {
  status: "completed" | "failed";
  raw: Record<string, unknown>;
}
type WaitPayload = { status?: unknown; stable?: unknown };

const FAILED: Outcome = { status: "failed", raw: {} };

function screen(text: string, statusSeq?: number): Outcome {
  const statusMatch = statusSeq === undefined ? null : { state: "idle", seq: statusSeq };
  return { status: "completed", raw: { text, lines: text.split("\n"), statusMatch } };
}

/** `answer` replies to each `waitFor`, in order; every other action completes. */
function harness(answer: (wait: WaitPayload) => Outcome) {
  const state = new Map<string, unknown>();
  const dispatched: { kind: string; payload: Record<string, unknown> }[] = [];
  const ctx = {
    state: {
      get: (key: string) => state.get(key),
      set: (key: string, v: unknown) => state.set(key, v),
    },
    async dispatch(action: { kind: string; payload: Record<string, unknown> }): Promise<Outcome> {
      dispatched.push(action);
      if (action.kind === "start") return { status: "completed", raw: { handle: "tui-1" } };
      if (action.kind === "waitFor") return answer(action.payload);
      return { status: "completed", raw: {} };
    },
  } as unknown as VerbContext;
  const kinds = () =>
    dispatched.map((a) =>
      a.kind === "waitFor" ? `waitFor:${"status" in a.payload ? "status" : "stable"}` : a.kind,
    );
  return { ctx, kinds };
}

describe("examples/claude-code open", () => {
  it("fails, naming both waits, when no status arrives and the screen never settles", async () => {
    // An installed `claude` that exits during startup: every wait fails.
    const { ctx, kinds } = harness(() => FAILED);
    await expect(verbs.open(ctx)).rejects.toThrow(
      /no OSC 7501 "idle" status within 30 s.*screen never held still for 2 s/,
    );
    expect(kinds()).not.toContain("screen");
  });

  it("is ready on the settled screen when no status arrives, without waiting again", async () => {
    const { ctx, kinds } = harness((wait) => (wait.status ? FAILED : screen("> ")));
    await expect(verbs.open(ctx)).resolves.toEqual({ ready: true, reportsStatus: false });
    expect(kinds()).toEqual(["start", "waitFor:status", "waitFor:stable", "screen"]);
  });

  it("accepts the trust dialog, then waits on the status Claude Code reports", async () => {
    let statusWaits = 0;
    const { ctx, kinds } = harness((wait) => {
      if (!wait.status) return screen("Do you trust the files in this folder?");
      statusWaits += 1;
      return statusWaits === 1 ? FAILED : screen("> ", 3);
    });
    await expect(verbs.open(ctx)).resolves.toEqual({ ready: true, reportsStatus: true });
    expect(kinds()).toEqual([
      "start",
      "waitFor:status",
      "waitFor:stable",
      "press",
      "waitFor:status",
      "screen",
    ]);
  });
});
