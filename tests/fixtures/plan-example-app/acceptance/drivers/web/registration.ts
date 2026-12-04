import type { VerbContext } from "../../../../../../src/index.js";
import { webExecutor } from "../../../executors.js";

interface SubmitInput {
  name: string;
  email: string;
  password: string;
}

export const verbs = {
  async submit(ctx: VerbContext, body: SubmitInput): Promise<{ submitted: boolean }> {
    await ctx.dispatch(webExecutor.actions.goto("/register"));
    await ctx.dispatch(webExecutor.actions.act("fill", { label: "Name", value: body.name }));
    await ctx.dispatch(webExecutor.actions.act("fill", { label: "Email", value: body.email }));
    await ctx.dispatch(
      webExecutor.actions.act("fill", { label: "Password", value: body.password }),
    );
    await ctx.dispatch(webExecutor.actions.act("click", { role: "button", name: "Create" }));
    const outcome = await ctx.dispatch(
      webExecutor.actions.extract({ role: "heading", name: "Welcome" }),
    );
    return { submitted: outcome.raw.visible };
  },
};

export const verbsMeta = {
  submit: { title: "Submit account registration" },
};
