// `cli.run` with `screen: true`: the run is drawn as the terminal a person
// would have read, with the program's OSC 7501 status as a chip, through the
// same masking and placement as the screen executor.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { subActionPageSchema } from "../../src/contracts/runtime-envelope.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import type { ExecutorContext } from "../../src/executor/types.js";
import {
  type CliRunRaw,
  cliExecutor,
  createCliExecutor,
  terminalScreenName,
  terminalScreenOf,
} from "../../src/executors/cli.js";
import { prepareScreen } from "../../src/executors/screen.js";
import { listArtifacts } from "../../src/runtime/daemon.js";
import { emptyProgramObservation } from "../../src/runtime/program-observation.js";
import { createBrowserResource, createSubprocessResource } from "../../src/runtime/resources.js";
import { grayPng } from "../publication/png-encode.js";

const NODE = process.execPath;
const PNG = grayPng(640, 400, (x) => x % 256);
const SECRET = "tok_live_9f8e7d6c5b4a";
const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const ctx = (): ExecutorContext => ({ signal: new AbortController().signal });

async function build(withBrowser = true, sessionSecret = SECRET) {
  const dir = mkdtempSync(join(tmpdir(), "attest-cli-screen-"));
  dirs.push(dir);
  const subprocess = createSubprocessResource({ artifactsDir: dir });
  closers.push(subprocess.close);
  const rendered: string[] = [];
  const browser = withBrowser
    ? (
        await createBrowserResource(
          async () => ({
            page: {
              renderHtml: async (html: string) => {
                rendered.push(html);
                return PNG;
              },
            },
            close: async () => undefined,
          }),
          { artifactsDir: dir },
        )
      ).resource
    : undefined;
  const resources = createFixedSessionResources(
    { subprocess: subprocess.resource, ...(browser ? { browser } : {}) },
    { API_TOKEN: sessionSecret },
  );
  return { exec: await createCliExecutor({} as never, resources), rendered, dir };
}

function raw(overrides: Partial<CliRunRaw>): CliRunRaw {
  return {
    command: "/usr/local/bin/ox",
    args: [],
    exitCode: 0,
    stdout: "",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    spawnFailed: false,
    spawnErrorCode: null,
    ordinal: 1,
    program: emptyProgramObservation(),
    ...overrides,
  };
}

describe("terminal screen naming", () => {
  it("names a screen by its program and subcommand words, never by ids or paths", () => {
    expect(terminalScreenName("/usr/local/bin/ox", ["import", "--status", "rec_1", "--json"])).toBe(
      "ox import",
    );
    expect(terminalScreenName("git", ["remote", "add", "origin", "https://x"])).toBe(
      "git remote add origin",
    );
    expect(terminalScreenName("/opt/tool", ["/tmp/a", "run"])).toBe("tool");
  });

  it("draws the prompt line verbatim, quoting only around whitespace, then stdout and stderr", () => {
    const screen = terminalScreenOf(
      raw({ args: ["query", "what's new"], stdout: "{}\n", stderr: "warning: slow\n" }),
    );
    expect(screen).toMatchObject({
      surface: "tui",
      command: "ox query",
      text: `$ ox query "what's new"\n{}\nwarning: slow`,
    });
  });

  it("refuses to cut an oversized output rather than drawing part of it", () => {
    expect(terminalScreenOf(raw({ stdout: "x".repeat(1024 * 1024 + 1) }))).toBeNull();
  });
});

describe("cli.run with screen", () => {
  it("draws the run, places it as a terminal page, and masks a session secret", async () => {
    const { exec, rendered, dir } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", `process.stdout.write('\\x1b]7501;state=done\\x07token ${SECRET}\\n')`],
        screen: true,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.evidence?.[0]).toMatchObject({ kind: "screenshot" });
    expect(outcome.evidence?.[0]?.path).toBe("screen/cli-001-tui.png");
    // The daemon pulls only what it lists; a capture it can't list never
    // leaves the session (it once wrote cli-screen/, which nothing listed).
    expect(listArtifacts(dir).map((artifact) => artifact.id)).toContain("screen/cli-001-tui.png");
    const page = subActionPageSchema.parse(outcome.subAction?.page);
    expect(page.surface).toBe("tui");
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).not.toContain(SECRET);
    // The status chip, from the program's own OSC 7501 report.
    expect(rendered[0]).toContain('class="status"');
    expect(rendered[0]).toContain(">done<");
  });

  it("runs without drawing when not asked", async () => {
    const { exec, rendered } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "console.log('hi')"] }),
      ctx(),
    );
    expect(outcome.evidence ?? []).toEqual([]);
    expect(rendered).toEqual([]);
  });

  it("still runs in a session with no browser, and says the screen was skipped", async () => {
    const { exec } = await build(false);
    const outcome = await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "console.log('hi')"], screen: true }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.diagnostics?.map((d) => d.code)).toContain("attest.cli.screen-skipped");
  });

  it("adds a program-status row naming the final state, with no free text", async () => {
    const { exec } = await build(false);
    const message = Buffer.from(`private ${SECRET}`).toString("base64");
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: [
          "-e",
          `process.stdout.write('\\x1b]7501;state=blocked:kind=auth:msg=${message}\\x07')`,
        ],
      }),
      ctx(),
    );
    const row = outcome.diagnostics?.find((d) => d.code === "attest.cli.program-status");
    expect(row?.message).toMatch(/reported status blocked \(auth\); 1 report/);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(JSON.stringify(row)).not.toContain("private");
  });
});

describe("what a drawn run never shows", () => {
  it("a session secret with a quote in it, passed as an argument", async () => {
    const secret = "amber'violet:cobalt9";
    const { exec, rendered } = await build(true, secret);
    await exec.execute(
      cliExecutor.actions.run({ command: NODE, args: ["-e", "0", secret], screen: true }),
      ctx(),
    );
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).not.toContain("violet:cobalt9");
  });

  it("a per-call credential the child prints", async () => {
    const value = "per-call-credential-7f3a9c";
    const { exec, rendered } = await build();
    await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "console.log(process.env.DEPLOY_TOKEN)"],
        env: { DEPLOY_TOKEN: value },
        screen: true,
      }),
      ctx(),
    );
    expect(rendered[0]).not.toContain(value);
  });

  it("the child's own OSC 7577 token", async () => {
    const { exec, rendered } = await build();
    const outcome = await exec.execute(
      cliExecutor.actions.run({
        command: NODE,
        args: ["-e", "console.log(process.env.OSC7577_TOKEN)"],
        screen: true,
      }),
      ctx(),
    );
    const token = (outcome.raw as CliRunRaw).stdout.trim();
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
    expect(rendered[0]).not.toContain(token);
  });
});

describe("the status chip", () => {
  it("draws state, kind and progress, and nothing when there is no status", () => {
    const redact = (text: string) => text;
    const blocked = prepareScreen(
      {
        surface: "tui",
        command: "x",
        text: "hi",
        columns: 80,
        rows: 5,
        rowLabel: null,
        status: { state: "blocked", kind: "permission", progress: null },
      },
      redact,
    );
    expect(blocked.document).toContain("blocked · permission");
    const working = prepareScreen(
      {
        surface: "tui",
        command: "x",
        text: "hi",
        columns: 80,
        rows: 5,
        rowLabel: null,
        status: { state: "working", progress: 40 },
      },
      redact,
    );
    expect(working.document).toContain("working · 40%");
    const plain = prepareScreen(
      { surface: "tui", command: "x", text: "hi", columns: 80, rows: 5, rowLabel: null },
      redact,
    );
    expect(plain.document).not.toContain('class="status"');
  });
});
