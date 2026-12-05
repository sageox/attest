// Drives Claude Code's terminal UI. Claude Code (v2.1.295+) reports its state
// over OSC 7501 once the terminal answers its feature query, which the tui
// executor does: `idle` at the prompt, `working` while it answers. Without
// those reports (an older version), the driver falls back to waiting for the
// screen to settle.
import type { VerbContext } from "@sageox/attest";
import type {
  TuiPressAction,
  TuiScreenAction,
  TuiStartAction,
  TuiTypeAction,
  TuiWaitForAction,
  TuiWaitRaw,
} from "@sageox/attest-driver-tui";

// A first answer can take a while on a cold session; the wait is a condition,
// so a fast answer returns as soon as Claude Code reports it.
const ANSWER_TIMEOUT_MS = 180_000;
// Status reports arrive with the first paint; past this, assume none are coming.
const STATUS_GRACE_MS = 30_000;
// Claude Code's spinner repaints several times a second, so two quiet seconds
// means it has stopped.
const SETTLED_MS = 2_000;

function handle(ctx: VerbContext): string {
  const value = ctx.state.get("claude");
  if (typeof value !== "string") throw new Error("Open Claude Code first");
  return value;
}

async function waitStatus(
  ctx: VerbContext,
  state: "idle" | "working",
  after: number,
  timeoutMs: number,
): Promise<TuiWaitRaw | null> {
  const wait: TuiWaitForAction = {
    executor: "tui",
    kind: "waitFor",
    payload: { handle: handle(ctx), timeoutMs, status: { state, after } },
  };
  const result = await ctx.dispatch(wait);
  return result.status === "completed" ? result.raw : null;
}

async function settle(ctx: VerbContext): Promise<TuiWaitRaw | null> {
  const wait: TuiWaitForAction = {
    executor: "tui",
    kind: "waitFor",
    payload: { handle: handle(ctx), timeoutMs: ANSWER_TIMEOUT_MS, stable: { ms: SETTLED_MS } },
  };
  const result = await ctx.dispatch(wait);
  return result.status === "completed" ? result.raw : null;
}

async function capture(ctx: VerbContext, label: string): Promise<void> {
  const screen: TuiScreenAction = {
    executor: "tui",
    kind: "screen",
    payload: { handle: handle(ctx), label },
  };
  await ctx.dispatch(screen);
}

export const verbs = {
  async open(ctx: VerbContext) {
    const start: TuiStartAction = {
      executor: "tui",
      kind: "start",
      payload: { command: "claude", tag: "claude-code", columns: 120, rows: 40 },
    };
    const started = await ctx.dispatch(start);
    if (started.status !== "completed" || !started.raw.handle)
      throw new Error("Claude Code did not start; is `claude` on the session's PATH?");
    ctx.state.set("claude", started.raw.handle);

    let idle = await waitStatus(ctx, "idle", 0, STATUS_GRACE_MS);
    let settled: TuiWaitRaw | null = null;
    if (idle === null) {
      // No status: an older Claude Code, or a first-run dialog in front of
      // the prompt. A fresh session asks whether to trust the folder.
      settled = await settle(ctx);
      if (settled?.text.includes("trust")) {
        const accept: TuiPressAction = {
          executor: "tui",
          kind: "press",
          payload: { handle: handle(ctx), keys: ["Enter"] },
        };
        await ctx.dispatch(accept);
        idle = await waitStatus(ctx, "idle", 0, STATUS_GRACE_MS);
        // Enter changed the screen, so the dialog's still screen no longer counts.
        if (idle === null) settled = await settle(ctx);
      }
    }
    // Both waits fail when Claude Code exits during startup.
    if (idle === null && settled === null)
      throw new Error(
        `Claude Code never reached its prompt: no OSC 7501 "idle" status within ${STATUS_GRACE_MS / 1000} s, and its screen never held still for ${SETTLED_MS / 1000} s within ${ANSWER_TIMEOUT_MS / 1000} s`,
      );
    ctx.state.set("mode", idle ? "status" : "stable");
    ctx.state.set("seq", idle?.statusMatch?.seq ?? 0);
    await capture(ctx, "Claude Code at its prompt");
    return { ready: true, reportsStatus: idle !== null };
  },

  async ask(ctx: VerbContext, body: { prompt: string }) {
    const type: TuiTypeAction = {
      executor: "tui",
      kind: "type",
      payload: { handle: handle(ctx), text: body.prompt },
    };
    await ctx.dispatch(type);
    const submit: TuiPressAction = {
      executor: "tui",
      kind: "press",
      payload: { handle: handle(ctx), keys: ["Enter"] },
    };
    await ctx.dispatch(submit);
    if (ctx.state.get("mode") !== "status") return { working: true };
    const seq = ctx.state.get("seq");
    const idleSeq = typeof seq === "number" ? seq : 0;
    const working = await waitStatus(ctx, "working", idleSeq, STATUS_GRACE_MS);
    ctx.state.set("seq", working?.statusMatch?.seq ?? idleSeq);
    return { working: working !== null };
  },

  async answered(ctx: VerbContext) {
    const seq = ctx.state.get("seq");
    const done =
      ctx.state.get("mode") === "status"
        ? await waitStatus(ctx, "idle", typeof seq === "number" ? seq : 0, ANSWER_TIMEOUT_MS)
        : await settle(ctx);
    await capture(ctx, "Claude Code answered");
    return { idle: done !== null };
  },
};
