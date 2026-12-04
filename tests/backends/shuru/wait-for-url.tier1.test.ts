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
import { type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { flattenScenarioOperations } from "../../../src/contracts/index.js";
import { buildRunReport, foldRunEvents, readRunJournal } from "../../../src/events/index.js";
import { parseRunReport } from "../../../src/index.js";
import { repoRoot, useTier1Substrate } from "./tier1.js";

// Two VM boots plus public CLI compilation/collection need a generous harness
// budget; action timeouts below independently exercise the native deadline.
const VM_CASE_TIMEOUT_MS = 600_000;
const CLI_TIMEOUT_MS = 540_000;
const cliEntry = join(repoRoot, "dist", "cli.js");
const substrate = useTier1Substrate("wait-for-url.tier1", { dist: true });
const hostIp = Object.values(networkInterfaces())
  .flatMap((entries) => entries ?? [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
const reason =
  substrate.staticReason ??
  (hostIp
    ? null
    : "a non-loopback IPv4 address is required for the guest to reach the host fixture");

const waitRawSchema = z
  .object({ satisfied: z.boolean(), url: z.string(), waitedMs: z.number().nonnegative() })
  .strict();
const observedSchema = z.object({ href: z.string().url(), appReady: z.literal(false) }).strict();
const observationLogSchema = z
  .object({ requests: z.array(z.string()), documents: z.array(observedSchema) })
  .strict();
const destination = "/destination?ticket=synthetic-query-token#credential=synthetic-fragment-token";

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(project: string, args: string[]): Promise<CliResult> {
  // Async execution keeps both the substrate-lock heartbeat and the host HTTP
  // fixture responsive while the guest runs; spawnSync would starve both.
  return new Promise((resolveResult) => {
    execFile(
      process.execPath,
      [cliEntry, ...args],
      {
        cwd: project,
        encoding: "utf8",
        timeout: CLI_TIMEOUT_MS,
        // Reports are files; this cap only covers CLI progress and failure logs.
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          ATTEST_URL_PROOF_SYNTHETIC_KEY: "synthetic-url-proof-key-never-a-provider-credential",
        },
      },
      (error, stdout, stderr) => {
        resolveResult({
          status: error === null ? 0 : typeof error.code === "number" ? error.code : -1,
          stdout,
          stderr,
        });
      },
    );
  });
}

function finalizedReport(result: CliResult) {
  const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
  expect(reportPath, `CLI failed to finalize:\n${result.stderr}\n${result.stdout}`).toBeTruthy();
  if (!reportPath) throw new Error("No finalized CLI report");
  const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
  // Both readers enforce the public strict schemas; the completed journal must
  // reproduce the same native rows and evidence as the final report bytes.
  const journal = readRunJournal(join(dirname(reportPath), "events.jsonl"));
  expect(journal.at(-1)?.kind).toBe("run-finished");
  expect(buildRunReport(foldRunEvents(journal))).toEqual(report);
  return { report, reportPath };
}

if (reason !== null) console.warn(`SKIP (wait-for-url.tier1): ${reason}`);

describe.skipIf(reason !== null)("native waitForURL through the public Shuru CLI", () => {
  let project: string;
  let stageRoot: string;
  let server: Server;
  let baseUrl: string;
  let command: ServerResponse | undefined;
  const requests: string[] = [];
  const documents: z.infer<typeof observedSchema>[] = [];
  const cliRuns: { args: string[]; result: CliResult }[] = [];

  beforeAll(async () => {
    if (reason !== null || substrate.lockedReason() !== null) return;
    stageRoot = mkdtempSync(join(tmpdir(), "attest-shuru-web-url-"));
    project = join(stageRoot, "project");
    cpSync(join(repoRoot, "tests/fixtures/shuru-web-url-app"), project, { recursive: true });
    mkdirSync(join(project, "node_modules/@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(project, "node_modules/@sageox/attest"), "dir");

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", baseUrl);
      requests.push(url.pathname);
      res.setHeader("cache-control", "no-store");
      if (url.pathname === "/navigation-command") {
        command = res;
        return;
      }
      if (url.pathname === "/release") {
        // The start document's pending request is the explicit navigation
        // barrier. A missing barrier is fixture failure, never a timed sleep.
        if (!command) {
          res.writeHead(409).end("navigation command is not connected");
          return;
        }
        command.end("/redirect-one");
        command = undefined;
        res.end("released");
        return;
      }
      if (url.pathname === "/redirect-one" || url.pathname === "/redirect-two") {
        res.writeHead(302, {
          location: url.pathname === "/redirect-one" ? "/redirect-two" : destination,
        });
        res.end();
        return;
      }
      if (url.pathname === "/observed") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        documents.push(observedSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
        res.end("recorded");
        return;
      }
      res.setHeader("content-type", "text/html");
      if (url.pathname === "/start") {
        res.end(`<html><body><h1>Waiting for fixture navigation</h1><script>
          fetch('/navigation-command').then(r => r.text()).then(path => location.assign(path));
        </script></body></html>`);
      } else if (url.pathname === "/destination") {
        // Independent document telemetry includes the hash (HTTP request URLs
        // cannot), and pins URL arrival while app readiness is still false.
        res.end(`<html><body><h1>Fixture destination document</h1><script>
          globalThis.appReady = false;
          fetch('/observed', {method: 'POST', headers: {'content-type': 'application/json'},
            body: JSON.stringify({href: location.href, appReady: globalThis.appReady})});
        </script></body></html>`);
      } else {
        res.end("<html><body><h1>Stationary fixture document</h1></body></html>");
      }
    });
    await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
    baseUrl = `http://${hostIp}:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    if (stageRoot !== undefined) {
      const output = process.env.ATTEST_URL_PROOF_ARTIFACTS;
      if (output) {
        const target = resolve(repoRoot, output);
        mkdirSync(target, { recursive: true });
        cpSync(project, join(target, "project"), {
          recursive: true,
          filter: (source) => !source.endsWith("node_modules"),
        });
        writeFileSync(join(target, "cli-results.json"), `${JSON.stringify(cliRuns, null, 2)}\n`);
        writeFileSync(
          join(target, "fixture-observations.json"),
          `${JSON.stringify(observationLogSchema.parse({ requests, documents }), null, 2)}\n`,
        );
        console.info(`waitForURL proof artifacts: ${target}`);
      }
      rmSync(stageRoot, { recursive: true, force: true });
    }
    command?.end();
    if (server !== undefined) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it(
    "transportsNativeWaitsFinalizesEvidenceAndPreservesAnExpectedTimeoutFailure",
    async () => {
      const compile = await runCli(project, ["compile"]);
      cliRuns.push({ args: ["compile"], result: compile });
      expect(compile.status, compile.stderr).toBe(0);

      for (const [tag, expectedExit] of [
        ["url-positive", 0],
        // Public CLI exit 4 is a failed scenario; exit 1 belongs to the
        // lower-level runner API and would not prove this porcelain contract.
        ["url-negative", 4],
      ] as const) {
        const args = ["exec", "--tag", tag, "--base-url", baseUrl];
        const result = await runCli(project, args);
        cliRuns.push({ args, result });
        const { report, reportPath } = finalizedReport(result);
        expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(expectedExit);
        expect(report.finalizeStatus).toBe(expectedExit === 0 ? "passed" : "failed");
        expect(report.browser).toEqual({ mode: "real" });
        expect(report.scenarios).toHaveLength(1);
        const scenario = report.scenarios[0];
        if (!scenario) throw new Error("The public CLI did not execute the selected scenario");
        expect(scenario.report.sessionStatus).toBe("completed");
        const operations = flattenScenarioOperations(scenario.report);
        expect(operations.map((operation) => operation.status)).toEqual(
          expectedExit === 0 ? ["passed", "passed", "passed"] : ["passed", "failed"],
        );
        const waits = operations.filter((operation) =>
          operation.envelope?.subActions.some((action) => action.kind === "waitForURL"),
        );
        expect(waits).toHaveLength(expectedExit === 0 ? 2 : 1);
        for (const operation of waits) {
          const raw = waitRawSchema.parse(operation.envelope?.data);
          expect(raw.satisfied).toBe(expectedExit === 0);
          expect(raw.url).toBe(
            new URL(expectedExit === 0 ? "/destination" : "/stationary", baseUrl).href,
          );
          const actions = operation.envelope?.subActions ?? [];
          expect(actions).toHaveLength(1);
          const action = actions[0];
          expect(action?.executor).toBe("web");
          expect(action?.kind).toBe("waitForURL");
          expect(action?.status).toBe(expectedExit === 0 ? "completed" : "timeout");
          expect(
            operation.envelope?.diagnostics
              .filter((d) => d.severity === "error")
              .map((d) => d.code),
          ).toEqual(expectedExit === 0 ? [] : ["attest.web.url-unmatched"]);
          expect(action?.cacheStatus).toBe("bypass");
          expect(action?.llm).toBeNull();
          expect(operation.envelope?.llm).toEqual([]);
          expect(action?.evidence).toEqual(operation.envelope?.evidence);
          for (const text of [
            action?.label ?? "",
            action?.failureMessage ?? "",
            ...(operation.envelope?.diagnostics ?? []).map((diagnostic) => diagnostic.message),
          ]) {
            // Assert decoded report fields, not substring matches over JSON;
            // condition text must not leak through a label or failure message.
            expect(text).not.toContain("synthetic-query-token");
            expect(text).not.toContain("synthetic-fragment-token");
          }
          expect(action?.evidence.some((ref) => ref.kind === "screenshot")).toBe(true);
          // The ordinary pipeline captures DOM on failure only, even when the
          // project enables that channel; success still has a real screenshot.
          expect(action?.evidence.some((ref) => ref.kind === "dom")).toBe(expectedExit !== 0);
          for (const ref of action?.evidence ?? []) {
            const bytes = readFileSync(
              join(
                dirname(reportPath),
                "scenarios",
                scenario.scenarioInstanceId,
                "casey",
                ref.path,
              ),
            );
            expect(bytes.byteLength).toBeGreaterThan(0);
            if (ref.kind === "screenshot") {
              expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
            }
            if (ref.kind === "dom") {
              expect(bytes.toString("utf8")).toContain(
                expectedExit === 0 ? "Fixture destination document" : "Stationary fixture document",
              );
            }
          }
        }
        expect(report.llmTotals).toEqual({
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        });
      }

      const observed = observationLogSchema.parse({ requests, documents });
      expect(observed.documents).toEqual([
        { href: new URL(destination, baseUrl).href, appReady: false },
      ]);
      expect(observed.requests.filter((path) => path.startsWith("/redirect-"))).toEqual([
        "/redirect-one",
        "/redirect-two",
      ]);
      expect(observed.requests.filter((path) => path === "/destination")).toHaveLength(1);
      expect(observed.requests).not.toContain("/absent");
    },
    VM_CASE_TIMEOUT_MS,
  );
});
