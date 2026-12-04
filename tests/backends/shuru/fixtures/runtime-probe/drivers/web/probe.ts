// The framework import is type-only, so the transpiled bundle module is
// dependency-free inside the guest.
import type { VerbContext } from "../../../../../../../src/index.js";

export const verbs = {
  async probe(ctx: VerbContext, body?: { marker?: string; holdMs?: number }) {
    const outcome = await ctx.dispatch({
      executor: "probe",
      kind: "probe",
      payload: {
        marker: typeof body?.marker === "string" ? body.marker : "m-unnamed",
        holdMs: typeof body?.holdMs === "number" ? body.holdMs : 0,
      },
    });
    return outcome.raw as Record<string, unknown>;
  },
};
