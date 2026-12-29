import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseSessionCap } from "../../src/cli/sessions.js";

describe("parseSessionCap", () => {
  it("leavesThePoolDefaultWhenNothingIsSet", () => {
    expect(parseSessionCap(undefined, undefined)).toBeUndefined();
    expect(parseSessionCap(undefined, "")).toBeUndefined();
    expect(parseSessionCap(undefined, "  ")).toBeUndefined();
  });

  it("readsTheFlagOrTheEnvironment", () => {
    expect(parseSessionCap("12", undefined)).toBe(12);
    expect(parseSessionCap(undefined, "8")).toBe(8);
    expect(parseSessionCap(undefined, " 6 ")).toBe(6);
  });

  it("letsTheFlagOverrideTheEnvironment", () => {
    expect(parseSessionCap("2", "12")).toBe(2);
    expect(parseSessionCap("2", "lots")).toBe(2);
  });

  it("refusesAnythingButAPositiveInteger", () => {
    for (const raw of ["0", "-1", "8x", "2.5", "", "1e3", "99999999999999999999"]) {
      const flag = parseSessionCap(raw, undefined);
      expect(typeof flag, `--sessions ${JSON.stringify(raw)} was accepted`).toBe("string");
      expect(flag).toContain("--sessions");
    }
    const env = parseSessionCap(undefined, "0");
    expect(env).toContain("ATTEST_SESSIONS");
  });
});

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const boardFixture = fileURLToPath(new URL("../fixtures/cli-app/", import.meta.url));

// Shared templates built once in beforeAll so individual tests don't repeat
// identical `compile` subprocesses before exercising `exec --sessions`.
let templateRoot: string;
let uncompiledTemplate: string;
let compiledTemplate: string;

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function stageFrom(template: string): string {
  const dir = mkdtempSync(join(templateRoot, "proj-"));
  cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

function runCli(dir: string, args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  // Strip any ambient ATTEST_SESSIONS so each case controls the variable itself.
  const { ATTEST_SESSIONS: _ignored, ...base } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliEntry, ...args], {
      cwd: dir,
      env: { ...base, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 60_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? -1 : (code ?? -1), stdout, stderr });
    });
  });
}

beforeAll(async () => {
  templateRoot = mkdtempSync(join(tmpdir(), "attest-sessions-cli-"));
  uncompiledTemplate = join(templateRoot, "template-uncompiled");
  cpSync(boardFixture, uncompiledTemplate, { recursive: true });
  mkdirSync(join(uncompiledTemplate, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(uncompiledTemplate, "node_modules", "@sageox", "attest"), "dir");

  compiledTemplate = join(templateRoot, "template-compiled");
  cpSync(uncompiledTemplate, compiledTemplate, { recursive: true, verbatimSymlinks: true });
  const compiled = await runCli(compiledTemplate, ["compile"]);
  if (compiled.status !== 0) {
    throw new Error(`template compile failed (${compiled.status}):\n${compiled.stderr}`);
  }
});

afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
});

describe.concurrent("attest exec --sessions", () => {
  it("runsWithTheRequestedCapAndSaysSo", async () => {
    const dir = stageFrom(compiledTemplate);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost", "--sessions", "2"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("sessions 2\n");
  });

  it("takesTheCapFromTheEnvironmentAndTheFlagWins", async () => {
    // Separate working directories keep concurrent `exec` runs off each other's bundle cache.
    const [fromEnv, overridden, rescued] = await Promise.all([
      runCli(stageFrom(compiledTemplate), ["exec", "--base-url", "http://localhost"], {
        ATTEST_SESSIONS: "3",
      }),
      runCli(
        stageFrom(compiledTemplate),
        ["exec", "--base-url", "http://localhost", "--sessions", "5"],
        { ATTEST_SESSIONS: "3" },
      ),
      runCli(
        stageFrom(compiledTemplate),
        ["exec", "--base-url", "http://localhost", "--sessions", "2"],
        { ATTEST_SESSIONS: "none" },
      ),
    ]);
    expect(fromEnv.status, fromEnv.stderr).toBe(0);
    expect(fromEnv.stdout).toContain("sessions 3\n");

    expect(overridden.status, overridden.stderr).toBe(0);
    expect(overridden.stdout).toContain("sessions 5\n");
    expect(overridden.stdout).not.toContain("sessions 3\n");

    expect(rescued.status, rescued.stderr).toBe(0);
    expect(rescued.stdout).toContain("sessions 2\n");
  });

  it("ignoresABadEnvironmentValueForCommandsThatRunNoSessions", async () => {
    const dir = stageFrom(uncompiledTemplate);
    const result = await runCli(dir, ["compile"], { ATTEST_SESSIONS: "0" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("printsNothingWhenTheDefaultApplies", async () => {
    const dir = stageFrom(compiledTemplate);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/^sessions /m);
  });

  it("refusesABadCapAsAUsageErrorBeforeRunningAnything", async () => {
    const dir = stageFrom(uncompiledTemplate);
    const cases = [
      [["exec", "--sessions", "0"], {}, "--sessions"],
      [["exec", "--sessions", "4x"], {}, "--sessions"],
      [["exec", "--sessions", ""], {}, "--sessions"],
      [["exec"], { ATTEST_SESSIONS: "none" }, "ATTEST_SESSIONS"],
    ] as const;
    const results = await Promise.all(
      cases.map(async ([args, env, source]) => ({
        args,
        env,
        source,
        result: await runCli(dir, [...args], { ...env }),
      })),
    );
    for (const { args, env, source, result } of results) {
      expect(result.status, `${args.join(" ")} ${JSON.stringify(env)} was accepted`).toBe(1);
      expect(result.stderr).toContain(source);
      expect(result.stderr).toContain("positive integer");
      expect(result.stdout).not.toContain("report ");
    }
  });
});
