import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { diagnosticSchema } from "../../src/contracts/index.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { resolveRestApiConfig, restApiConfigSchema } from "../../src/executors/index.js";
import { type RestCallInput, createRestApiExecutor, restApiExecutor } from "../../src/index.js";

const receiptSchema = z.strictObject({
  cookie: z.boolean(),
  bearer: z.boolean(),
  custom: z.boolean(),
  credentialsAbsent: z.boolean(),
  primaryDefault: z.boolean(),
  appDefault: z.boolean(),
  mailDefault: z.boolean(),
  bodyMatches: z.boolean(),
  signedQueryMatches: z.boolean(),
});
const targetSchema = z.strictObject({ name: z.string(), origin: z.string() });
const entrySchema = z.strictObject({
  method: z.string(),
  url: z.string(),
  status: z.number(),
  statusText: z.string(),
  durationMs: z.number(),
  requestHeaders: z.record(z.string(), z.string()),
  responseHeaders: z.record(z.string(), z.string()),
  body: z.string(),
  truncated: z.boolean(),
  requestFile: z.strictObject({ path: z.string(), sizeBytes: z.number() }).optional(),
});
const ladderSchema = z.strictObject({ entries: z.array(entrySchema) });
const tokens = ["synthetic-mail-secret", "synthetic-app-secret", "synthetic-other-secret"];
const binary = Buffer.from([0, 255, 128, 13, 10]);
const signedPath = "/file?sig=synthetic%2fsignature&name=a%20b~&dup=1&dup=2";

describe("explicit REST credential scopes", () => {
  let servers: Server[];
  let urls: string[];
  let receipts: z.infer<typeof receiptSchema>[];
  let dir: string;
  let expectedBody: Buffer;

  beforeEach(async () => {
    servers = [];
    urls = [];
    receipts = [];
    expectedBody = Buffer.alloc(0);
    dir = await mkdtemp(join(tmpdir(), "attest-rest-targets-"));
    for (let i = 0; i < 3; i++) {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const receipt = {
            cookie: req.headers.cookie === `sid=${tokens[i]}`,
            bearer: req.headers.authorization === `Bearer ${tokens[i]}`,
            custom: req.headers["x-session"] === tokens[i],
            credentialsAbsent: !["cookie", "authorization", "x-session"].some(
              (h) => req.headers[h],
            ),
            primaryDefault: req.headers["x-primary"] === "primary",
            appDefault: req.headers["x-app"] === "app",
            mailDefault: req.headers["x-mail"] === "mail",
            bodyMatches: Buffer.concat(chunks).equals(expectedBody),
            signedQueryMatches: req.url === signedPath,
          };
          receipts.push(receiptSchema.parse(receipt));
          if (req.url === "/same") res.writeHead(302, { location: "/receipt" });
          else if (req.url === "/cross") res.writeHead(302, { location: `${urls[0]}/receipt` });
          else if (req.url === "/roundtrip") res.writeHead(302, { location: `${urls[0]}/back` });
          else if (req.url === "/back") res.writeHead(302, { location: `${urls[1]}/receipt` });
          else res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(receipt));
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    }
  });
  afterEach(async () => {
    await Promise.all(
      servers.map(async (server) => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
    await rm(dir, { recursive: true, force: true });
  });
  async function build() {
    return createRestApiExecutor(
      restApiConfigSchema.parse({
        baseUrl: urls[0],
        defaultHeaders: { Cookie: `sid=${tokens[0]}`, "x-primary": "primary" },
        targets: {
          mail: {
            baseUrl: urls[0],
            defaultHeaders: { Authorization: `Bearer ${tokens[0]}`, "x-mail": "mail" },
          },
          app: {
            baseUrl: urls[1],
            defaultHeaders: { Cookie: `sid=${tokens[1]}`, "x-app": "app" },
          },
          anonymous: { baseUrl: urls[1] },
        },
      }),
      createFixedSessionResources({}, { MAIL_TOKEN: tokens[0] ?? "", APP_TOKEN: tokens[1] ?? "" }),
    );
  }
  async function call(
    input: RestCallInput,
    executor: ReturnType<typeof createRestApiExecutor> = build(),
  ) {
    const instance = await executor;
    const action = restApiExecutor.actions.call(input);
    expect(action.executor).toBe("rest-api");
    expect(instance.id).toBe("rest-api");
    const outcome = await instance.execute(action, { signal: new AbortController().signal });
    const diagnostics = z
      .array(diagnosticSchema)
      .parse(JSON.parse(JSON.stringify(outcome.diagnostics)));
    const target = diagnostics.find((d) => d.code === "attest.rest.target");
    const ladder = diagnostics.find((d) => d.code === "attest.rest.request-ladder");
    return {
      outcome,
      diagnostics,
      target: target ? targetSchema.parse(target.detail) : null,
      entries: ladder ? ladderSchema.parse(ladder.detail).entries : [],
    };
  }

  it("keeps primary and two named defaults independent in the same instance", async () => {
    const executor = build();
    for (const target of [undefined, "mail", "app", "anonymous", "mail"]) {
      const result = await call(
        { method: "GET", path: "/receipt", ...(target ? { target } : {}) },
        executor,
      );
      expect(result.outcome.status).toBe("completed");
      const receipt = receiptSchema.parse(JSON.parse(result.outcome.raw.body));
      expect(receipt.primaryDefault).toBe(target === undefined);
      expect(receipt.mailDefault).toBe(target === "mail");
      expect(receipt.appDefault).toBe(target === "app");
      expect(receipt.cookie).toBe(target === undefined || target === "app");
      expect(receipt.bearer).toBe(target === "mail");
      if (target)
        expect(result.target).toEqual({
          name: target,
          origin: `${urls[target === "mail" ? 0 : 1]}/`,
        });
    }
  });

  it.each(["mail", "app"])(
    "delivers explicit Cookie/Bearer and bound custom headers to %s",
    async (target) => {
      const index = target === "mail" ? 0 : 1;
      const result = await call({
        target,
        method: "GET",
        path: `${urls[index]}/receipt`,
        headers: {
          Cookie: `sid=${tokens[index]}`,
          AUTHORIZATION: `Bearer ${tokens[index]}`,
          "X-Session": tokens[index] ?? "",
        },
      });
      const receipt = receiptSchema.parse(result.outcome.raw.json);
      expect([receipt.cookie, receipt.bearer, receipt.custom]).toEqual([true, true, true]);
      expect(result.entries[0]?.requestHeaders.cookie).toBe("<redacted>");
      expect(result.entries[0]?.requestHeaders.authorization).toBe("<redacted>");
      expect(result.entries[0]?.requestHeaders["x-session"]).toBe("<redacted-secret>");
    },
  );

  it.each([undefined, "mail", "app"])(
    "strips a foreign first hop without implicit target lookup (scope=%s)",
    async (target) => {
      // app is a declared foreign destination for primary/mail; other is undeclared.
      const destination = target === "app" ? 2 : 1;
      const result = await call({
        ...(target ? { target } : {}),
        method: "GET",
        path: `${urls[destination]}/receipt`,
        headers: {
          Cookie: `sid=${tokens[1]}`,
          Authorization: `Bearer ${tokens[1]}`,
          "X-Session": tokens[1] ?? "",
        },
      });
      expect(receiptSchema.parse(result.outcome.raw.json).credentialsAbsent).toBe(true);
      expect(result.entries[0]?.url).toBe(`${urls[destination]}/receipt`);
    },
  );

  it.each(["/same", "/cross", "/roundtrip"])(
    "keeps credential isolation through %s redirects",
    async (path) => {
      const result = await call({
        target: "app",
        method: "GET",
        path,
        headers: { Authorization: `Bearer ${tokens[1]}`, "X-Session": tokens[1] ?? "" },
      });
      expect(receipts[0]?.cookie).toBe(true);
      expect(
        receipts
          .slice(1)
          .every((r) =>
            path === "/same" ? r.cookie && r.bearer && r.custom : r.credentialsAbsent,
          ),
      ).toBe(true);
      expect(result.target).toEqual({ name: "app", origin: `${urls[1]}/` });
      expect(result.entries).toHaveLength(path === "/roundtrip" ? 3 : 2);
      // Even a redirect back to the selected origin cannot restore stripped headers.
      expect(result.entries.at(-1)?.requestHeaders.authorization).toBe(
        path === "/same" ? "<redacted>" : undefined,
      );
    },
  );

  it.each(["json", "text", "file"])(
    "reuses %s transport and signed query fidelity",
    async (kind) => {
      expectedBody =
        kind === "file"
          ? binary
          : Buffer.from(kind === "json" ? '{"hello":"world"}' : "WEBVTT\nhello\n");
      const file = join(dir, "input.bin");
      await writeFile(file, binary);
      const result = await call({
        target: "app",
        method: "PUT",
        path: signedPath,
        headers: {
          "content-type":
            kind === "file"
              ? "application/octet-stream"
              : kind === "json"
                ? "application/json"
                : "text/vtt",
        },
        ...(kind === "file"
          ? { file }
          : { body: kind === "json" ? { hello: "world" } : expectedBody.toString() }),
      });
      const receipt = receiptSchema.parse(result.outcome.raw.json);
      expect(receipt.cookie && receipt.bodyMatches && receipt.signedQueryMatches).toBe(true);
      expect(result.entries[0]?.url).toBe(`${urls[1]}/file`);
    },
  );

  it("fails unknown targets before file/network access and never falls back", async () => {
    const result = await call({
      target: "missing",
      method: "PUT",
      path: "/receipt",
      file: "/missing/file",
    });
    expect(result.outcome.status).toBe("failed");
    expect(result.diagnostics.map((d) => d.code)).toEqual(["attest.rest.invalid-call"]);
    expect(receipts).toHaveLength(0);
    expect(result.target).toBeNull();
  });

  it("resolves a named base only from approved bindings and redacts that bound value", async () => {
    const executor = createRestApiExecutor(
      restApiConfigSchema.parse({
        baseUrl: urls[0],
        targets: { app: { baseUrl: { fromEnv: "APP_URL" } } },
      }),
      createFixedSessionResources({}, { APP_URL: urls[1] ?? "" }),
    );
    const result = await call({ target: "app", method: "GET", path: "/receipt" }, executor);
    expect(result.outcome.status).toBe("completed");
    expect(receipts).toHaveLength(1);
    expect(result.target).toEqual({ name: "app", origin: "<redacted-secret>" });
    expect(result.entries[0]?.url).toBe("<redacted-secret>/receipt");
  });

  it("keeps selected scope evidence when cancellation prevents transmission", async () => {
    const instance = await build();
    const controller = new AbortController();
    controller.abort();
    const outcome = await instance.execute(
      restApiExecutor.actions.call({
        target: "app",
        method: "PUT",
        path: "/receipt",
        file: "/missing/file",
      }),
      { signal: controller.signal },
    );
    expect(outcome.status).toBe("timeout");
    expect(receipts).toHaveLength(0);
    const diagnostics = z
      .array(diagnosticSchema)
      .parse(JSON.parse(JSON.stringify(outcome.diagnostics)));
    expect(
      targetSchema.parse(diagnostics.find((d) => d.code === "attest.rest.target")?.detail),
    ).toEqual({ name: "app", origin: `${urls[1]}/` });
    expect(diagnostics.some((d) => d.code === "attest.rest.request-ladder")).toBe(false);
  });

  it.each<unknown>([
    { "": { baseUrl: "https://example.com" } },
    { constructor: { baseUrl: "https://example.com" } },
    { app: { baseUrl: "/relative" } },
    { app: { baseUrl: "ftp://example.com" } },
    { app: { baseUrl: "https://user:password@example.com" } },
    { app: { baseUrl: "https://example.com?token=secret" } },
    { app: { baseUrl: "https://example.com#fragment" } },
    { app: { baseUrl: "https://example.com", timeoutMs: 20 } },
  ])("rejects invalid target declarations: %j", (targets) => {
    expect(restApiConfigSchema.safeParse({ baseUrl: urls[0], targets }).success).toBe(false);
    expect(() => resolveRestApiConfig({ baseUrl: urls[0], targets }, {})).toThrow();
  });
  it.each([undefined, "", "/relative", "https://user:secret@example.com"])(
    "rejects unresolved/invalid target binding %s",
    (value) => {
      expect(() =>
        resolveRestApiConfig(
          { baseUrl: urls[0], targets: { app: { baseUrl: { fromEnv: "APP_URL" } } } },
          { APP_URL: value },
        ),
      ).toThrow();
    },
  );
});
