import type { VerbContext } from "../../../../../../src/index.js";
import { cliExecutor } from "../../../executors.js";

export const verbs = {
  async build(ctx: VerbContext): Promise<{ built: boolean }> {
    const outcome = await ctx.dispatch(cliExecutor.actions.run("pnpm", ["build"]));
    return { built: outcome.raw.code === 0 };
  },
};
