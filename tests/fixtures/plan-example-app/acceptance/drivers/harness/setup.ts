import type { VerbContext } from "../../../../../../src/index.js";
import { cliExecutor } from "../../../executors.js";

// Internal-visibility surface: visibility lives on the surface registration,
// not the verb body.
export const verbs = {
  async seedDatabase(ctx: VerbContext): Promise<{ seeded: boolean }> {
    const outcome = await ctx.dispatch(cliExecutor.actions.run("pnpm", ["db:seed"]));
    return { seeded: outcome.raw.code === 0 };
  },
};
