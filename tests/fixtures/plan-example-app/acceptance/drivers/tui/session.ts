import type { VerbContext } from "../../../../../../src/index.js";
import { claudeCodeTuiExecutor } from "../../../executors.js";

export const verbs = {
  async runPrompt(ctx: VerbContext, body: { prompt: string }): Promise<{ matched: boolean }> {
    await ctx.dispatch(claudeCodeTuiExecutor.actions.type(body.prompt));
    await ctx.dispatch(claudeCodeTuiExecutor.actions.press("Enter"));
    const outcome = await ctx.dispatch(claudeCodeTuiExecutor.actions.waitForText("done"));
    return { matched: outcome.raw.matched };
  },
};
