import type { VerbContext } from "../../../../../../src/index.js";
import { restApiExecutor } from "../../../executors.js";

// Excluded by the registration's `exclude: ["api-curl.ts"]`. It exports a real
// verb so that a regressed exclude shows up in the registry.
export const verbs = {
  async curl(ctx: VerbContext): Promise<{ status: number }> {
    const outcome = await ctx.dispatch(restApiExecutor.actions.call("GET", "/"));
    return { status: outcome.raw.status };
  },
};
