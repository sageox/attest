import type { VerbContext } from "@sageox/attest";

// Type-only framework import so the transpiled module loads in the guest.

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
