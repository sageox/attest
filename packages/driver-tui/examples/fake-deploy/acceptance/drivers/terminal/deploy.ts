// Type-only imports: a driver is bundled into the session, where neither
// package is installed. Actions are written as plain typed literals.
import type { VerbContext } from "@sageox/attest";
import type {
  TuiScreenAction,
  TuiStartAction,
  TuiStopAction,
  TuiTypeAction,
  TuiWaitForAction,
} from "@sageox/attest-driver-tui";

// Staged into every session by `session.fixtures` in attest.server.ts.
const TOOL = "/fixtures/fake-deploy/fake-deploy.mjs";

function handle(ctx: VerbContext): string {
  const value = ctx.state.get("deploy");
  if (typeof value !== "string") throw new Error("Start the deploy first");
  return value;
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
  async start(ctx: VerbContext) {
    const start: TuiStartAction = {
      executor: "tui",
      kind: "start",
      payload: {
        command: "node",
        args: [TOOL, "production"],
        tag: "fake-deploy",
        until: { status: { state: "blocked", kind: "permission" } },
      },
    };
    const started = await ctx.dispatch(start);
    if (started.status !== "completed" || !started.raw.handle || !started.raw.statusMatch)
      throw new Error("The deploy tool never asked for approval");
    ctx.state.set("deploy", started.raw.handle);
    ctx.state.set("asked", started.raw.statusMatch.seq);
    await capture(ctx, "Deploy plan asks for approval");
    return { state: started.raw.statusMatch.state, kind: started.raw.statusMatch.kind };
  },

  async approve(ctx: VerbContext) {
    const approve: TuiTypeAction = {
      executor: "tui",
      kind: "type",
      payload: { handle: handle(ctx), text: "y" },
    };
    const typed = await ctx.dispatch(approve);
    return { typed: typed.status === "completed" };
  },

  async finish(ctx: VerbContext) {
    const asked = ctx.state.get("asked");
    const finished: TuiWaitForAction = {
      executor: "tui",
      kind: "waitFor",
      payload: {
        handle: handle(ctx),
        // `after`: a `done` reported after the approval, not one from before.
        status: { state: "done", after: typeof asked === "number" ? asked : 0 },
      },
    };
    const result = await ctx.dispatch(finished);
    await capture(ctx, "Deploy finished");
    const stop: TuiStopAction = { executor: "tui", kind: "stop", payload: { handle: handle(ctx) } };
    await ctx.dispatch(stop);
    return {
      state: result.raw.statusMatch?.state ?? null,
      deployed: result.raw.lines.some((line) => line.includes("Deployed to production.")),
    };
  },
};
