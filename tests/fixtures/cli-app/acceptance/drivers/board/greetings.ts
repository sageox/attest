import { existsSync } from "node:fs";
import type { VerbContext } from "@sageox/attest";

// The framework import is type-only: the transpiled driver runs in a session
// with nothing installed beside the bundle, where only node builtins resolve.

/**
 * Test seam: holds the step until the file named by ATTEST_FIXTURE_STEP_GATE
 * exists, so a test can observe a run that would otherwise finish in
 * milliseconds. Inert when the variable is unset.
 */
async function awaitStepGate(): Promise<void> {
  const gate = process.env.ATTEST_FIXTURE_STEP_GATE;
  if (gate === undefined) return;
  // Ceiling so a test that dies before opening the gate fails the run with a
  // message instead of hanging the suite.
  const deadlineMs = Date.now() + 20_000;
  while (!existsSync(gate)) {
    if (Date.now() > deadlineMs) throw new Error(`fixture: step gate ${gate} never opened`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const verbs = {
  async post(
    ctx: VerbContext,
    body?: { channel?: string },
  ): Promise<{ posted: boolean; echoed: string }> {
    await awaitStepGate();
    const channel = typeof body?.channel === "string" ? body.channel : "general";
    // Test seam: the `unreachable` channel throws inside the session, the way a
    // verb against a down system under test does. Driven by the body, not the
    // environment, so every other post is unaffected.
    if (channel === "unreachable") throw new Error("fixture: the board is unreachable");
    const outcome = await ctx.dispatch({
      executor: "echo",
      kind: "echo",
      payload: { text: `posted:${channel}` },
    });
    const raw = outcome.raw as { echoed: string };
    // Test seam: ATTEST_FIXTURE_FAIL_POST=1 fails the runspec assertion
    // `.data.posted == true`, a scenario failure rather than an infra fault.
    const posted = process.env.ATTEST_FIXTURE_FAIL_POST !== "1";
    return { posted, echoed: raw.echoed };
  },
  async check(_ctx: VerbContext): Promise<{ welcomed: boolean }> {
    return { welcomed: true };
  },
};
