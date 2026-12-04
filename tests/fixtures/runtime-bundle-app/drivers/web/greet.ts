// The only framework import is type-only, so the transpiled module has zero
// imports and loads on stock Node.
import type { VerbContext } from "../../../../../src/index.js";

export const verbs = {
  async greet(ctx: VerbContext, body?: { name?: string }): Promise<{ greeting: string }> {
    const name = typeof body?.name === "string" ? body.name : "world";
    // A plain JSON literal: a value import of the executor would break that.
    const outcome = await ctx.dispatch({
      executor: "fake",
      kind: "echo",
      payload: { text: `hello ${name}` },
    });
    const raw = outcome.raw as { echoed: string };
    return { greeting: raw.echoed };
  },

  // `echoed` is the value the child process saw, which shows the approved env
  // binding reached subprocess children.
  async envProbe(ctx: VerbContext, body?: { name?: string }): Promise<{ echoed: string }> {
    const name = typeof body?.name === "string" ? body.name : "FIXTURE_API_KEY";
    const outcome = await ctx.dispatch({
      executor: "fake",
      kind: "env-probe",
      payload: { name },
    });
    return outcome.raw as { echoed: string };
  },

  // Hands `value` over as a private export (key `handed`) and also returns a
  // copy: the copy proves the session masks a value it handed over privately.
  async handOver(ctx: VerbContext, body?: { value?: string }): Promise<{ copy: string }> {
    const value = typeof body?.value === "string" ? body.value : "";
    ctx.exportPrivate("handed", value);
    return { copy: value };
  },
};
