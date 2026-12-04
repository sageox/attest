import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { AttestError } from "../../src/app/errors.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { MissingSessionResourceError } from "../../src/executor/resources.js";
import type { ExecutorContext, RawOf } from "../../src/executor/types.js";
import {
  type CliRunAction,
  type CliRunRaw,
  cliExecutor,
  cliSurface,
  createCliExecutor,
  resolveCliConfig,
} from "../../src/executors/cli.js";
import { createSubprocessResource } from "../../src/runtime/resources.js";

// Every case drives a real subprocess. Commands are `node -e` scripts so
// behavior is deterministic on any host; the timeout path is driven by the
// runner's per-call cap, not a sleep.

const NODE = process.execPath;

const commandResultDetail = z
  .object({
    command: z.string(),
    args: z.array(z.string()),
    exitCode: z.number(),
    durationMs: z.number(),
    timedOut: z.boolean(),
    spawnFailed: z.boolean(),
    spawnErrorCode: z.string().nullable(),
    ordinal: z.number(),
    stdoutBytes: z.number(),
    stderrBytes: z.number(),
  })
  .strict();

function resultDetailOf(diagnostics: { code: string; detail?: unknown }[] | undefined) {
  const diag = (diagnostics ?? []).find((d) => d.code === "attest.cli.command-result");
  if (!diag) throw new Error("no command-result diagnostic emitted");
  return commandResultDetail.parse(diag.detail);
}

function messageOf(
  diagnostics: { code: string; message: string }[] | undefined,
  code: string,
): string {
  const diag = (diagnostics ?? []).find((d) => d.code === code);
  if (!diag) throw new Error(`no ${code} diagnostic emitted`);
  return diag.message;
}

function ctx(signal?: AbortSignal): ExecutorContext {
  return { signal: signal ?? new AbortController().signal };
}

describe("cli executor", () => {
  const dirs: string[] = [];
  // Drained before dir cleanup so a runner's fire-and-forget log write never
  // races the rmSync.
  const closers: Array<() => Promise<void>> = [];

  async function build(config: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "attest-cli-"));
    dirs.push(dir);
    const { resource, close } = createSubprocessResource({ artifactsDir: dir });
    closers.push(close);
    const resources = createFixedSessionResources({ subprocess: resource });
    return { exec: await createCliExecutor(config as never, resources), dir };
  }

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("returns a completed outcome with captured stdout for a zero-exit command", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "process.stdout.write('hello')"] }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.exitCode).toBe(0);
    expect(outcome.raw.stdout).toBe("hello");
    const detail = resultDetailOf(outcome.diagnostics);
    expect(detail.exitCode).toBe(0);
    expect(detail.stdoutBytes).toBe(5);
    expect(detail.timedOut).toBe(false);
  });
  it("accepts omitted optional legacy payload fields but rejects malformed provided values", async () => {
    const { exec } = await build();
    const action = {
      executor: "cli",
      kind: "run",
      payload: { command: NODE, args: ["-e", "console.log('legacy')"] },
    };
    const result = await exec.execute(action as unknown as CliRunAction, ctx());
    expect(result.status).toBe("completed");
    expect(result.raw.stdout).toBe("legacy\n");
    const invalid = await exec.execute(
      { ...action, payload: { ...action.payload, timeoutMs: "bad" } } as never,
      ctx(),
    );
    expect(invalid.status).toBe("failed");
    expect(invalid.diagnostics?.[0]?.code).toBe("attest.cli.invalid-payload");
  });

  it("completedNonZeroExitIsExecutorOk: a failing command is completed with the exit code in data", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "process.stderr.write('boom');process.exit(3)"],
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.exitCode).toBe(3);
    expect(outcome.raw.stderr).toBe("boom");
  });

  it("commandNotFoundIsCompletedWith127: an unknown command is completed, not thrown", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: "attest-definitely-not-a-real-command-xyz", args: [] }),
      ctx(),
    );
    // The runner folds ENOENT into exit 127.
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.exitCode).toBe(127);
    expect(outcome.raw.timedOut).toBe(false);
    expect(outcome.raw.spawnFailed).toBe(true);
  });

  it("anIntentionalExit127IsNotReportedAsCommandNotFound: a command that ran and chose 127 keeps the plain exit summary", async () => {
    // A process that started may exit 127 for its own reasons, so the not-found
    // wording keys on the runner's spawn provenance, not the code.
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "process.exit(127)"] }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.exitCode).toBe(127);
    expect(outcome.raw.spawnFailed).toBe(false);
    const message = messageOf(outcome.diagnostics, "attest.cli.command-result");
    expect(message).toContain("exit 127");
    expect(message).not.toContain("not installed on the session's PATH");
    expect(message).not.toContain("command-not-found");
  });

  it.skipIf(process.platform === "win32")(
    "aFileWithoutItsExecuteBitIsAnEACCESSpawnFailureWithItsOwnRemedy_notCheckPath (POSIX only)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "attest-cli-eacces-"));
      dirs.push(dir);
      const script = join(dir, "no-exec.sh");
      writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      const { exec } = await build();
      const outcome = await exec.execute(
        cliExecutor.actions.run({ command: script, args: [] }),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      expect(outcome.raw.exitCode).toBe(127);
      expect(outcome.raw.spawnFailed).toBe(true);
      expect(outcome.raw.spawnErrorCode).toBe("EACCES");
      const message = messageOf(outcome.diagnostics, "attest.cli.command-result");
      expect(message).toContain("EACCES");
      expect(message).toContain("denied execution");
      expect(message).not.toContain("not installed on the session's PATH");
    },
  );

  it("commandNotFoundNamesBothCwdAndPathCauses: a missing cwd lands as the same 127 as a missing binary, so the message names both fixes, cwd first", async () => {
    const { exec } = await build();
    const cwd = join(tmpdir(), "attest-no-such-dir-xyz");
    // Node reports a missing cwd as `spawn <node> ENOENT`, identical to a
    // missing binary, and the runner folds it into exit 127.
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "0"], cwd }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.exitCode).toBe(127);
    const message = messageOf(outcome.diagnostics, "attest.cli.command-result");
    expect(message).toContain(`working directory "${cwd}" does not exist`);
    expect(message).toContain("not installed on the session's PATH");
    expect(message.indexOf("working directory")).toBeLessThan(message.indexOf("PATH"));
  });

  it("commandNotFoundWithoutCwdNamesOnlyThePathCause: with cwd unset the child inherits the runner's own directory, so the message does not hedge", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: "attest-definitely-not-a-real-command-xyz", args: [] }),
      ctx(),
    );
    const message = messageOf(outcome.diagnostics, "attest.cli.command-result");
    expect(message).toContain("not installed on the session's PATH");
    expect(message).not.toContain("working directory");
  });

  it("timeoutIsTimeoutOutcome: a hanging command is killed by the per-call cap", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      // Never exits on its own; the 30ms per-call cap kills it (exit 124).
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "setTimeout(() => {}, 10_000)"],
        timeoutMs: 30,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.timedOut).toBe(true);
    expect(outcome.raw.exitCode).toBe(124);
    expect((outcome.diagnostics ?? []).map((d) => d.code)).toContain("attest.cli.timeout");
  });

  it("daemonAbortSurfacesAsTimeout: an already-aborted invocation signal yields a timeout outcome", async () => {
    const { exec } = await build();
    const controller = new AbortController();
    controller.abort();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "0"] }),
      ctx(controller.signal),
    );
    expect(outcome.status).toBe("timeout");
  });

  it("perCallCapTimeoutNamesBothCauses: the cap that fired, the knob that raises it, and the hung-command alternative all appear", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "setTimeout(() => {}, 10_000)"],
        timeoutMs: 30,
      }),
      ctx(),
    );
    const message = messageOf(outcome.diagnostics, "attest.cli.timeout");
    expect(message).toContain("30ms per-call cap");
    expect(message).toContain("raise `timeoutMs` on the action");
    expect(message).toContain("the command hung");
    // Pin the left-hand anchor before comparing positions: indexOf on a missing
    // phrase is -1, which would let the ordering check pass vacuously.
    expect(message).toContain("cap is too small");
    expect(message.indexOf("cap is too small")).toBeLessThan(message.indexOf("the command hung"));
  });

  it("invocationBudgetTimeoutNamesTheBudgetNotTheCap: an aborted invocation signal says raising the per-call cap will not help", async () => {
    const { exec } = await build();
    const controller = new AbortController();
    controller.abort();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "0"], timeoutMs: 5_000 }),
      ctx(controller.signal),
    );
    const message = messageOf(outcome.diagnostics, "attest.cli.timeout");
    expect(message).toContain("invocation budget ran out");
    expect(message).toContain("raising `timeoutMs` on the action will not help");
    expect(message).toContain("perInvocationTimeoutMs");
  });

  it("daemonAbortMidRunKillsTheChild: aborting the invocation signal while a command runs terminates the child, not just after it exits", async () => {
    const { exec } = await build();
    const controller = new AbortController();
    // `execute` runs synchronously up to its first await, which spawns the child
    // and registers abort forwarding, so aborting right after dispatch reaches
    // the live child.
    const p = exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "setTimeout(() => {}, 10_000)"],
        timeoutMs: 60_000,
      }),
      ctx(controller.signal),
    );
    controller.abort();
    const outcome = await p;
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.timedOut).toBe(true);
    expect(outcome.raw.exitCode).toBe(124);
  });

  it("delivers stdin to the child in one shot", async () => {
    const { exec } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: [
          "-e",
          "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('got:'+d))",
        ],
        stdin: "payload-xyz",
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.stdout).toBe("got:payload-xyz");
  });

  it("routes a per-invocation artifact to the run dir (evidence)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-cli-art-"));
    dirs.push(dir);
    const { resource, close } = createSubprocessResource({ artifactsDir: dir });
    // Registered so a throw before the explicit close() below still drains in
    // afterEach; close() is idempotent.
    closers.push(close);
    const exec = await createCliExecutor(
      {} as never,
      createFixedSessionResources({ subprocess: resource }),
    );
    await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "0"], tag: "probe" }),
      ctx(),
    );
    // close() drains the runner's fire-and-forget log writes.
    await close();
    const files = readdirSync(join(dir, "subproc"));
    expect(files.some((f) => f.includes("probe"))).toBe(true);
  });

  it("invalidConfigThrowsStructuredError: resolveCliConfig rejects a malformed timeout", () => {
    let caught: unknown;
    try {
      resolveCliConfig({ defaultTimeoutMs: -1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AttestError);
    expect((caught as AttestError).diagnostics[0]?.code).toBe("attest.cli.invalid-config");
  });

  it("leasesSubprocessRunner: a session without the runner fails the factory (ADR-002)", () => {
    const empty = createFixedSessionResources({});
    expect(() => createCliExecutor({} as never, empty)).toThrow(MissingSessionResourceError);
  });

  it("exposes the executor type + surface preset with static ids", () => {
    expect(cliExecutor.id).toBe("cli");
    expect(cliExecutor.kind).toBe("attest.executorType");
    expect(cliSurface).toEqual({ kind: "attest.surface", id: "cli" });
  });

  it("infers the run action's result type at compile time", () => {
    const action = cliExecutor.actions.run({ command: NODE });
    expectTypeOf(action.executor).toEqualTypeOf<"cli">();
    expectTypeOf(action.kind).toEqualTypeOf<"run">();
    expectTypeOf<RawOf<typeof action>>().toEqualTypeOf<CliRunRaw>();
  });
});

describe("typed live CLI actions", () => {
  it("infers action-specific raw results and accepts JSON-authored driver actions", () => {
    const start = cliExecutor.actions.start({ command: NODE });
    const write = cliExecutor.actions.write({ handle: "handle", text: "answer\n" });
    expectTypeOf<RawOf<typeof start>["completion"]>().toEqualTypeOf<
      import("../../src/index.js").ProcessResult | null
    >();
    expectTypeOf<RawOf<typeof write>["bytesWritten"]>().toEqualTypeOf<number>();
    const driver: import("../../src/index.js").CliWaitForAction = {
      executor: "cli",
      kind: "waitFor",
      payload: { handle: "h", pattern: { source: "ready" } },
    };
    expect(driver.kind).toBe("waitFor");
  });
  it("rejects malformed guest payloads before spawning and forwards env on both start and run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-live-cli-"));
    const resource = createSubprocessResource({
      artifactsDir: dir,
      envBindings: { CHOICE: "session" },
    });
    try {
      const exec = await createCliExecutor(
        {} as never,
        createFixedSessionResources({ subprocess: resource.resource }),
      );
      const malformed = {
        executor: "cli",
        kind: "start",
        payload: { command: NODE, keepStdinOpen: "true" },
      } as unknown as import("../../src/index.js").CliStartAction;
      expect((await exec.execute(malformed, ctx())).status).toBe("failed");
      expect(resource.resource.totalCount()).toBe(0);
      const start = await exec.execute(
        cliExecutor.actions.start({
          command: NODE,
          args: ["-e", "console.log(process.env.CHOICE)"],
          env: { CHOICE: "call" },
          until: { pattern: { source: "call" } },
        }),
        ctx(),
      );
      expect(start.status).toBe("completed");
      expect(start.raw.match?.text).toBe("call");
      const exit = await exec.execute(
        cliExecutor.actions.waitForExit({ handle: start.raw.handle as string }),
        ctx(),
      );
      expect(exit.raw.completion?.exitCode).toBe(0);
      const run = await exec.execute(
        cliExecutor.actions.run({
          command: NODE,
          args: ["-e", "console.log(process.env.CHOICE)"],
          env: { CHOICE: "legacy" },
        }),
        ctx(),
      );
      expect(run.raw.stdout).toBe("legacy\n");
    } finally {
      await resource.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
