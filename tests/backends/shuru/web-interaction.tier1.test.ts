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
  interactionReceiptSchema,
  interactionReceiver,
} from "../../helpers/web-interaction-receiver.js";
import { repoRoot, useTier1Substrate } from "./tier1.js";

const substrate = useTier1Substrate("web-interaction.tier1", { dist: true });
const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((e) => e?.family === "IPv4" && !e.internal)?.address;
const reason = substrate.staticReason ?? (lanIp ? null : "no LAN IPv4 for the local receiver");
const run = promisify(execFile);
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe.skipIf(reason !== null)(
  "native click/fill through the public CLI and real Shuru backend",
  () => {
    it("transports the driver, submits once, and finalizes native subactions and actual evidence", async () => {
      const root = mkdtempSync(join(tmpdir(), "attest-native-web-"));
      const project = join(root, "project");
      const receiver = await interactionReceiver(lanIp as string);
      const keep = process.env.ATTEST_WEB_INTERACTION_KEEP_RUN;
      const logs: string[] = [];
      let reportPath: string | undefined;
      try {
        cpSync(join(repoRoot, "tests/fixtures/web-interaction-app"), project, { recursive: true });
        mkdirSync(join(project, "node_modules/@sageox"), { recursive: true });
        symlinkSync(repoRoot, join(project, "node_modules/@sageox/attest"), "dir");
        const cli = async (args: string[]) => {
          try {
            const result = await run("node", [join(repoRoot, "dist/cli.js"), ...args], {
              cwd: project,
              env: {
                ...process.env,
                WEB_INTERACTION_URL: receiver.url,
                WEB_INTERACTION_UNUSED_MODEL_KEY: "synthetic-unused-model-key",
              },
              // One VM must boot, run Chromium, collect evidence and tear down.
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
        const result = await cli(["exec", "--no-serve", "--report"]);
        reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
        if (!reportPath) throw new Error("CLI did not return a finalized report path");
        const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
        expect(report.finalizeStatus).toBe("passed");
        expect(report.browser).toEqual({ mode: "real" });
        expect(report.llmTotals?.llmCallCount).toBe(0);
        expect(report.llmTotals?.promptTokens).toBe(0);
        expect(report.llmTotals?.completionTokens).toBe(0);
        expect(report.scenarios).toHaveLength(1);
        const operations = flattenScenarioOperations(report.scenarios[0].report);
        expect(operations).toHaveLength(1);
        expect(
          z.strictObject({ verified: z.literal(true) }).parse(operations[0].envelope?.data)
            .verified,
        ).toBe(true);
        const actions = operations[0].envelope?.subActions ?? [];
        expect(actions.map((a) => a.kind)).toEqual([
          "goto",
          "click",
          "fill",
          "waitFor",
          "fill",
          "click",
          "waitFor",
        ]);
        expect(actions.map((a) => a.label)).toEqual([
          "Open synthetic form",
          "Open pointerdown menu",
          "Enter consumed value",
          "Application consumed input",
          "Enter synthetic name",
          "Submit once",
          "Receiver acknowledged submission",
        ]);
        for (const action of actions) {
          expect(action.status).toBe("completed");
          expect(action.cacheStatus).toBe("bypass");
          expect(action.llm).toBeNull();
        }
        // Inspect parsed metadata leaves, not substrings of serialized JSON.
        const strings = (value: unknown): string[] =>
          typeof value === "string"
            ? [value]
            : Array.isArray(value)
              ? value.flatMap(strings)
              : value && typeof value === "object"
                ? Object.values(value).flatMap(strings)
                : [];
        expect(strings(actions).some((value) => value.includes("  雪 🐈  "))).toBe(false);
        const receipts = z.array(interactionReceiptSchema).parse(receiver.receipts);
        expect(receipts).toEqual([{ value: "  雪 🐈  ", submits: 1, pointerdowns: 1 }]);
        const pngs = files(dirname(reportPath)).filter((p) => p.endsWith(".png"));
        expect(pngs.length).toBeGreaterThanOrEqual(7);
        for (const path of pngs)
          expect([...readFileSync(path).subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      } finally {
        if (keep) {
          mkdirSync(keep, { recursive: true });
          writeFileSync(join(keep, "commands.log"), logs.join("\n"));
          writeFileSync(join(keep, "receipts.json"), JSON.stringify(receiver.receipts, null, 2));
          if (reportPath) cpSync(dirname(reportPath), join(keep, "run"), { recursive: true });
        }
        await receiver.close();
        rmSync(root, { recursive: true, force: true });
      }
    }, 300_000); // Includes cleanup after the bounded CLI commands.
  },
);
