import * as childProcess from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SubprocRunner, createSubprocRunner } from "../../src/runtime/subproc.js";

// Keep real children and pipes; observing spawn only gives fault tests a
// readiness handshake and a reliable way to reap their child in finally.
vi.mock("node:child_process", async (importActual) => {
  const actual = await importActual<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const dirs: string[] = [];
const runners: SubprocRunner[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const runner of runners.splice(0)) await runner.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function setup(options: Partial<Parameters<typeof createSubprocRunner>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "attest-subproc-review-"));
  const runner = createSubprocRunner({ ...options, artifactsDir: dir });
  dirs.push(dir);
  runners.push(runner);
  return { runner, dir };
}
const node = (script: string) => ({ command: process.execPath, args: ["-e", script] });
function killIfPresent(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

it("preserves an intentionally backgrounded helper after legacy completion and resource close", async () => {
  const { runner } = await setup();
  const helper = "process.send('ready');setInterval(()=>{},1000)";
  const parent = `const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(helper)}],{stdio:['ignore','ignore','ignore','ipc']});child.once('message',()=>{console.log(child.pid);child.disconnect();child.unref()})`;
  const result = await runner.run(node(parent));
  const pid = Number(result.stdout.trim());
  try {
    expect(result.exitCode).toBe(0);
    expect(pid).toBeGreaterThan(0);
    expect(process.kill(pid, 0)).toBe(true);
    await runner.close();
    expect(process.kill(pid, 0)).toBe(true);
    expect(runner.cleanupDiagnostics()).toEqual([]);
  } finally {
    if (pid > 0) killIfPresent(pid);
  }
});

it("records a refused legacy invocation after resource closure instead of rejecting", async () => {
  const { runner, dir } = await setup();
  await runner.close();
  const result = await runner.run(node("throw new Error('must not spawn')"));
  expect(result).toMatchObject({ exitCode: 1, ordinal: 1, timedOut: false, spawnFailed: false });
  expect(result.stderr).toContain("attest.cli.resource-closing");
  expect(runner.recent()).toEqual([result]);
  await runner.drain();
  expect(await readdir(join(dir, "subproc"))).toHaveLength(1);
});

describe.each(["abort", "deadline", "exit-during-cleanup"] as const)("legacy %s", (trigger) => {
  it("retains the result, history and log when process-group cleanup cannot be confirmed", async () => {
    const { runner, dir } = await setup();
    const controller = new AbortController();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
    });
    const pending = runner.run({
      ...node("console.log('ready');setInterval(()=>{},1000)"),
      signal: controller.signal,
      // Advance this budget only after the real pipe readiness handshake.
      timeoutMs: trigger === "deadline" ? 1000 : undefined,
    });
    // Attach a rejection handler before advancing time so the regression is a
    // normal assertion failure, rather than an unhandled rejection in Vitest.
    const settled = pending.then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error }),
    );
    const spawn = vi.mocked(childProcess.spawn);
    const child = spawn.mock.results.at(-1)?.value as childProcess.ChildProcessWithoutNullStreams;
    await once(child.stdout, "data");
    const closed = once(child, "close");
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      // Let the root close in one case, but keep signal-zero reporting a live
      // group. This exercises runLegacy's await of an existing stopping promise.
      if (trigger === "exit-during-cleanup" && signal === "SIGTERM") realKill(pid, signal);
      return true;
    });
    try {
      if (trigger === "abort") controller.abort();
      else if (trigger === "deadline") await vi.advanceTimersByTimeAsync(1000);
      else {
        void runner.close();
        await closed;
      }
      await vi.advanceTimersByTimeAsync(5000);
      const { result, error } = await settled;
      expect(error).toBeUndefined();
      expect(result).toMatchObject({
        stdout: "ready\n",
        ordinal: 1,
        timedOut: trigger !== "exit-during-cleanup",
        spawnFailed: false,
      });
      expect(result?.exitCode).not.toBe(0);
      if (trigger !== "exit-during-cleanup")
        expect(result?.durationMs).toBeGreaterThanOrEqual(5000);
      expect(result?.stderr).toContain("attest.cli.cleanup-unconfirmed");
      expect(runner.totalCount()).toBe(1);
      expect(runner.recent()).toEqual([result]);
      expect(runner.recentSince(0)).toEqual([result]);
      expect(runner.cleanupDiagnostics()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "attest.cli.cleanup-unconfirmed", severity: "error" }),
        ]),
      );
      await runner.drain();
      const logs = (await readdir(join(dir, "subproc"))).filter((file) => file.endsWith(".log"));
      expect(logs).toHaveLength(1);
      const log = await readFile(join(dir, "subproc", logs[0]), "utf8");
      expect(log).toContain("ready\n");
      expect(log).toContain("attest.cli.cleanup-unconfirmed");
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
      if (child.exitCode === null && child.signalCode === null && child.pid)
        realKill(-child.pid, "SIGKILL");
      await closed;
    }
  });
});

it("skips streaming redaction for legacy output while redacting its final log", async () => {
  let redactCalls = 0;
  const secret = "secret-value";
  const { runner, dir } = await setup({
    secrets: [secret],
    redact: (text) => {
      redactCalls++;
      return text.replaceAll(secret, "<redacted>");
    },
  });
  const result = await runner.run(node(`process.stdout.write(('${secret}\\n').repeat(500000))`));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(secret);
  // Final log metadata plus both streams require only a handful of calls,
  // independent of the hundreds of pipe chunks in this multi-megabyte output.
  expect(redactCalls).toBeLessThan(20);
  await runner.drain();
  const logs = await readdir(join(dir, "subproc"));
  expect(logs).toHaveLength(1);
  const log = await readFile(join(dir, "subproc", logs[0]), "utf8");
  expect(log).not.toContain(secret);
  expect(log).toContain("<redacted>");
});
