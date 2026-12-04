import { execFile } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { flattenScenarioOperations } from "../../../src/contracts/index.js";
import { parseRunReport } from "../../../src/index.js";
import {
  browserRestLadderSchema,
  browserRestReceiptSchema,
  browserRestReceivers,
} from "../../helpers/browser-rest-receivers.js";
import { repoRoot, useTier1Substrate } from "./tier1.js";

const substrate = useTier1Substrate("browser-rest.tier1", { dist: true });
const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((e) => e?.family === "IPv4" && !e.internal)?.address;
const reason = substrate.staticReason ?? (lanIp ? null : "no LAN IPv4 for controlled receivers");
const run = promisify(execFile);
const resultSchema = z.strictObject({
  verified: z.literal(true),
  unauthenticated: z.literal(true),
  protectedRead: z.literal(true),
  bearerRead: z.literal(true),
  mailRead: z.literal(true),
  rotated: z.literal(true),
  deleted: z.literal(true),
  accidentalReturn: z.literal("<redacted-secret>"),
});

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
  return [];
}
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe.skipIf(reason !== null)(
  "browser-authenticated REST through public compile and real CLI",
  () => {
    it("shares a real login, consumes private tokens in the driver and finalizes isolated redacted evidence", async () => {
      const root = mkdtempSync(join(tmpdir(), "attest-browser-rest-"));
      const project = join(root, "project");
      const receivers = await browserRestReceivers(lanIp as string);
      const keep = process.env.ATTEST_BROWSER_REST_KEEP_RUN;
      const logs: string[] = [];
      let reportPath: string | undefined;
      try {
        cpSync(join(repoRoot, "tests/fixtures/browser-rest-app"), project, { recursive: true });
        mkdirSync(join(project, "node_modules/@sageox"), { recursive: true });
        symlinkSync(repoRoot, join(project, "node_modules/@sageox/attest"), "dir");
        const env = {
          ...process.env,
          BROWSER_REST_APP_URL: receivers.urls[0],
          BROWSER_REST_MAIL_URL: receivers.urls[1],
          BROWSER_REST_MAIL_TOKEN: receivers.mail,
          BROWSER_REST_UNUSED_MODEL_KEY: "synthetic-unused-key",
        };
        const cli = async (args: string[]) => {
          try {
            const result = await run("node", [join(repoRoot, "dist/cli.js"), ...args], {
              cwd: project,
              env,
              // Two sessions include real browser launch, capture, collection and teardown.
              timeout: 240_000,
              maxBuffer: 4 * 1024 * 1024,
            });
            logs.push(`attest ${args.join(" ")}\n${result.stdout}${result.stderr}`);
            return result;
          } catch (error) {
            const e = error as Error & { stdout?: string; stderr?: string };
            logs.push(`${e.message}\n${e.stdout ?? ""}${e.stderr ?? ""}`);
            reportPath = /^report (.+)$/m.exec(e.stdout ?? "")?.[1];
            throw error;
          }
        };
        await cli(["compile"]);
        const executed = await cli(["exec", "--no-serve", "--report"]);
        reportPath = /^report (.+)$/m.exec(executed.stdout)?.[1];
        if (!reportPath) throw new Error("CLI did not return a report path");
        const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
        expect(report.finalizeStatus).toBe("passed");
        expect(report.browser).toEqual({ mode: "real" });
        expect(report.network).toEqual({ allowHosts: [], enforced: true, unrestricted: true });
        expect(report.scenarios).toHaveLength(2);
        for (const scenario of report.scenarios) {
          const operations = flattenScenarioOperations(scenario.report);
          expect(operations).toHaveLength(1);
          const envelope = operations[0]?.envelope;
          expect(resultSchema.parse(envelope?.data).verified).toBe(true);
          const entries = envelope?.diagnostics
            .filter((d) => d.code === "attest.rest.request-ladder")
            .flatMap((d) => browserRestLadderSchema.parse(d.detail).entries);
          expect(entries?.map((e) => e.status)).toEqual([
            401, 200, 200, 200, 200, 302, 200, 200, 401,
          ]);
          expect(entries?.map((e) => e.method)).toEqual(Array(9).fill("GET"));
          expect(entries?.[1]?.credentialScope).toEqual({
            source: "browser",
            origin: `${receivers.urls[0]}/`,
            cookieAttached: true,
          });
          expect(entries?.[1]?.requestHeaders.cookie).toBe("<redacted>");
          expect(entries?.[2]?.body).toBe("<private-response>");
          expect(entries?.[4]?.credentialScope).toBeUndefined();
          expect(envelope?.subActions?.filter((a) => a.executor === "rest-api")).toHaveLength(8);
        }
        const receipts = z.array(browserRestReceiptSchema).parse(receivers.receipts);
        // Each scenario's ladder pins login/logout order above; receipts from
        // separate browsers may interleave, so compare their exact multiset.
        expect(
          receipts
            .filter((r) => r.path === "/protected")
            .map((r) => r.cookieVerified)
            .sort(),
        ).toEqual([false, false, false, false, true, true]);
        expect(
          receipts.filter((r) => r.path === "/mail").map((r) => [r.bearerVerified, r.independent]),
        ).toEqual([
          [true, true],
          [true, true],
        ]);
        const forbidden = new RegExp(receivers.secrets.join("|"));
        expect(strings(report).filter((value) => forbidden.test(value))).toEqual([]);
        const pngs = files(dirname(reportPath)).filter((file) => file.endsWith(".png"));
        expect(pngs.length).toBeGreaterThanOrEqual(4);
        for (const png of pngs)
          expect(readFileSync(png).subarray(0, 8)).toEqual(
            Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          );
      } finally {
        if (keep) {
          mkdirSync(keep, { recursive: true });
          writeFileSync(join(keep, "commands.log"), logs.join("\n"));
          writeFileSync(
            join(keep, "receivers.json"),
            JSON.stringify({ origins: receivers.urls, receipts: receivers.receipts }, null, 2),
          );
          if (reportPath) cpSync(dirname(reportPath), join(keep, "run"), { recursive: true });
        }
        await receivers.close();
        rmSync(root, { recursive: true, force: true });
      }
    }, 300_000); // Includes receiver and substrate cleanup beyond the command budgets.
  },
);
