import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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

let stageRoot: string;

beforeEach(() => {
  stageRoot = mkdtempSync(join(tmpdir(), "attest-sessions-cli-"));
});

afterEach(() => {
  rmSync(stageRoot, { recursive: true, force: true });
});

function stage(): string {
  const dir = mkdtempSync(join(stageRoot, "proj-"));
  cpSync(boardFixture, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
  return dir;
}

function runCli(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  // Strip any ambient ATTEST_SESSIONS so each case controls the variable itself.
  const { ATTEST_SESSIONS: _ignored, ...base } = process.env;
  const result = spawnSync("node", [cliEntry, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...base, ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("attest exec --sessions", () => {
  it("runsWithTheRequestedCapAndSaysSo", () => {
    const dir = stage();
    expect(runCli(dir, ["compile"]).status).toBe(0);
    const result = runCli(dir, ["exec", "--base-url", "http://localhost", "--sessions", "2"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("sessions 2\n");
  });

  it("takesTheCapFromTheEnvironmentAndTheFlagWins", () => {
    const dir = stage();
    expect(runCli(dir, ["compile"]).status).toBe(0);
    const fromEnv = runCli(dir, ["exec", "--base-url", "http://localhost"], {
      ATTEST_SESSIONS: "3",
    });
    expect(fromEnv.status, fromEnv.stderr).toBe(0);
    expect(fromEnv.stdout).toContain("sessions 3\n");

    const overridden = runCli(dir, ["exec", "--base-url", "http://localhost", "--sessions", "5"], {
      ATTEST_SESSIONS: "3",
    });
    expect(overridden.status, overridden.stderr).toBe(0);
    expect(overridden.stdout).toContain("sessions 5\n");
    expect(overridden.stdout).not.toContain("sessions 3\n");

    const rescued = runCli(dir, ["exec", "--base-url", "http://localhost", "--sessions", "2"], {
      ATTEST_SESSIONS: "none",
    });
    expect(rescued.status, rescued.stderr).toBe(0);
    expect(rescued.stdout).toContain("sessions 2\n");
  });

  it("ignoresABadEnvironmentValueForCommandsThatRunNoSessions", () => {
    const dir = stage();
    const result = runCli(dir, ["compile"], { ATTEST_SESSIONS: "0" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("printsNothingWhenTheDefaultApplies", () => {
    const dir = stage();
    expect(runCli(dir, ["compile"]).status).toBe(0);
    const result = runCli(dir, ["exec", "--base-url", "http://localhost"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/^sessions /m);
  });

  it("refusesABadCapAsAUsageErrorBeforeRunningAnything", () => {
    const dir = stage();
    for (const [args, env, source] of [
      [["exec", "--sessions", "0"], {}, "--sessions"],
      [["exec", "--sessions", "4x"], {}, "--sessions"],
      [["exec", "--sessions", ""], {}, "--sessions"],
      [["exec"], { ATTEST_SESSIONS: "none" }, "ATTEST_SESSIONS"],
    ] as const) {
      const result = runCli(dir, [...args], { ...env });
      expect(result.status, `${args.join(" ")} ${JSON.stringify(env)} was accepted`).toBe(1);
      expect(result.stderr).toContain(source);
      expect(result.stderr).toContain("positive integer");
      expect(result.stdout).not.toContain("report ");
    }
  });
});
