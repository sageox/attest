// Driving a program through a real pseudo-terminal: keystrokes in, the
// screen as xterm parsed it out. Every case runs on both backends.
import { afterEach, describe, expect, it } from "vitest";
import { tuiExecutor } from "../../../src/executors/tui/index.js";
import { BACKENDS, NODE, ctx, disposeAll, executor, fixture, skipUnlessLoads } from "./helpers.js";

const text = (source: string, flags?: string) => ({
  text: { pattern: flags === undefined ? { source } : { source, flags } },
});

afterEach(disposeAll);

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  it("types into a prompt, edits with Backspace and submits with Enter", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("prompt.mjs")],
        until: text("Project name:"),
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    const handle = started.raw.handle as string;

    await exec.execute(tuiExecutor.actions.type({ handle, text: "demx" }), ctx());
    await exec.execute(tuiExecutor.actions.press({ handle, keys: ["Backspace"] }), ctx());
    await exec.execute(tuiExecutor.actions.type({ handle, text: "o" }), ctx());
    const edited = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("^Project name: (\\w+)o$", "m") }),
      ctx(),
    );
    expect(edited.status).toBe("completed");
    expect(edited.raw.match).toEqual({ text: "Project name: demo", groups: ["dem"] });

    await exec.execute(tuiExecutor.actions.press({ handle, keys: ["Enter"] }), ctx());
    const created = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("Created demo") }),
      ctx(),
    );
    expect(created.status).toBe("completed");
    expect(created.raw.lines.slice(0, 2)).toEqual(["Project name: demo", "Created demo"]);
  });

  it("sends each named key as xterm does, honoring application cursor mode", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("keys.mjs")],
        until: text("read:"),
      }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    await exec.execute(
      tuiExecutor.actions.press({
        handle,
        keys: [
          "Up",
          "Down",
          "Right",
          "Left",
          "Home",
          "End",
          "PageUp",
          "PageDown",
          "Tab",
          "Escape",
          "Space",
          "Ctrl+a",
          "Ctrl+z",
          "Enter",
          "Backspace",
        ],
      }),
      ctx(),
    );
    const normal = [
      "1b5b41",
      "1b5b42",
      "1b5b43",
      "1b5b44",
      "1b5b48",
      "1b5b46",
      "1b5b357e",
      "1b5b367e",
      "09",
      "1b",
      "20",
      "01",
      "1a",
      "0d",
      "7f",
    ].join("");
    const read = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text(`^read: ${normal}$`, "m") }),
      ctx(),
    );
    expect(read.status).toBe("completed");

    // The program switches to application cursor mode; Up and Home follow it.
    await exec.execute(tuiExecutor.actions.type({ handle, text: "m" }), ctx());
    await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("application cursor") }),
      ctx(),
    );
    await exec.execute(tuiExecutor.actions.press({ handle, keys: ["Up", "Home"] }), ctx());
    const application = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("^read: 1b4f411b4f48$", "m") }),
      ctx(),
    );
    expect(application.status).toBe("completed");
  });

  it("reads a full-screen redraw back cell for cell, with the cursor where it was left", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("redraw.mjs")],
        columns: 40,
        rows: 8,
        until: { status: { state: "idle" } },
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    expect(started.raw.lines).toEqual([
      "",
      "  Status: running",
      "",
      "  [x] build",
      "  [x] tests",
      "",
      "Press q to quit",
      "",
    ]);
    expect(started.raw.cursor).toEqual({ row: 6, col: 15 });
    expect(started.raw.columns).toBe(40);
    expect(started.raw.rows).toBe(8);

    // Leaving the alternate screen restores the main one, which held nothing.
    const handle = started.raw.handle as string;
    await exec.execute(tuiExecutor.actions.type({ handle, text: "q" }), ctx());
    const after = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("bye from the main screen") }),
      ctx(),
    );
    expect(after.raw.lines[0]).toBe("bye from the main screen");
    expect(after.raw.lines.slice(1).every((line) => line === "")).toBe(true);
  });

  it("reports the window title the program set last", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("title.mjs")],
        until: { status: { state: "done" } },
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    expect(started.raw.title).toBe("Deploy finished");
  });

  it("waits for the screen to stop changing, not merely for a pause in a fast redraw", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, args: [fixture("animate.mjs")] }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const stable = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, stable: { ms: 750 } }),
      ctx(),
    );
    expect(stable.status).toBe("completed");
    expect(stable.raw.lines[0]).toBe("DONE");
  });

  it("fails a wait whose program exits first, naming what it waited for", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: ["-e", "process.stdout.write('bye\\r\\n'); process.exit(3)"],
      }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const waited = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("never printed") }),
      ctx(),
    );
    expect(waited.status).toBe("failed");
    expect(waited.raw.exit).toEqual({ code: 3, signal: null });
    expect(waited.raw.lines[0]).toBe("bye");
    expect(waited.diagnostics?.[0]?.code).toBe("tui.exited-before-wait");
    expect(waited.diagnostics?.[0]?.message).toContain("/never printed/");
  });

  it("times out a wait on a live program and leaves it running", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, args: [fixture("prompt.mjs")], until: text(":") }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const waited = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, timeoutMs: 300, ...text("never printed") }),
      ctx(),
    );
    expect(waited.status).toBe("timeout");
    expect(waited.diagnostics?.[0]?.code).toBe("tui.wait-timeout");
    expect(waited.raw.exit).toBeNull();
    expect(waited.raw.lines[0]).toBe("Project name:");
  });

  it(backend === "node-pty"
    ? "resizes the running terminal, and the program redraws for the new size"
    : "refuses to resize, saying which backend can", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("resize.mjs")],
        columns: 50,
        rows: 10,
        until: text("size=50x10"),
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    const handle = started.raw.handle as string;
    const resized = await exec.execute(
      tuiExecutor.actions.resize({ handle, columns: 70, rows: 20 }),
      ctx(),
    );
    if (backend === "script") {
      expect(resized.status).toBe("failed");
      expect(resized.diagnostics?.[0]?.code).toBe("tui.resize-unsupported");
      expect(resized.raw.columns).toBe(50);
      return;
    }
    expect(resized.status).toBe("completed");
    const redrawn = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, ...text("size=70x20") }),
      ctx(),
    );
    expect(redrawn.status).toBe("completed");
    expect([redrawn.raw.columns, redrawn.raw.rows]).toEqual([70, 20]);
  });
});
