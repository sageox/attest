// The framework import is type-only, so the transpiled bundle module loads on
// stock Node inside the session.
import type { VerbContext } from "../../../../../../../src/index.js";

interface FetchResult {
  reached: boolean;
  status: number | null;
  error: string | null;
  body: string | null;
  echoedHeaderSha256: string | null;
}

export const verbs = {
  async fetchUrl(
    ctx: VerbContext,
    body?: { url?: string; headerName?: string; headerFromEnv?: string },
  ): Promise<FetchResult> {
    const header =
      typeof body?.headerName === "string" && typeof body?.headerFromEnv === "string"
        ? { name: body.headerName, fromEnv: body.headerFromEnv }
        : null;
    const outcome = await ctx.dispatch({
      executor: "net",
      kind: "fetch",
      payload: { url: typeof body?.url === "string" ? body.url : "", header },
    });
    return outcome.raw as FetchResult;
  },
};
