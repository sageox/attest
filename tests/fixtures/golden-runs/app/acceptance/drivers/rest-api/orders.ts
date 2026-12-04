import type {
  InteractionAction,
  JsonValue,
  RestCallRaw,
  VerbContext,
} from "../../../../../../../src/index.js";

// The payload is the normalized `RestCallPayload` shape, because a bundled
// driver cannot import the action constructor. `expectRedirects: 1` matches the
// stub's round trip, so a stub that stops redirecting leaves a
// redirect-count-mismatch warning in the evidence.

type RestCallAction = InteractionAction<
  "rest-api",
  "call",
  {
    method: string;
    path: string;
    headers: Record<string, string>;
    query: Record<string, string>;
    bodyKind: "none";
    body: null;
    timeoutMs: null;
    followRedirects: true;
    expectRedirects: number;
  },
  RestCallRaw
>;

const listCall = (): RestCallAction => ({
  executor: "rest-api",
  kind: "call",
  payload: {
    method: "GET",
    path: "/orders",
    headers: {},
    query: {},
    bodyKind: "none",
    body: null,
    timeoutMs: null,
    followRedirects: true,
    expectRedirects: 1,
  },
});

export const verbs = {
  async list(
    ctx: VerbContext,
  ): Promise<{ status: number; redirects: number; url: string; orders: JsonValue }> {
    const outcome = await ctx.dispatch(listCall());
    const raw = outcome.raw;
    return {
      status: raw.status,
      redirects: raw.redirects,
      url: raw.url,
      orders: raw.json,
    };
  },
};

export const verbsMeta = {
  list: { title: "List orders (GET /orders)" },
};
