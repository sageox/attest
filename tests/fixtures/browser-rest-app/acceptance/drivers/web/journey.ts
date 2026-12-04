import type { RestCallAction, RestCallRaw, VerbContext, WebGotoAction } from "@sageox/attest";

export const verbs = {
  async prove(ctx: VerbContext) {
    // Drivers travel as stock ESM with no runtime imports of the host SDK or Zod,
    // so the action payloads are written out in wire form.
    async function call(
      path: string,
      extra: Partial<RestCallAction["payload"]> = {},
      status = 200,
    ): Promise<RestCallRaw> {
      const action: RestCallAction = {
        executor: "rest-api",
        kind: "call",
        payload: {
          target: "app",
          method: "GET",
          path,
          headers: {},
          query: {},
          bodyKind: "none",
          body: null,
          timeoutMs: null,
          followRedirects: true,
          expectRedirects: null,
          ...extra,
        },
      };
      const result = await ctx.dispatch(action);
      if (result.status !== "completed" || result.raw.status !== status)
        throw new Error("Native REST proof request failed");
      return result.raw;
    }
    async function navigate(path: string) {
      const action: WebGotoAction = {
        executor: "web",
        kind: "goto",
        payload: {
          path: `${ctx.session.baseUrl}${path}`,
          timeoutMs: null,
          label: "Controlled login",
        },
      };
      if ((await ctx.dispatch(action)).status !== "completed")
        throw new Error("Browser navigation failed");
    }
    function verified(raw: RestCallRaw): boolean {
      const data = raw.json;
      if (
        !data ||
        Array.isArray(data) ||
        typeof data !== "object" ||
        Object.keys(data).length !== 1 ||
        typeof data.verified !== "boolean"
      )
        throw new Error("Receiver response schema mismatch");
      return data.verified;
    }
    const browser = { credentials: "browser" as const };
    await navigate("/public");
    const unauthenticated = !verified(await call("/protected", browser, 401));
    await navigate("/login");
    const protectedRead = verified(await call("/protected", browser));
    // The engine does not know this endpoint issues a token; the driver has to
    // mark the response sensitive itself.
    const raw = await call("/token", { ...browser, sensitiveResponse: true });
    const body = raw.json;
    if (
      !body ||
      Array.isArray(body) ||
      typeof body !== "object" ||
      Object.keys(body).length !== 1 ||
      typeof body.issued !== "string" ||
      !body.issued
    )
      throw new Error("Token response schema mismatch");
    const token = body.issued;
    const bearerRead = verified(
      await call("/bearer", { headers: { Authorization: `Bearer ${token}` } }),
    );
    const mailRead = verified(await call("/mail", { target: "mail" }));
    const rotated = verified(await call("/rotate", browser));
    await call("/delete", browser);
    const deleted = !verified(await call("/protected", browser, 401));
    return {
      verified: unauthenticated && protectedRead && bearerRead && mailRead && rotated && deleted,
      unauthenticated,
      protectedRead,
      bearerRead,
      mailRead,
      rotated,
      deleted,
      // Deliberate negative proof: a private response value returned under an
      // unknown key must not leak into finalized data.
      accidentalReturn: token,
    };
  },
};
