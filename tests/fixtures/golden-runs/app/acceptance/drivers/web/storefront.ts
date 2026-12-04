import type {
  InteractionAction,
  VerbContext,
  WebActRaw,
  WebExtractRaw,
  WebGotoRaw,
} from "../../../../../../../src/index.js";

// Type-only framework imports: `@sageox/attest` does not resolve in the
// session, so the actions below are plain JSON literals.

type GotoAction = InteractionAction<"web", "goto", { path: string; timeoutMs: null }, WebGotoRaw>;
type ExtractAction = InteractionAction<
  "web",
  "extract",
  { query: string; timeoutMs: null },
  WebExtractRaw
>;
type ActAction = InteractionAction<
  "web",
  "act",
  { instruction: string; variables: null; timeoutMs: null },
  WebActRaw
>;

const goto = (path: string): GotoAction => ({
  executor: "web",
  kind: "goto",
  payload: { path, timeoutMs: null },
});

const extract = (query: string): ExtractAction => ({
  executor: "web",
  kind: "extract",
  payload: { query, timeoutMs: null },
});

const act = (instruction: string): ActAction => ({
  executor: "web",
  kind: "act",
  payload: { instruction, variables: null, timeoutMs: null },
});

// The web executor's reserved dry-run failure instruction (`WEB_DRYRUN_FAIL`,
// src/executors/web.ts). A literal, because the bundle generator refuses a
// runtime framework import.
const DRY_RUN_FAIL = "web:fail";

export const verbs = {
  async open(ctx: VerbContext, body?: { path?: string }): Promise<{ settled: boolean }> {
    const path = typeof body?.path === "string" ? body.path : "/";
    const outcome = await ctx.dispatch(goto(path));
    return { settled: outcome.raw.settled };
  },

  async readCatalogue(ctx: VerbContext): Promise<{ catalogueVisible: boolean }> {
    const outcome = await ctx.dispatch(extract("the catalogue headings"));
    return { catalogueVisible: outcome.status === "completed" };
  },

  async readCart(ctx: VerbContext): Promise<{ itemCount: number }> {
    await ctx.dispatch(extract("the cart badge count"));
    // The cart-count verification asserts two; this mismatch is the
    // assertion-failure class's mechanism.
    return { itemCount: 1 };
  },

  async clickCheckout(ctx: VerbContext): Promise<{ acted: boolean; message: string }> {
    const outcome = await ctx.dispatch(act(DRY_RUN_FAIL));
    return { acted: outcome.raw.success, message: outcome.raw.message };
  },
};

export const verbsMeta = {
  open: { title: "Open the storefront" },
  readCatalogue: { title: "Read the catalogue" },
  readCart: { title: "Read the cart badge" },
  clickCheckout: { title: "Click through to checkout" },
};
