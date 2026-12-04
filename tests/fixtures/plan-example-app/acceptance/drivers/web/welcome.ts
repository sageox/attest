import type { VerbContext } from "../../../../../../src/index.js";
import { webExecutor } from "../../../executors.js";

export const verbs = {
  async getSignedInState(ctx: VerbContext): Promise<{ signedIn: boolean }> {
    const outcome = await ctx.dispatch(
      webExecutor.actions.extract({ role: "heading", name: "Welcome" }),
    );
    return { signedIn: outcome.raw.visible };
  },
};

export const verbsMeta = {
  getSignedInState: { title: "Read signed-in state" },
};
