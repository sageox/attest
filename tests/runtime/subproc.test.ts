import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubprocRunner } from "../../src/runtime/subproc.js";

// Pass-through wrap of the real spawn, so a test can assert whether a child was
// launched at all. A child-side marker file cannot prove the pre-spawn abort
// guard: a SIGTERM racing node's startup leaves the marker absent without it.
vi.mock("node:child_process", async (importActual) => {
  const actual = await importActual<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const spawnSpy = vi.mocked(childProcess.spawn);

function newArtifactsDir(): string {
  return mkdtempSync(join(tmpdir(), "attest-subproc-"));
}

function readOnlyLog(dir: string): string {
  const logs = readdirSync(join(dir, "subproc")).filter((f) => f.endsWith(".log"));
  if (logs.length !== 1) throw new Error(`expected one log file, found ${logs.length}`);
  return readFileSync(join(dir, "subproc", logs[0] as string), "utf8");
}

describe("subproc runner kill escalation + log redaction (Codex round-2)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("sigtermIgnoringChildIsStillSigkilledPastTheGrace: escalation fires on !finished, not child.killed", async () => {
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({ artifactsDir: dir, suppressLogs: true });
    // A single process, not `sh -c sleep`: the grandchild `sleep` would hold the
    // stdio pipes open and stall 'close' independent of the kill path.
    const result = await runner.run({
      command: process.execPath,
      args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      timeoutMs: 50,
    });
    expect(result.timedOut).toBe(true);
    // 124 is the runner's timeout exit code. SIGTERM is trapped, so reaching it
    // proves SIGKILL landed.
    expect(result.exitCode).toBe(124);
    // Headroom over the 1s SIGTERM-to-SIGKILL grace.
  }, 10_000);

  it("secretDerivedTagIsRedactedInThePersistedLog: the tag line is scrubbed like command/args/stdout", async () => {
    const secret = "topsecret-token-value";
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({
      artifactsDir: dir,
      redact: (raw) => raw.split(secret).join("<redacted>"),
    });
    const result = await runner.run({
      command: "sh",
      args: ["-c", "true"],
      tag: `deploy-${secret}`,
    });
    expect(result.exitCode).toBe(0);
    await runner.drain(); // fire-and-forget log write — flush before reading

    const log = readOnlyLog(dir);
    const tagLine = log.split("\n").find((l) => l.startsWith("tag:"));
    expect(tagLine).toBe("tag: deploy-<redacted>");
    expect(log).not.toContain(secret);
  });

  it("secretDerivedTagIsRedactedInTheLogFilename: the on-disk filename slug is built from the redacted tag, not the raw one", async () => {
    // The filename and the stderr truncation warning do not pass through the log
    // content redactor, and an alphanumeric token survives slugify recoverable.
    const secret = "abc123tokenxyz789def";
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({
      artifactsDir: dir,
      redact: (raw) => raw.split(secret).join("<redacted>"),
    });
    const result = await runner.run({
      command: "sh",
      args: ["-c", "true"],
      tag: `deploy-${secret}`,
    });
    expect(result.exitCode).toBe(0);
    await runner.drain(); // fire-and-forget log write — flush before reading

    const names = readdirSync(join(dir, "subproc")).filter((f) => f.endsWith(".log"));
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain(secret);
    expect(names[0]).toContain("deploy-redacted");
  });

  it("externalAbortAfterSpawnKillsTheChildAndResolvesAsTimeout: a caller signal forwards through the SIGTERM kill path", async () => {
    // `run` spawns synchronously and registers the abort listener before
    // returning, so aborting right after the call is a deterministic post-spawn
    // abort.
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({ artifactsDir: dir, suppressLogs: true });
    const controller = new AbortController();
    const pending = runner.run({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      timeoutMs: 30_000, // large, so ONLY the external abort ends this run
      signal: controller.signal,
    });
    controller.abort();
    const result = await pending;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  }, 10_000);

  it("alreadyAbortedExternalSignalDoesNotSpawnTheChild: a pre-aborted invocation executes no side effects", async () => {
    // Spawn-then-kill would still run the command's side effects in the window
    // before SIGTERM lands.
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({ artifactsDir: dir, suppressLogs: true });
    const marker = join(dir, "spawned.marker");
    const controller = new AbortController();
    controller.abort();
    // Poison spawn: a regression that reaches it resolves to a spawn-error result
    // instead of the 124 below. Marker absence alone is racy, since SIGTERM can
    // beat node's startup even in a spawn-then-kill path.
    const { spawn: realSpawn } =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    spawnSpy.mockImplementationOnce(() => {
      throw new Error("spawn reached despite pre-aborted signal");
    });
    try {
      const result = await runner.run({
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
        signal: controller.signal,
      });
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(124);
      expect(existsSync(marker)).toBe(false);
    } finally {
      // Drain the unconsumed once-implementation so shuffled later tests never
      // hit this poison.
      spawnSpy.mockReset();
      spawnSpy.mockImplementation(realSpawn as never);
    }
  });

  it("sameTagRunsInOneMillisecondDoNotClobberEachOthersLog: the monotonic ordinal disambiguates the filename", async () => {
    // Only `Date` is faked: the log timestamp is identical for both calls while
    // real fs and timers keep working.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-20T00:00:00.000Z"));
    try {
      const dir = newArtifactsDir();
      dirs.push(dir);
      const runner = createSubprocRunner({ artifactsDir: dir });
      const common = { command: "echo", args: ["hi"], exitCode: 0, durationMs: 1, tag: "same-tag" };
      runner.record({ ...common, stdout: "first-run-output", stderr: "" });
      runner.record({ ...common, stdout: "second-run-output", stderr: "" });
      await runner.drain();

      const names = readdirSync(join(dir, "subproc")).filter((f) => f.endsWith(".log"));
      expect(names).toHaveLength(2);
      const contents = names.map((n) => readFileSync(join(dir, "subproc", n), "utf8"));
      expect(contents.some((c) => c.includes("first-run-output"))).toBe(true);
      expect(contents.some((c) => c.includes("second-run-output"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("subproc runner: a stream cut at its cap", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const secret = "synthetic-straddling-secret-0001";
  const redact = (text: string): string => text.split(secret).join("<redacted-secret>");
  const persisted = async (stdout: string): Promise<string> => {
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({ artifactsDir: dir, redact });
    runner.record({ command: "tool", args: [], exitCode: 0, durationMs: 1, stdout, stderr: "" });
    await runner.drain();
    const [name] = readdirSync(join(dir, "subproc"));
    return readFileSync(join(dir, "subproc", name as string), "utf8");
  };

  it("dropsTheLineTheCutLandedIn: the tail of a secret whose start was evicted is not persisted", async () => {
    // The cap keeps the last 2 MiB: exactly `kept`, which opens 10 characters
    // into the secret, so the redactor has no whole value to match.
    const cap = 2 * 1024 * 1024;
    const head = `${secret.slice(10)} end of line\n`;
    const tail = "\nlast line\n";
    const kept = `${head}${"x".repeat(cap - head.length - tail.length)}${tail}`;
    const log = await persisted(`${"y".repeat(4096)}${secret.slice(0, 10)}${kept}`);
    expect(log).not.toContain(secret.slice(10));
    expect(log).toContain("[earlier output omitted]");
    expect(log).toContain("last line");
  });

  it("masksAWholeMultiLineSecretThatOpensOnTheDroppedLine", async () => {
    // The redactor must see the kept text whole: with its first line gone, the
    // rest of this value would match nothing and be persisted.
    const cap = 2 * 1024 * 1024;
    const multiline = `${secret}\nsynthetic-private-tail-0002\n`;
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({
      artifactsDir: dir,
      redact: (text) => text.split(multiline).join("<redacted-secret>"),
    });
    const stdout = `dropped${multiline}${"x".repeat(cap - multiline.length - 5)}\nend\n`;
    runner.record({ command: "tool", args: [], exitCode: 0, durationMs: 1, stdout, stderr: "" });
    await runner.drain();
    const [name] = readdirSync(join(dir, "subproc"));
    const log = readFileSync(join(dir, "subproc", name as string), "utf8");
    expect(log).not.toContain("synthetic-private-tail-0002");
    expect(log).toContain("[earlier output omitted]");
  });

  it("keepsAStreamAtTheCapWholeWhenNothingWasDropped", async () => {
    const whole = `first line\n${"x".repeat(2 * 1024 * 1024 - 11)}`;
    const log = await persisted(whole);
    expect(log).toContain("first line\nxxx");
    expect(log).not.toContain("[earlier output omitted]");
  });

  it("keepsAShortStreamWhole", async () => {
    const log = await persisted("first line\nsecond line\n");
    expect(log).toContain("first line\nsecond line");
    expect(log).not.toContain("[earlier output omitted]");
  });
});

describe("subproc runner: an `error` after `spawn` is not the child ending", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("postSpawnErrorWaitsForCloseAndKeepsTheChildsResult: the call stays pending until `close`, then carries the child's exit and output, not a 127 spawn failure", async () => {
    // Node emits `error` on a started child when a signal could not be delivered
    // or a message could not be sent. The scripted child orders spawn, error,
    // output, close with no clock in the loop.
    const dir = newArtifactsDir();
    dirs.push(dir);
    const { spawn: realSpawn } =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      pid: 4242,
      killed: false,
      kill: () => true,
    });
    // Drain first: the pre-spawn abort case above queues a once-implementation
    // for a spawn that never happens, and a stale entry would be consumed here
    // ahead of this one. Restored to the real spawn in the finally below.
    spawnSpy.mockReset();
    spawnSpy.mockImplementationOnce((() => child) as never);
    const runner = createSubprocRunner({ artifactsDir: dir, suppressLogs: true });
    const settled = (p: Promise<unknown>): Promise<boolean> =>
      Promise.race([p.then(() => true), new Promise<boolean>((r) => setImmediate(() => r(false)))]);
    try {
      const pending = runner.run({ command: "scripted", args: [], timeoutMs: 5_000 });
      child.emit("spawn");
      child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
      expect(await settled(pending)).toBe(false);
      child.stdout.write("tail");
      expect(await settled(pending)).toBe(false);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0, null);
      const result = await pending;
      expect(result.spawnFailed).toBe(false);
      expect(result.spawnErrorCode).toBeNull();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("tail");
      expect(result.stderr).toContain("EPERM: kill EPERM");
    } finally {
      spawnSpy.mockImplementation(realSpawn as never);
    }
  });

  it("preSpawnErrorIsASpawnFailureWithItsErrno: a binary that does not exist reports ENOENT provenance", async () => {
    const dir = newArtifactsDir();
    dirs.push(dir);
    const runner = createSubprocRunner({ artifactsDir: dir, suppressLogs: true });
    const result = await runner.run({
      command: "attest-definitely-not-a-real-command-xyz",
      args: [],
      timeoutMs: 5_000,
    });
    expect(result.spawnFailed).toBe(true);
    expect(result.spawnErrorCode).toBe("ENOENT");
    expect(result.exitCode).toBe(127);
  });
});
