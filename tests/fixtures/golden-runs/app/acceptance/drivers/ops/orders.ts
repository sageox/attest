import type { InteractionAction, VerbContext } from "../../../../../../../src/index.js";

// The `fulfilment` executor's `execute` throws, so the dispatch rejects and the
// verb never returns: a machinery fault, not a business verdict.

type FulfilAction = InteractionAction<
  "fulfilment",
  "enqueue",
  { sku: string },
  { enqueued: boolean }
>;

const enqueue = (sku: string): FulfilAction => ({
  executor: "fulfilment",
  kind: "enqueue",
  payload: { sku },
});

export const verbs = {
  async submit(ctx: VerbContext, body?: { sku?: string }): Promise<{ submitted: boolean }> {
    const outcome = await ctx.dispatch(enqueue(typeof body?.sku === "string" ? body.sku : "sku-1"));
    // Unreachable in this fixture: the dispatch above always rejects.
    return { submitted: outcome.raw.enqueued };
  },
};

export const verbsMeta = {
  submit: { title: "Submit the order to fulfilment" },
};
