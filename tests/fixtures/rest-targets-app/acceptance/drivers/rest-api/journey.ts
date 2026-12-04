import type { RestCallAction, RestCallRaw, VerbContext } from "@sageox/attest";

export const verbs = {
  async upload(ctx: VerbContext) {
    // The serializable payloads restApiExecutor.actions.call produces:
    // transported drivers use type-only package imports.
    async function call(
      payload: Partial<RestCallAction["payload"]> & { method: string; path: string },
    ): Promise<RestCallRaw> {
      const action: RestCallAction = {
        executor: "rest-api",
        kind: "call",
        payload: {
          headers: {},
          query: {},
          bodyKind: "none",
          body: null,
          timeoutMs: null,
          followRedirects: false,
          expectRedirects: null,
          ...payload,
        },
      };
      const result = await ctx.dispatch(action);
      if (result.status !== "completed" || result.raw.status !== 200)
        throw new Error("REST proof request failed");
      return result.raw;
    }
    const mail = { Authorization: "Bearer synthetic-mail-proof" };
    const bearer = { Authorization: "Bearer synthetic-app-proof" };
    const receipts: boolean[] = [];
    const first = await call({ target: "mail", method: "GET", path: "/mail", headers: mail });
    receipts.push((first.json as { verified: boolean }).verified);
    const token = await call({
      target: "app",
      method: "GET",
      path: "/api/auth/token",
      headers: { Cookie: "sid=synthetic-session-proof" },
    });
    const initiated = await call({
      target: "app",
      method: "POST",
      path: "/initiate",
      headers: { Authorization: `Bearer ${(token.json as { token: string }).token}` },
      bodyKind: "json",
      body: { contentType: "application/octet-stream" },
    });
    const links = initiated.json as { uploadUrl: string; captionsUrl: string };
    const uploaded = await call({
      target: "app",
      method: "PUT",
      path: links.uploadUrl,
      bodyKind: "file",
      body: "/fixtures/media/input.bin",
      headers: { ...bearer, "content-type": "application/octet-stream" },
    });
    receipts.push((uploaded.json as { verified: boolean }).verified);
    const captions = await call({
      target: "app",
      method: "PUT",
      path: links.captionsUrl,
      bodyKind: "text",
      body: "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n",
      headers: { "content-type": "text/vtt" },
    });
    receipts.push((captions.json as { verified: boolean }).verified);
    const confirmed = await call({
      target: "app",
      method: "POST",
      path: "/confirm",
      headers: bearer,
      bodyKind: "json",
      body: { confirmed: true },
    });
    receipts.push((confirmed.json as { verified: boolean }).verified);
    const last = await call({ target: "mail", method: "GET", path: "/mail", headers: mail });
    receipts.push((last.json as { verified: boolean }).verified);
    const release = await ctx.dispatch({
      executor: "cli",
      kind: "run",
      payload: {
        command: "cat",
        args: ["/etc/attest/base-release"],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "session-provenance",
      },
    });
    return {
      verified: receipts.every(Boolean),
      receipts,
      baseRelease: (release.raw as { stdout: string }).stdout,
    };
  },
};
