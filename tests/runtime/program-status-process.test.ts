// OSC 7501 / 7577 read from real child processes: a one-shot run, a live
// process driven through a permission prompt, the per-process resume token,
// and what reaches evidence.
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";
import { type CliRunRaw, cliExecutor, createCliExecutor } from "../../src/executors/cli.js";
import {
  type DaemonClient,
  type JsonObject,
  type VerbContext,
  createDaemonSession,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { createSecretRedactor } from "../../src/runtime/redaction.js";
import { type SubprocRunner, createSubprocRunner } from "../../src/runtime/subproc.js";
import { makeManifest, makeModules } from "./harness.js";

const runners: SubprocRunner[] = [];
const daemons: DaemonClient[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.close();
  for (const daemon of daemons.splice(0)) await daemon.dispose();
  // Retried: a closing child's last evidence write can land as the directory goes.
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
async function setup(options: { secrets?: string[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "attest-program-"));
  dirs.push(dir);
  const redactor = createSecretRedactor(options.secrets ?? []);
  const runner = createSubprocRunner({
    artifactsDir: dir,
    ...(options.secrets ? { secrets: options.secrets, redact: redactor } : {}),
  });
  runners.push(runner);
  return { runner, dir };
}
const node = (script: string, env?: Record<string, string>) => ({
  command: process.execPath,
  args: ["-e", script],
  ...(env ? { env } : {}),
});
// Script-side helpers: a status report, and a resume report signed with the
// token the child actually received (the spec's mac: sha256 of body:token).
const PRELUDE = `
const status = (pairs) => process.stdout.write('\\x1b]7501;' + pairs + '\\x07');
const b64 = (s) => Buffer.from(s).toString('base64');
const resume = (argv, token) => {
  const body = 'pid=' + process.pid + ':time=' + Math.floor(Date.now() / 1000) + ':argv=' + argv.map(b64).join(',');
  const mac = require('node:crypto').createHash('sha256').update(body + ':' + token).digest('hex');
  process.stdout.write('\\x1b]7577;' + body + ':mac=' + mac + '\\x1b\\\\');
};
`;

describe("program status from a one-shot run", () => {
  it("returns the final status, every report, and leaves the text output intact", async () => {
    const { runner } = await setup();
    const ran = await runner.run({
      command: process.execPath,
      args: [
        "-e",
        `${PRELUDE} status('state=working:progress=40'); process.stdout.write('half\\n'); status('state=done:app=mytool');`,
      ],
    });
    expect(ran.exitCode).toBe(0);
    expect(ran.program.status).toMatchObject({ state: "done", app: "mytool", seq: 2 });
    expect(ran.program.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(ran.program.events[0]).toMatchObject({
      protocol: "program-status",
      state: "working",
      progress: 40,
    });
    expect(ran.program.counts).toEqual({ accepted: 2, rejected: 0, dropped: 0, queries: 0 });
    expect(ran.stdout).toContain("half\n");
  });

  it("reports nothing for a program that prints no status", async () => {
    const { runner } = await setup();
    const ran = await runner.run({
      command: process.execPath,
      args: ["-e", "console.log('plain')"],
    });
    expect(ran.program.status).toBeNull();
    expect(ran.program.counts.accepted).toBe(0);
  });
});

// Live processes run on macOS and Linux only (the supervisor refuses them
// elsewhere); one-shot runs work everywhere, so only the live suites skip.
const LIVE_UNSUPPORTED = process.platform !== "darwin" && process.platform !== "linux";

describe.skipIf(LIVE_UNSUPPORTED)("waiting on a live program's status", () => {
  const prompt = `${PRELUDE}
    status('state=working');
    setTimeout(() => status('state=blocked:kind=permission:msg=' + b64('Run ox sync?')), 50);
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', () => { status('state=working'); setTimeout(() => { status('state=done'); process.stdin.destroy(); }, 30); });`;

  it("waits for a permission prompt, then for done after the answer", async () => {
    const { runner } = await setup();
    const started = await runner.start({ ...node(prompt), keepStdinOpen: true });
    const handle = started.raw.handle as string;
    const asked = await runner.waitFor({
      handle,
      status: { state: "blocked", kind: "permission" },
    });
    expect(asked.status).toBe("completed");
    expect(asked.raw.match).toBeNull();
    expect(asked.raw.statusMatch).toMatchObject({
      state: "blocked",
      kind: "permission",
      message: "Run ox sync?",
    });
    await runner.write({ handle, text: "y\n" });
    const finished = await runner.waitFor({
      handle,
      status: { state: "done", after: asked.raw.statusMatch?.seq as number },
    });
    expect(finished.raw.statusMatch?.state).toBe("done");
    expect(finished.raw.statusMatch?.seq).toBeGreaterThan(asked.raw.statusMatch?.seq as number);
    await runner.waitForExit({ handle });
  });

  it("an edge-triggered wait ignores the status that was already current", async () => {
    const { runner } = await setup();
    // The second idle report is sent only on input, after the edge-triggered
    // wait is registered: a wait that ignored `after` would match the first.
    const started = await runner.start({
      ...node(
        `${PRELUDE} status('state=idle'); process.stdin.once('data', () => { status('state=idle:app=later'); process.stdin.destroy(); });`,
      ),
      keepStdinOpen: true,
    });
    const handle = started.raw.handle as string;
    const first = await runner.waitFor({ handle, status: { state: "idle" } });
    expect(first.raw.statusMatch?.app).toBeNull();
    const again = runner.waitFor({
      handle,
      status: { state: "idle", after: first.raw.statusMatch?.seq as number },
    });
    await runner.write({ handle, text: "go\n" });
    expect((await again).raw.statusMatch?.app).toBe("later");
    await runner.waitForExit({ handle });
  });

  it("catches the first match even when one chunk carries more reports than the reader keeps", async () => {
    const { runner } = await setup();
    // On input the child prints done, 300 working reports and a second done in
    // one write: the first done leaves the reader's 256-report log before the
    // wait looks, and the second is still there to be returned instead.
    const started = await runner.start({
      ...node(
        `${PRELUDE} status('state=working'); process.stdin.once('data', () => { process.stdout.write('\\x1b]7501;state=done\\x07' + '\\x1b]7501;state=working\\x07'.repeat(300) + '\\x1b]7501;state=done\\x07'); process.stdin.destroy(); });`,
      ),
      keepStdinOpen: true,
    });
    const handle = started.raw.handle as string;
    const working = await runner.waitFor({ handle, status: { state: "working" } });
    const done = runner.waitFor({
      handle,
      status: { state: "done", after: working.raw.statusMatch?.seq as number },
    });
    await runner.write({ handle, text: "go\n" });
    const outcome = await done;
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.statusMatch).toMatchObject({ state: "done", seq: 2 });
    // Counted once the child has exited and both streams ended: the wait's own
    // snapshot can precede the reads that carry the rest of the burst.
    const exited = await runner.waitForExit({ handle });
    expect(exited.raw.program.counts.dropped).toBeGreaterThan(0);
  });

  it("fails with status-not-observed when output ends first", async () => {
    const { runner } = await setup();
    const started = await runner.start({ ...node(`${PRELUDE} status('state=working');`) });
    const waited = await runner.waitFor({
      handle: started.raw.handle as string,
      status: { state: "done" },
      timeoutMs: 10_000,
    });
    expect(waited.status).toBe("failed");
    expect(waited.diagnostics.map((d) => d.code)).toContain("attest.cli.status-not-observed");
  });
});

describe("the OSC 7577 resume token", () => {
  it("gives each process its own token, replacing one inherited from the host", async () => {
    const { runner } = await setup();
    const saved = process.env.OSC7577_TOKEN;
    process.env.OSC7577_TOKEN = "host-terminal-token-0000000000";
    try {
      const a = await runner.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.OSC7577_TOKEN ?? '')"],
      });
      const b = await runner.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.OSC7577_TOKEN ?? '')"],
      });
      expect(a.stdout).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
      expect(a.stdout).not.toBe("host-terminal-token-0000000000");
      expect(b.stdout).not.toBe(a.stdout);
    } finally {
      // biome-ignore lint/performance/noDelete: assigning undefined to process.env stores the string "undefined"
      if (saved === undefined) delete process.env.OSC7577_TOKEN;
      else process.env.OSC7577_TOKEN = saved;
    }
  });

  it("verifies a declaration signed with the process's token and records it unexecuted", async () => {
    const { runner } = await setup();
    const ran = await runner.run({
      command: process.execPath,
      args: ["-e", `${PRELUDE} resume(['mytool', '--resume', 'abc'], process.env.OSC7577_TOKEN);`],
    });
    expect(ran.program.resume).toMatchObject({
      verified: true,
      argv: ["mytool", "--resume", "abc"],
      clear: false,
    });
  });

  it("never verifies a declaration signed with another token", async () => {
    const { runner } = await setup();
    const ran = await runner.run({
      command: process.execPath,
      args: ["-e", `${PRELUDE} resume(['mytool'], 'forged-token-forged-token-x');`],
    });
    expect(ran.program.resume).toBeNull();
  });

  it("keeps a caller's token, and an empty one gives the program none", async () => {
    const { runner } = await setup();
    const mine = "caller-chosen-token-abcdefghij";
    // Signed with the literal, not the env: if the runner swapped in its own
    // token, the child's env would differ and the mac would not verify.
    const kept = await runner.run({
      command: process.execPath,
      args: [
        "-e",
        `${PRELUDE} process.stderr.write(process.env.OSC7577_TOKEN); resume(['mytool'], '${mine}');`,
      ],
      env: { OSC7577_TOKEN: mine },
    });
    expect(kept.program.resume?.verified).toBe(true);
    expect(kept.stderr).toBe(mine);
    const none = await runner.run({
      command: process.execPath,
      args: ["-e", "process.stdout.write(String(process.env.OSC7577_TOKEN === undefined))"],
      env: { OSC7577_TOKEN: "" },
    });
    expect(none.stdout).toBe("true");
  });

  it("keeps the token out of a one-shot run's transcript, and an empty one masks nothing", async () => {
    const { runner, dir } = await setup();
    const ran = await runner.run({
      command: process.execPath,
      args: [
        "-e",
        "const t = process.env.OSC7577_TOKEN; process.stdout.write('out=' + t + '\\n'); process.stderr.write('err=' + t + '\\n');",
      ],
    });
    const token = ran.stdout.trim().slice("out=".length);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
    // No secret at all: the output must reach the transcript as printed.
    await runner.run({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('plain-output-' + (process.env.OSC7577_TOKEN === undefined))",
      ],
      env: { OSC7577_TOKEN: "" },
    });
    await runner.drain();
    const logs = (await readdir(join(dir, "subproc")))
      .filter((name) => name.endsWith(".log"))
      .sort();
    expect(logs).toHaveLength(2);
    const [withToken, without] = await Promise.all(
      logs.map((name) => readFile(join(dir, "subproc", name), "utf8")),
    );
    expect(withToken).toContain("out=");
    expect(withToken).toContain("err=");
    expect(withToken).not.toContain(token);
    expect(without).toContain("plain-output-true");
  });
});

describe("the OSC 7577 token in a verb's envelope", () => {
  it.each([
    ["generated", {}],
    ["caller-supplied", { OSC7577_TOKEN: "caller-token-7f3a9c1e5b2d8a4c" }],
  ])(
    "a %s token the child prints is masked in the data, and raw for the driver",
    async (_label, env: Record<string, string>) => {
      const dir = await mkdtemp(join(tmpdir(), "attest-program-envelope-"));
      dirs.push(dir);
      let printed = "";
      const daemon = await createDaemonSession({
        sessionId: "s-token",
        manifest: makeManifest([{ id: "cli" }]),
        modules: makeModules(
          { cli: createCliExecutor as unknown as AnyExecutorFactory },
          {
            surface: "cli",
            module: "probe",
            verbs: {
              async printToken(ctx: VerbContext): Promise<JsonObject> {
                const ran = await ctx.dispatch(
                  cliExecutor.actions.run({
                    command: process.execPath,
                    args: ["-e", "process.stdout.write(process.env.OSC7577_TOKEN)"],
                    env,
                  }),
                );
                printed = (ran.raw as CliRunRaw).stdout;
                return { stdout: printed };
              },
            },
          },
        ),
        artifactsDir: dir,
      });
      daemons.push(daemon);
      const envelope = await daemon.invoke({ surface: "cli", module: "probe", verb: "printToken" });
      expect(envelope.status).toBe("completed");
      expect(printed).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
      expect(envelope.data).toEqual({ stdout: "<redacted-secret>" });
    },
  );
});

describe.skipIf(LIVE_UNSUPPORTED)("program reports in evidence", () => {
  it("masks secrets in status messages and resume commands", async () => {
    const secret = "sk_live_programstatus0123456789";
    const { runner, dir } = await setup({ secrets: [secret] });
    const started = await runner.start({
      ...node(
        `${PRELUDE} status('state=error:id=${secret}:app=${secret}:msg=' + b64('token ${secret} rejected')); resume(['mytool', '--key', '${secret}'], process.env.OSC7577_TOKEN);`,
      ),
    });
    const handle = started.raw.handle as string;
    const exited = await runner.waitForExit({ handle });
    const path = exited.evidence.at(-1)?.path as string;
    const snapshot = processSnapshotSchema.parse(
      JSON.parse(await readFile(join(dir, path), "utf8")),
    );
    const stored = JSON.stringify(snapshot.program);
    expect(stored).not.toContain(secret);
    expect(snapshot.program?.status?.state).toBe("error");
    expect(snapshot.program?.resume?.verified).toBe(true);
    // Ids and app names are only character-restricted, so a secret fits.
    expect(JSON.stringify(snapshot.program?.records)).not.toContain(secret);
    // The raw observation handed to the driver is unmasked, like raw stdout.
    expect(exited.raw.program.status?.message).toBe(`token ${secret} rejected`);
  });
  it("masks a token that holds a session secret whole, in output and program fields", async () => {
    // Masked after the session's pass, `amber` would be cut out first and the
    // token's rest would match nothing.
    const token = "amber-quartz-violet-cobalt";
    const { runner, dir } = await setup({ secrets: ["amber"] });
    const started = await runner.start({
      ...node(
        `${PRELUDE} const t = process.env.OSC7577_TOKEN; process.stdout.write('printed ' + t + '\\n'); status('state=error:msg=' + b64('rejected ' + t));`,
        { OSC7577_TOKEN: token },
      ),
    });
    const exited = await runner.waitForExit({ handle: started.raw.handle as string });
    expect(exited.raw.program.status?.message).toBe(`rejected ${token}`);
    const path = exited.evidence.at(-1)?.path as string;
    const stored = await readFile(join(dir, path), "utf8");
    const snapshot = processSnapshotSchema.parse(JSON.parse(stored));
    // Not `token=`: that is a credential shape, masked whole whatever the
    // literals. The OSC 7501 report follows on stdout, its base64 masked too.
    expect(snapshot.stdout.split("\n")[0]).toBe("printed <redacted-secret>");
    expect(snapshot.program?.status?.message).toBe("rejected <redacted-secret>");
    expect(stored).not.toContain("quartz-violet-cobalt");
  });
  it("keeps the child's OSC 7577 token out of evidence even when the child prints it", async () => {
    const { runner, dir } = await setup();
    const started = await runner.start({
      ...node("process.stdout.write('token=' + process.env.OSC7577_TOKEN + '\\n')"),
    });
    const exited = await runner.waitForExit({ handle: started.raw.handle as string });
    const token = exited.raw.stdout.trim().slice("token=".length);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
    const path = exited.evidence.at(-1)?.path as string;
    const stored = await readFile(join(dir, path), "utf8");
    // Parsed first, as the status test does, so a malformed file fails here
    // rather than passing the byte check; the raw check then covers free text.
    const snapshot = processSnapshotSchema.parse(JSON.parse(stored));
    expect(snapshot.stdout).toContain("token=");
    expect(stored).not.toContain(token);
  });
});
