import type { VerbContext } from "@sageox/attest";

// Type-only framework import: the transpiled module has to load in a session
// where the package is not installed.

export const verbs = {
  async post(
    ctx: VerbContext,
    body?: { channel?: string },
  ): Promise<{ posted: boolean; echoed: string; apiKey: string }> {
    const channel = typeof body?.channel === "string" ? body.channel : "general";
    const outcome = await ctx.dispatch({
      executor: "echo",
      kind: "echo",
      payload: { text: `posted:${channel}` },
    });
    const raw = outcome.raw as { echoed: string };
    return {
      posted: true,
      echoed: raw.echoed,
      // Returns the approved secret as business data so tests can check the
      // daemon masks it in the envelope.
      apiKey: process.env.FIXTURE_API_KEY ?? "",
    };
  },
  async check(_ctx: VerbContext): Promise<{ welcomed: boolean }> {
    return { welcomed: true };
  },
};
