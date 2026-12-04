import type { VerbContext } from "@sageox/attest";

// Type-only framework import: the transpiled module has to load in a session
// where the package is not installed.

export const verbs = {
  async post(
    ctx: VerbContext,
    body?: { channel?: string },
  ): Promise<{ posted: boolean; echoed: string }> {
    const channel = typeof body?.channel === "string" ? body.channel : "general";
    const outcome = await ctx.dispatch({
      executor: "echo",
      kind: "echo",
      payload: { text: `posted:${channel}` },
    });
    const raw = outcome.raw as { echoed: string };
    // Test seam: ATTEST_FIXTURE_FAIL_POST=1 makes the runspec assertion
    // `.data.posted == true` fail, a scenario failure rather than an infra fault.
    const posted = process.env.ATTEST_FIXTURE_FAIL_POST !== "1";
    return { posted, echoed: raw.echoed };
  },
  async check(_ctx: VerbContext): Promise<{ welcomed: boolean }> {
    return { welcomed: true };
  },
};
