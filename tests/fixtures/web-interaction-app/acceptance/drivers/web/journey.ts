import type {
  VerbContext,
  WebClickAction,
  WebFillAction,
  WebGotoAction,
  WebWaitForAction,
} from "@sageox/attest";

export const verbs = {
  async prove(ctx: VerbContext) {
    const navigation: WebGotoAction = {
      executor: "web",
      kind: "goto",
      payload: {
        path: ctx.session.baseUrl,
        timeoutMs: null,
        label: "Open synthetic form",
      },
    };
    if ((await ctx.dispatch(navigation)).status !== "completed")
      throw new Error("Navigation failed");
    const click = async (selector: string, label: string) => {
      const action: WebClickAction = {
        executor: "web",
        kind: "click",
        payload: { selector, label, timeoutMs: null },
      };
      const result = await ctx.dispatch(action);
      if (result.status !== "completed" || !result.raw.clicked)
        throw new Error("Click not confirmed");
    };
    await click("#menu", "Open pointerdown menu");
    const consumed: WebFillAction = {
      executor: "web",
      kind: "fill",
      payload: {
        selector: "#consumed",
        value: "1234",
        verifyValue: false,
        timeoutMs: null,
        label: "Enter consumed value",
      },
    };
    const consumedResult = await ctx.dispatch(consumed);
    if (consumedResult.status !== "completed" || !consumedResult.raw.filled)
      throw new Error("Consumed input failed");
    const observed: WebWaitForAction = {
      executor: "web",
      kind: "waitFor",
      payload: {
        selector: "#consumed-result",
        textContains: "1234",
        hydrated: null,
        gone: null,
        timeoutMs: null,
        label: "Application consumed input",
      },
    };
    if ((await ctx.dispatch(observed)).status !== "completed")
      throw new Error("Application did not consume input");
    const fill: WebFillAction = {
      executor: "web",
      kind: "fill",
      payload: {
        selector: "#name",
        value: "  雪 🐈  ",
        timeoutMs: null,
        label: "Enter synthetic name",
      },
    };
    const entered = await ctx.dispatch(fill);
    if (entered.status !== "completed" || !entered.raw.filled)
      throw new Error("Fill not confirmed");
    await click("#submit", "Submit once");
    const acknowledged: WebWaitForAction = {
      executor: "web",
      kind: "waitFor",
      payload: {
        selector: "#ack",
        textContains: null,
        hydrated: null,
        gone: null,
        timeoutMs: null,
        label: "Receiver acknowledged submission",
      },
    };
    if ((await ctx.dispatch(acknowledged)).status !== "completed")
      throw new Error("Receiver did not acknowledge");
    return { verified: true };
  },
};
