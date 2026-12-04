import { randomUUID } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

export const browserRestReceiptSchema = z.strictObject({
  receiver: z.enum(["app", "mail"]),
  path: z.string(),
  method: z.string(),
  cookieVerified: z.boolean(),
  bearerVerified: z.boolean(),
  independent: z.boolean(),
});
export const browserRestLadderSchema = z.strictObject({
  entries: z.array(
    z.strictObject({
      method: z.string(),
      url: z.string(),
      status: z.number(),
      statusText: z.string(),
      durationMs: z.number(),
      requestHeaders: z.record(z.string(), z.string()),
      responseHeaders: z.record(z.string(), z.string()),
      body: z.string(),
      truncated: z.boolean(),
      credentialScope: z
        .strictObject({
          source: z.literal("browser"),
          origin: z.string(),
          cookieAttached: z.boolean(),
        })
        .optional(),
      failure: z.enum(["refused", "transport"]).optional(),
    }),
  ),
});

/** Real receivers retain verification facts, never request credentials. */
export async function browserRestReceivers(host: string, listenHost = "0.0.0.0") {
  const receipts: z.infer<typeof browserRestReceiptSchema>[] = [];
  const secrets = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [initial, rotated, token, mail] = secrets;
  const teamId = "team_fixture_business_id";
  const urls: string[] = [];
  const servers: Server[] = [];
  let slowStarted!: () => void;
  const slow = new Promise<void>((resolve) => {
    slowStarted = resolve;
  });
  let slowClosed!: () => void;
  const disconnected = new Promise<void>((resolve) => {
    slowClosed = resolve;
  });
  for (const receiver of ["app", "mail"] as const) {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://receiver").pathname;
      const cookie = req.headers.cookie ?? "";
      const cookieVerified = cookie
        .split("; ")
        .includes(`sid=${path === "/rotated" || path === "/delete" ? rotated : initial}`);
      const bearerVerified =
        req.headers.authorization === `Bearer ${receiver === "app" ? token : mail}`;
      const independent = receiver === "mail" ? !cookie : req.headers["x-mail"] === undefined;
      receipts.push({
        receiver,
        path,
        method: req.method ?? "",
        cookieVerified,
        bearerVerified,
        independent,
      });
      if (path === "/slow") {
        slowStarted();
        res.on("close", slowClosed);
        return;
      }
      if (path === `/invite/${teamId}`) {
        res.setHeader("content-type", "text/html");
        res.end("<html><body>Joined team</body></html>");
        return;
      }
      if (path === "/team-cookie") {
        res.setHeader("set-cookie", `last_workspace=${teamId}; Path=/; SameSite=Lax`);
      }
      if (path === "/public" || path === "/login") {
        if (path === "/login")
          res.setHeader("set-cookie", `sid=${initial}; Path=/; HttpOnly; SameSite=Strict`);
        res.setHeader("content-type", "text/html");
        res.end(
          `<html><body><h1>${path === "/login" ? "Signed in" : "Welcome"}</h1></body></html>`,
        );
        return;
      }
      if (path === "/rotate") {
        res.setHeader("set-cookie", `sid=${rotated}; Path=/; HttpOnly; SameSite=Lax`);
        res.writeHead(302, { location: "/rotated" });
        res.end();
        return;
      }
      if (path === "/delete") res.setHeader("set-cookie", "sid=; Path=/; Max-Age=0; HttpOnly");
      if (path === "/cross") {
        res.writeHead(307, { location: `${urls[1]}/foreign` });
        res.end();
        return;
      }
      const verified =
        path === "/bearer" || receiver === "mail" ? bearerVerified && independent : cookieVerified;
      res.writeHead(verified ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(path === "/token" && verified ? { issued: token } : { verified }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, listenHost, resolve));
    urls.push(`http://${host}:${(server.address() as AddressInfo).port}`);
  }
  return {
    urls,
    receipts,
    secrets,
    teamId,
    mail,
    slow,
    disconnected,
    async close() {
      await Promise.all(
        servers.map(async (server) => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }),
      );
    },
  };
}
