import { execFile } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ATTEST_BASE_REVISION, parseBaseRelease } from "../../../src/backends/shuru/base-image.js";
import { flattenScenarioOperations } from "../../../src/contracts/index.js";
import { parseRunReport } from "../../../src/index.js";
import { repoRoot, useTier1Substrate } from "./tier1.js";

const substrate = useTier1Substrate("rest-targets.tier1", { dist: true });
const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
const reason =
  substrate.staticReason ?? (lanIp ? null : "no non-loopback IPv4 for the local receivers");
const receiptSchema = z.strictObject({
  receiver: z.enum(["mail", "app"]),
  path: z.string(),
  authenticationVerified: z.boolean(),
  defaultsIsolated: z.boolean(),
  bodyVerified: z.boolean(),
  signatureVerified: z.boolean(),
});
const targetSchema = z.strictObject({ name: z.string(), origin: z.string() });
const ladderSchema = z.strictObject({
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
      requestFile: z.strictObject({ path: z.string(), sizeBytes: z.number() }).optional(),
    }),
  ),
});
const receiptResponseSchema = z.strictObject({ verified: z.boolean() });
const tokenResponseSchema = z.strictObject({ token: z.string() });
const initiationResponseSchema = z.strictObject({ uploadUrl: z.string(), captionsUrl: z.string() });

// The CLI must stay asynchronous so real receivers can answer while the VM runs.
const run = promisify(execFile);

describe.skipIf(reason !== null)("named REST targets through public compile and Shuru CLI", () => {
  it("authenticates two origins in one session and finalizes truthful, redacted evidence", async () => {
    const root = mkdtempSync(join(tmpdir(), "attest-rest-targets-cli-"));
    const servers: Server[] = [];
    const receipts: z.infer<typeof receiptSchema>[] = [];
    const urls: string[] = [];
    const project = join(root, "project");
    const keep = process.env.ATTEST_REST_TARGETS_KEEP_RUN;
    try {
      cpSync(join(repoRoot, "tests/fixtures/rest-targets-app"), project, { recursive: true });
      // Generate the non-UTF-8 input locally so the source fixture stays text-only.
      mkdirSync(join(project, "data"), { recursive: true });
      writeFileSync(join(project, "data/input.bin"), Buffer.from([0, 255, 128, 13, 10]));
      mkdirSync(join(project, "node_modules/@sageox"), { recursive: true });
      symlinkSync(repoRoot, join(project, "node_modules/@sageox/attest"), "dir");
      for (const receiver of ["mail", "app"] as const) {
        const server = createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const bytes = Buffer.concat(chunks);
            const path = (req.url ?? "").split("?")[0] ?? "";
            const signed = path === "/upload" || path === "/captions";
            const cookie = path === "/api/auth/token";
            const authenticationVerified = signed
              ? !req.headers.cookie && !req.headers.authorization
              : cookie
                ? req.headers.cookie === "sid=synthetic-session-proof" && !req.headers.authorization
                : req.headers.authorization === `Bearer synthetic-${receiver}-proof` &&
                  !req.headers.cookie;
            const expectedBody =
              path === "/upload"
                ? Buffer.from([0, 255, 128, 13, 10])
                : path === "/captions"
                  ? Buffer.from("WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n")
                  : path === "/initiate"
                    ? Buffer.from('{"contentType":"application/octet-stream"}')
                    : path === "/confirm"
                      ? Buffer.from('{"confirmed":true}')
                      : Buffer.alloc(0);
            // A foreign signed upload keeps harmless app headers but cannot load
            // the mail profile merely because its destination is a known target.
            const appProfile = receiver === "app" || path === "/upload";
            const receipt = receiptSchema.parse({
              receiver,
              path,
              authenticationVerified,
              defaultsIsolated:
                !req.headers["x-primary"] &&
                (appProfile
                  ? req.headers["x-app"] === "app" && !req.headers["x-mail"]
                  : req.headers["x-mail"] === "mail" && !req.headers["x-app"]),
              bodyVerified: bytes.equals(expectedBody),
              signatureVerified:
                !signed || req.url === `${path}?sig=synthetic%2fproof&name=a%20b~&dup=1&dup=2`,
            });
            receipts.push(receipt);
            const verified =
              receipt.authenticationVerified &&
              receipt.defaultsIsolated &&
              receipt.bodyVerified &&
              receipt.signatureVerified;
            res.writeHead(verified ? 200 : 403, { "content-type": "application/json" });
            // Only the token endpoint ISSUES a credential; receipts never echo one.
            res.end(
              JSON.stringify(
                cookie
                  ? { token: "synthetic-app-proof" }
                  : path === "/initiate"
                    ? {
                        uploadUrl: `${urls[0]}/upload?sig=synthetic%2fproof&name=a%20b~&dup=1&dup=2`,
                        captionsUrl: `${urls[1]}/captions?sig=synthetic%2fproof&name=a%20b~&dup=1&dup=2`,
                      }
                    : { verified },
              ),
            );
          });
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
        urls.push(`http://${lanIp}:${(server.address() as AddressInfo).port}`);
      }
      const env = { ...process.env, REST_PROOF_MAIL_URL: urls[0], REST_PROOF_APP_URL: urls[1] };
      const cli = async (args: string[]) =>
        run("node", [join(repoRoot, "dist/cli.js"), ...args], {
          cwd: project,
          env,
          // Covers compilation, VM boot, file staging, dispatch, collection and teardown.
          timeout: 240_000,
          // Enough for failure diagnostics while bounding a runaway CLI transcript.
          maxBuffer: 4 * 1024 * 1024,
        });
      const compiled = await cli(["compile"]);
      const executed = await cli(["exec", "--no-serve", "--report"]);
      const reportPath = /^report (.+)$/m.exec(executed.stdout)?.[1];
      if (!reportPath) throw new Error(`missing report: ${executed.stdout}\n${executed.stderr}`);
      const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
      if (keep) {
        mkdirSync(keep, { recursive: true });
        cpSync(dirname(reportPath), join(keep, "run"), { recursive: true });
        cpSync(project, join(keep, "project"), {
          recursive: true,
          filter: (path) =>
            !path.split("/").includes("node_modules") && !path.split("/").includes(".attest"),
        });
        writeFileSync(
          join(keep, "commands.log"),
          `attest compile\n${compiled.stdout}${compiled.stderr}\nattest exec --no-serve --report\n${executed.stdout}${executed.stderr}`,
        );
        writeFileSync(
          join(keep, "receivers.json"),
          JSON.stringify({ origins: urls, receipts }, null, 2),
        );
      }
      expect(report.finalizeStatus).toBe("passed");
      expect(report.network).toEqual({ allowHosts: [], enforced: true, unrestricted: true });
      expect(report.scenarios).toHaveLength(1);
      const scenario = report.scenarios[0];
      if (!scenario) throw new Error("missing scenario");
      const operations = flattenScenarioOperations(scenario.report);
      expect(operations).toHaveLength(1);
      const envelope = operations[0]?.envelope;
      const data = z
        .strictObject({
          verified: z.literal(true),
          receipts: z.array(z.literal(true)).length(5),
          baseRelease: z.string(),
        })
        .parse(envelope?.data);
      expect(parseBaseRelease(data.baseRelease)?.ATTEST_BASE_REVISION).toBe(ATTEST_BASE_REVISION);
      const actualReceipts = z.array(receiptSchema).parse(JSON.parse(JSON.stringify(receipts)));
      expect(actualReceipts.map((r) => r.path)).toEqual([
        "/mail",
        "/api/auth/token",
        "/initiate",
        "/upload",
        "/captions",
        "/confirm",
        "/mail",
      ]);
      for (const r of actualReceipts)
        expect([
          r.authenticationVerified,
          r.defaultsIsolated,
          r.bodyVerified,
          r.signatureVerified,
        ]).toEqual([true, true, true, true]);
      const targets = envelope?.diagnostics
        .filter((d) => d.code === "attest.rest.target")
        .map((d) => targetSchema.parse(d.detail));
      expect(targets?.map((t) => t.name)).toEqual([
        "mail",
        "app",
        "app",
        "app",
        "app",
        "app",
        "mail",
      ]);
      expect(targets?.map((t) => t.origin)).toEqual(
        [0, 1, 1, 1, 1, 1, 0].map((i) => `${urls[i]}/`),
      );
      const entries = envelope?.diagnostics
        .filter((d) => d.code === "attest.rest.request-ladder")
        .flatMap((d) => ladderSchema.parse(d.detail).entries);
      expect(entries?.map((e) => e.url)).toEqual([
        `${urls[0]}/mail`,
        `${urls[1]}/api/auth/token`,
        `${urls[1]}/initiate`,
        `${urls[0]}/upload`,
        `${urls[1]}/captions`,
        `${urls[1]}/confirm`,
        `${urls[0]}/mail`,
      ]);
      expect(entries?.map((e) => e.requestHeaders.authorization)).toEqual([
        "<redacted>",
        undefined,
        "<redacted>",
        undefined,
        undefined,
        "<redacted>",
        "<redacted>",
      ]);
      expect(entries?.[1]?.requestHeaders.cookie).toBe("<redacted>");
      expect(tokenResponseSchema.parse(JSON.parse(entries?.[1]?.body ?? "")).token).toMatch(
        /^<redacted(?:-secret)?>$/,
      );
      const initiation = initiationResponseSchema.parse(JSON.parse(entries?.[2]?.body ?? ""));
      expect(initiation.uploadUrl).toBe(`${urls[0]}/upload?<redacted>`);
      expect(initiation.captionsUrl).toBe(`${urls[1]}/captions?<redacted>`);
      for (const index of [0, 3, 4, 5, 6])
        expect(receiptResponseSchema.parse(JSON.parse(entries?.[index]?.body ?? "")).verified).toBe(
          true,
        );
      expect(entries?.[3]?.requestFile).toEqual({
        path: "/fixtures/media/input.bin",
        sizeBytes: 5,
      });
      expect(envelope?.subActions?.map((a) => a.executor)).toEqual([
        "rest-api",
        "rest-api",
        "rest-api",
        "rest-api",
        "rest-api",
        "rest-api",
        "rest-api",
        "cli",
      ]);
    } finally {
      if (keep) {
        mkdirSync(keep, { recursive: true });
        writeFileSync(
          join(keep, "receivers.json"),
          JSON.stringify({ origins: urls, receipts }, null, 2),
        );
      }
      await Promise.all(
        servers.map(async (server) => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000); // The outer cap also covers receiver startup and cleanup.
});
