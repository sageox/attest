import type { VerbContext } from "@sageox/attest";

// Type-only framework import: the transpiled module has to load in a session
// where the package is not installed.

export const verbs = {
  async post(
    ctx: VerbContext,
    body?: { channel?: string },
  ): Promise<{ posted: boolean; echoed: string; baseRelease: string | null }> {
    const channel = typeof body?.channel === "string" ? body.channel : "general";
    const outcome = await ctx.dispatch({
      executor: "echo",
      kind: "echo",
      payload: { text: `posted:${channel}` },
    });
    const raw = outcome.raw as { echoed: string; baseRelease: string | null };
    // A non-null value shows the verb ran inside the microVM.
    return { posted: true, echoed: raw.echoed, baseRelease: raw.baseRelease };
  },
  async check(ctx: VerbContext): Promise<{ welcomed: boolean; kernel: string }> {
    // The built-in `cli` executor's factory comes from the session runtime, not
    // the bundle (ADR-004 D10). A kernel name in the report shows that binding
    // works, not where it ran: a Linux CI host also answers "Linux". The
    // location proof is `baseRelease` on `post` above.
    const outcome = await ctx.dispatch({
      executor: "cli",
      kind: "run",
      payload: {
        command: "uname",
        args: ["-s"],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "kernel-probe",
      },
    });
    const raw = outcome.raw as { stdout: string };
    return { welcomed: true, kernel: raw.stdout.trim() };
  },
};
