import type { VerbContext } from "../../../../../../src/index.js";
import { restApiExecutor } from "../../../executors.js";

export const verbs = {
  async ready(ctx: VerbContext): Promise<{ ready: boolean }> {
    const outcome = await ctx.dispatch(restApiExecutor.actions.call("GET", "/ready"));
    return { ready: outcome.raw.status === 200 };
  },
};
