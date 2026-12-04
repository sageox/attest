import type { JudgeAction, JudgeInput, VerbContext } from "@sageox/attest";

export const verbs = {
  async compare(ctx: VerbContext, input: JudgeInput) {
    // The wire form of judgeExecutor.actions.compare(input): bundled drivers
    // use type-only imports.
    const action: JudgeAction = {
      executor: "judge",
      kind: "compare",
      payload: {
        actual: input.actual,
        canonical: input.canonical,
        criterion: input.criterion,
        threshold: input.threshold,
        model: input.model ?? null,
        rubric: input.rubric ?? null,
        prompt: input.prompt ?? null,
        timeoutMs: input.timeoutMs ?? null,
      },
    };
    const outcome = await ctx.dispatch(action);
    // Provider failures must remain infrastructure failures even if the author
    // writes an assertion expecting passed=false. A valid low score returns data.
    if (outcome.status !== "completed")
      throw new Error("Semantic judgment did not complete; see judge diagnostics");
    return outcome.raw;
  },
};
