// Type-only framework import, so the bundled module loads on stock Node.
import type { VerbContext } from "../../../../../src/index.js";

export const verbs = {
  async echo(ctx: VerbContext, body?: { text?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "echo",
      kind: "say",
      payload: { text: typeof body?.text === "string" ? body.text : "" },
    });
    return outcome.raw;
  },
};
