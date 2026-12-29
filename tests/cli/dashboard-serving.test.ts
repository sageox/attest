import { type ChildProcess, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shouldServeDashboard } from "../../src/cli/commands.js";
import { getText, openSse } from "../dashboard/sse-client.js";

describe("the serving decision", () => {
  it("defaultsToServingOnlyWhenAHumanIsWatching", () => {
    expect(shouldServeDashboard({ interactive: true })).toBe(true);
    expect(shouldServeDashboard({ interactive: false })).toBe(false);
    expect(shouldServeDashboard({})).toBe(false);
  });

  it("anExplicitFlagOverridesTheTtyInBothDirections", () => {
    expect(shouldServeDashboard({ serve: true, interactive: false })).toBe(true);
    expect(shouldServeDashboard({ serve: false, interactive: true })).toBe(false);
  });

  it("openImpliesServingBecauseThereWouldBeNothingToOpen", () => {
    expect(shouldServeDashboard({ open: true, interactive: false })).toBe(true);
  });

  it("aPinnedPortImpliesServingBecauseNothingElseWouldBindIt", () => {
    expect(shouldServeDashboard({ servePort: 4173, interactive: false })).toBe(true);
  });
});

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = join(repoRoot, "dist", "cli.js");
const boardFixture = fileURLToPath(new URL("../fixtures/cli-app/", import.meta.url));

// Shared templates built once in beforeAll so individual tests don't repeat
// identical `compile` subprocesses before exercising `exec`.
let templateRoot: string;
let uncompiledTemplate: string;
let compiledTemplate: string;
// Killed even when a test throws before opening its gate; otherwise a parked `exec` keeps
// its port for the rest of the suite.
const liveChildren: ChildProcess[] = [];

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function spawnNode(dir: string, nodeArgs: string[], timeoutMs = 60_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", nodeArgs, {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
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

function runCli(dir: string, args: string[]): Promise<CliResult> {
  return spawnNode(dir, [cliEntry, ...args]);
}

// Runs the CLI in a child whose stdout claims to be a terminal. The child imports the shipped
// `main` and calls it as the bin does; only `process.stdout.isTTY` is stubbed.
function runCliAsIfATerminal(dir: string, args: string[]): Promise<CliResult> {
  const script = [
    'Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });',
    `const { main } = await import(${JSON.stringify(pathToFileURL(cliEntry).href)});`,
    `process.exitCode = await main(${JSON.stringify(args)});`,
  ].join("\n");
  return spawnNode(dir, ["--input-type=module", "-e", script]);
}

function stageFrom(template: string): string {
  const dir = mkdtempSync(join(templateRoot, "proj-"));
  cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

beforeAll(async () => {
  templateRoot = mkdtempSync(join(tmpdir(), "attest-dash-cli-"));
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
  for (const child of liveChildren.splice(0)) child.kill("SIGKILL");
  rmSync(templateRoot, { recursive: true, force: true });
});

describe.concurrent("attest exec dashboard flags", () => {
  it("aPipedRunStartsNoListenerAndSaysNothingAboutADashboard", async () => {
    const dir = stageFrom(compiledTemplate);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost"]);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("dashboard ");
    expect(result.stdout).toContain("report ");
  });

  it("serveHostsTheDashboardEvenWithNoTerminalAndPrintsALoopbackUrl", async () => {
    const dir = stageFrom(compiledTemplate);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost", "--serve"]);
    expect(result.status).toBe(0);
    const url = /^dashboard (http:\/\/127\.0\.0\.1:\d+)$/m.exec(result.stdout);
    expect(url, `no dashboard line in stdout:\n${result.stdout}`).not.toBeNull();
    const stdout = result.stdout;
    expect(stdout.indexOf("dashboard ")).toBeLessThan(stdout.indexOf("run "));
    expect(stdout).toContain("report ");
  });

  it("aTerminalRunGetsADashboardWithoutBeingAskedTwice", async () => {
    const dir = stageFrom(compiledTemplate);
    const result = await runCliAsIfATerminal(dir, ["exec", "--base-url", "http://localhost"]);
    expect(result.status, result.stderr).toBe(0);
    expect(
      /^dashboard http:\/\/127\.0\.0\.1:\d+$/m.test(result.stdout),
      `no dashboard line in stdout:\n${result.stdout}`,
    ).toBe(true);
    expect(result.stdout).toContain("report ");
  });

  it("aRefusedRunPrintsNoUrlAndStillEXITS: no listener outlives a gate that returned", async () => {
    // `cli.ts` sets `process.exitCode` and never calls `process.exit`, so a port bound before a
    // refusal gate would hold the event loop open and the refusal would hang. An uncompiled
    // project trips the freshness gate while serving is on.
    const dir = stageFrom(uncompiledTemplate);
    const result = await runCli(dir, ["exec", "--base-url", "http://localhost", "--serve"]);
    // `status: -1` here means the timeout fired: the process never
    // returned, which is the failure this case exists for.
    expect(result.status, `attest exec --serve did not exit:\n${result.stderr}`).toBe(3);
    expect(result.stdout).not.toContain("dashboard ");
  });

  it("noServeSuppressesTheDashboardAndTheContradictionsAreUsageErrors", async () => {
    const dir = stageFrom(compiledTemplate);
    const [suppressed, both, openWithoutServer, portWithoutServer] = await Promise.all([
      runCli(dir, ["exec", "--base-url", "http://localhost", "--no-serve"]),
      runCli(dir, ["exec", "--serve", "--no-serve"]),
      runCli(dir, ["exec", "--open", "--no-serve"]),
      runCli(dir, ["exec", "--serve-port", "4173", "--no-serve"]),
    ]);
    expect(suppressed.status).toBe(0);
    expect(suppressed.stdout).not.toContain("dashboard ");

    expect(both.status).toBe(1);
    expect(both.stderr).toContain("contradict");

    expect(openWithoutServer.status).toBe(1);
    expect(openWithoutServer.stderr).toContain("--open");

    expect(portWithoutServer.status).toBe(1);
    expect(portWithoutServer.stderr).toContain("--serve-port");
  });

  it("aPortThatIsNotAPortIsAUsageErrorRatherThanACoercion", async () => {
    const dir = stageFrom(uncompiledTemplate);
    // `0` is the ephemeral port the flag exists to avoid, so it is refused too.
    const raws = ["80x0", "0", "70000", "3000.5"];
    const results = await Promise.all(
      raws.map((raw) => runCli(dir, ["exec", "--serve-port", raw])),
    );
    for (let i = 0; i < raws.length; i++) {
      const result = results[i] as CliResult;
      expect(result.status, `--serve-port ${raws[i]} was accepted`).toBe(1);
      expect(result.stderr).toContain("1-65535");
    }
  });

  it("aPortAlreadyInUseCostsTheViewAndNotTheRun", async () => {
    const dir = stageFrom(compiledTemplate);
    const held = await occupiedPort();
    try {
      const result = await runCli(dir, [
        "exec",
        "--base-url",
        "http://localhost",
        "--serve-port",
        String(held.port),
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("report ");
      expect(result.stdout).not.toContain("dashboard http");
      expect(result.stderr).toContain("live dashboard unavailable");
      expect(result.stderr).toContain("running without it");
    } finally {
      await held.release();
    }
  });
});

// Kept sequential so `freePort()` never races with another test binding an ephemeral port.
describe("attest exec --serve-port", () => {
  it("aPinnedPortIsTheUrlThatGetsPrinted", async () => {
    const dir = stageFrom(compiledTemplate);
    const port = await freePort();
    const result = await runCli(dir, [
      "exec",
      "--base-url",
      "http://localhost",
      "--serve-port",
      String(port),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`dashboard http://127.0.0.1:${port}\n`);
    expect(result.stdout).toContain("report ");
  });
});

// Held on `127.0.0.1`, the address the dashboard binds.
async function occupiedPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const address = holder.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => holder.close(() => resolve())),
  };
}

async function freePort(): Promise<number> {
  const held = await occupiedPort();
  await held.release();
  return held.port;
}

// `spawnSync` cannot do this: by the time it returns, the run is over and the listener is closed.
interface LiveRun {
  // Rejects if the process exits first.
  waitForStdout(pattern: RegExp): Promise<RegExpExecArray>;
  exit: Promise<{ code: number; stdout: string; stderr: string }>;
}

function spawnCli(dir: string, args: string[], env: Record<string, string>): LiveRun {
  const child = spawn("node", [cliEntry, ...args], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.push(child);
  let stdout = "";
  let stderr = "";
  const waiters: {
    pattern: RegExp;
    settle: (match: RegExpExecArray) => void;
    fail: (err: Error) => void;
  }[] = [];
  const pump = (): void => {
    for (const waiter of [...waiters]) {
      const match = waiter.pattern.exec(stdout);
      if (match !== null) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.settle(match);
      }
    }
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    pump();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => {
      for (const waiter of waiters.splice(0)) {
        waiter.fail(new Error(`the CLI exited before matching ${waiter.pattern}\n${stdout}`));
      }
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
  return {
    waitForStdout: (pattern) =>
      new Promise<RegExpExecArray>((settle, fail) => {
        const match = pattern.exec(stdout);
        if (match !== null) {
          settle(match);
          return;
        }
        waiters.push({ pattern, settle, fail });
      }),
    exit,
  };
}

async function pollJson<T>(url: string, data: z.ZodType<T>): Promise<T> {
  const res = await getText(url);
  expect(res.status, `${url} answered ${res.status}: ${res.body}`).toBe(200);
  const decoded = z
    .object({ ok: z.literal(true), data })
    .strict()
    .parse(JSON.parse(res.body));
  return decoded.data;
}

describe("the URL attest exec prints serves the run that printed it", () => {
  it("aClientOnThePrintedUrlWatchesTheLiveRunAndPollsItsOrchestrator", async () => {
    // The fixture run finishes in milliseconds, so `ATTEST_FIXTURE_STEP_GATE` parks the driver's
    // first verb until this test creates the file: the run holds after `step-started`, with a
    // session provisioned and a pool slot held.
    const dir = stageFrom(compiledTemplate);
    const gate = join(dir, "step-gate");
    const run = spawnCli(dir, ["exec", "--base-url", "http://localhost", "--serve"], {
      ATTEST_FIXTURE_STEP_GATE: gate,
    });

    const url = (await run.waitForStdout(/^dashboard (http:\/\/127\.0\.0\.1:\d+)$/m))[1] as string;
    const stream = await openSse(`${url}/v1/events?since=0`);

    await stream.waitForFrames(4);
    expect(stream.frames.map((f) => f.data.kind)).toEqual([
      "run-started",
      "scenario-started",
      "session-ready",
      "step-started",
    ]);
    const runId = stream.frames[0]?.data.runId;
    expect(typeof runId).toBe("string");

    const pool = await pollJson(
      `${url}/v1/pool`,
      z.looseObject({ cap: z.number(), active: z.number() }),
    );
    expect(pool.active).toBe(1);
    const sessions = await pollJson(
      `${url}/v1/sessions`,
      z.array(z.looseObject({ persona: z.string(), runId: z.string() })),
    );
    expect(sessions.map((s) => s.persona)).toEqual(["casey"]);
    expect(sessions[0]?.runId).toBe(runId);
    const runs = await pollJson(
      `${url}/v1/runs`,
      z.array(z.looseObject({ runId: z.string(), status: z.string() })),
    );
    expect(runs.map((r) => r.runId)).toEqual([runId]);

    const page = await getText(`${url}/`);
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/^text\/html\b/);
    expect(page.body).toContain('<script type="module" src="./bundle.js">');
    expect(page.body, "the fallback view was served over an installed build").not.toContain(
      "The dashboard bundle is missing",
    );

    const bundle = await getText(`${url}/bundle.js`);
    expect(bundle.status).toBe(200);
    expect(bundle.headers["content-type"]).toMatch(/javascript/);
    // It is the DASHBOARD bundle: the one URL the SPA's client-side fold opens.
    expect(bundle.body).toContain("/v1/events?since=");
    for (const stylesheet of ["/style.css", "/scenario.css"]) {
      const css = await getText(`${url}${stylesheet}`);
      expect(css.status, stylesheet).toBe(200);
      expect(css.headers["content-type"], stylesheet).toMatch(/^text\/css\b/);
      expect(css.body.length, stylesheet).toBeGreaterThan(0);
    }

    writeFileSync(gate, "open\n");
    await stream.ended;
    expect(stream.frames.at(-1)?.data.kind).toBe("run-finished");
    expect(stream.frames.at(-1)?.data.finalizeStatus).toBe("passed");
    expect(stream.frames.map((f) => f.id)).toEqual(
      stream.frames.map((_, index) => String(index + 1)),
    );

    const result = await run.exit;
    expect(result.code, `exec failed:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`run ${runId}: passed`);
    const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
    expect(reportPath, `no report line in stdout:\n${result.stdout}`).toBeDefined();
    expect(reportPath).toBe(join(dirname(reportPath as string), "run-report.json"));
    expect(existsSync(reportPath as string), `no record at ${reportPath}`).toBe(true);
  }, 120_000);
});
