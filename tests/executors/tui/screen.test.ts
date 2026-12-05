// `screen` draws the terminal through Attest's own capturer, with the
// program's status as a chip and its OSC 7577 token masked.
import { afterEach, describe, expect, it } from "vitest";
import { tuiExecutor } from "../../../src/executors/tui/index.js";
import { BACKENDS, NODE, ctx, disposeAll, executor, fixture, skipUnlessLoads } from "./helpers.js";

afterEach(disposeAll);

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  it("a screen that fails to render is a warning, and the step still completes", async () => {
    const { exec } = await executor(backend, { browser: true, renderFails: true });
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("status.mjs")],
        until: { status: { state: "blocked" } },
      }),
      ctx(),
    );
    const drawn = await exec.execute(
      tuiExecutor.actions.screen({ handle: started.raw.handle as string }),
      ctx(),
    );
    expect(drawn.status).toBe("completed");
    expect(drawn.raw.captured).toBe(false);
    expect(drawn.diagnostics?.map((d) => d.severity)).toContain("warning");
    expect(drawn.subAction?.failureMessage).toBeUndefined();
  });

  it("draws the screen with the status chip and places it as a terminal page", async () => {
    const { exec, rendered, written } = await executor(backend, { browser: true });
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("status.mjs")],
        tag: "fake-deploy",
        until: { status: { state: "blocked" } },
      }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const drawn = await exec.execute(
      tuiExecutor.actions.screen({ handle, label: "Deploy asks for approval" }),
      ctx(),
    );
    expect(drawn.status).toBe("completed");
    expect(drawn.raw.captured).toBe(true);
    expect(drawn.raw.lines[0]).toBe("Deploy to production? [y/N]");
    expect(drawn.evidence).toEqual([
      {
        kind: "screenshot",
        path: "screen/tui-001-tui.png",
        label: "capture: Deploy asks for approval",
      },
    ]);
    expect(written).toEqual(["screen/tui-001-tui.png"]);
    expect(drawn.subAction?.page).toMatchObject({
      surface: "tui",
      route: "fake-deploy",
      title: "Deploy to production? [y/N]",
      viewport: { width: 80, height: 12 },
    });
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toContain('class="status"');
    expect(rendered[0]).toContain(">blocked · permission<");
    expect(rendered[0]).toContain("Deploy to production? [y/N]");
  });

  it("never draws the program's token, even where the terminal wrapped it", async () => {
    const { exec, rendered } = await executor(backend, { browser: true });
    // Raw bullets a wrapped token too, so the test supplies one it knows,
    // as long as a generated one.
    const token = "caller-token-7f3a9c1e5b2d8a4c-0e6b9d2f7a1c5";
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("token.mjs")],
        env: { OSC7577_TOKEN: token },
        // 30 columns: "token=" plus 43 characters wraps onto a second row.
        columns: 30,
        until: { status: { state: "idle" } },
      }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const pieces = [`token=${"•".repeat(24)}`, "•".repeat(19)];
    expect(started.raw.lines.slice(0, 2)).toEqual(pieces);

    const drawn = await exec.execute(tuiExecutor.actions.screen({ handle }), ctx());
    expect(drawn.raw.captured).toBe(true);
    expect(drawn.raw.lines.slice(0, 2)).toEqual(pieces);
    expect(rendered[0]).not.toContain(token.slice(0, 24));
    expect(rendered[0]).not.toContain(token.slice(24));
    expect(rendered[0]).toContain("•".repeat(19));
  });

  it("masks a session secret whole even when the program's token is part of it", async () => {
    const secret = "amber-quartz-violet";
    const { exec, rendered } = await executor(backend, {
      browser: true,
      env: { DEPLOY_KEY: secret },
    });
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("print-env.mjs"), "DEPLOY_KEY"],
        // Caller-chosen, and a substring of the approved secret.
        env: { OSC7577_TOKEN: "amber" },
        until: { text: { pattern: { source: "violet" } } },
      }),
      ctx(),
    );
    expect(started.raw.lines[0]).toBe(`DEPLOY_KEY=${secret}`);
    const drawn = await exec.execute(
      tuiExecutor.actions.screen({ handle: started.raw.handle as string }),
      ctx(),
    );
    expect(drawn.raw.captured).toBe(true);
    expect(rendered[0]).toContain("DEPLOY_KEY=");
    expect(rendered[0]).not.toContain("quartz-violet");
    expect(rendered[0]).not.toContain("amber");
    expect(JSON.stringify(drawn.subAction)).not.toContain("quartz");
  });

  it("completes without a picture, and says why, when the session has no browser", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("prompt.mjs")],
        until: { text: { pattern: { source: "Project" } } },
      }),
      ctx(),
    );
    const drawn = await exec.execute(
      tuiExecutor.actions.screen({ handle: started.raw.handle as string }),
      ctx(),
    );
    expect(drawn.status).toBe("completed");
    expect(drawn.raw.captured).toBe(false);
    expect(drawn.evidence).toBeUndefined();
    expect(drawn.diagnostics?.[0]).toMatchObject({
      severity: "warning",
      code: "tui.screen-skipped",
    });
  });
});
