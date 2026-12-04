import type { VerbContext, WebClickAction, WebGotoAction, WebInspectAction } from "@sageox/attest";

async function click(ctx: VerbContext, selector: string, label: string) {
  const action: WebClickAction = {
    executor: "web",
    kind: "click",
    payload: { selector, label, timeoutMs: null },
  };
  const result = await ctx.dispatch(action);
  return { clicked: result.status === "completed" && result.raw.clicked };
}

export const verbs = {
  async open(ctx: VerbContext) {
    const url = ctx.session.baseUrl;
    if (!url) throw new Error("Set session.baseUrl to the staged scorekeeper page");
    const action: WebGotoAction = {
      executor: "web",
      kind: "goto",
      payload: { path: url, label: "Open Scorekeeper", timeoutMs: null },
    };
    const result = await ctx.dispatch(action);
    return { opened: result.status === "completed" };
  },

  add(ctx: VerbContext) {
    return click(ctx, "#add", "Add point");
  },

  remove(ctx: VerbContext) {
    return click(ctx, "#remove", "Remove point");
  },

  reset(ctx: VerbContext) {
    return click(ctx, "#reset", "Reset game");
  },

  async readScore(ctx: VerbContext, body: { expected: string }) {
    const action: WebInspectAction = {
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "#score",
        project: "element => ({ text: element.innerText })",
        schema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        highlight: "#score",
        label: "Read displayed score",
        timeoutMs: null,
      },
    };
    const result = await ctx.dispatch(action);
    const displayed = result.raw.data?.text ?? null;
    return {
      displayed,
      expected: body.expected,
      matches: result.status === "completed" && displayed === body.expected,
    };
  },
};
