// The framework import is type-only, so the transpiled bundle module loads on
// stock Node inside the session.
import type { VerbContext } from "../../../../../../../src/index.js";

export const verbs = {
  async open(ctx: VerbContext, body?: { url?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "goto",
      payload: { path: typeof body?.url === "string" ? body.url : "", timeoutMs: null },
    });
    return outcome.raw;
  },

  async extract(ctx: VerbContext, body?: { query?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "extract",
      payload: { query: typeof body?.query === "string" ? body.query : "", timeoutMs: null },
    });
    return outcome.raw;
  },

  async act(ctx: VerbContext, body?: { instruction?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "act",
      payload: {
        instruction: typeof body?.instruction === "string" ? body.instruction : "",
        variables: null,
        timeoutMs: null,
      },
    });
    return outcome.raw;
  },
};
