// Stopping and disposing kill the program's whole process group, and the
// executor never owns more live programs than its config allows.
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { tuiExecutor } from "../src/index.js";
import { BACKENDS, NODE, ctx, disposeAll, executor, fixture, skipUnlessLoads } from "./helpers.js";

afterEach(disposeAll);

/** Running, as opposed to gone or a zombie waiting to be reaped. */
function running(pid: number): boolean {
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    return state.trim() !== "" && !state.trim().startsWith("Z");
  } catch {
    // ps exits 1 when the pid does not exist.
    return false;
  }
}

const pids = /pids (\d+) (\d+)/;

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  async function startGroup(exec: Awaited<ReturnType<typeof executor>>["exec"], mode?: string) {
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("group.mjs"), ...(mode ? [mode] : [])],
        until: { text: { pattern: { source: pids.source } } },
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    const [leader, child] = (started.raw.match?.groups ?? []).map(Number) as [number, number];
    expect(running(leader) && running(child)).toBe(true);
    return { handle: started.raw.handle as string, leader, child };
  }

  it("stop ends the program and the child in its process group", async () => {
    const { exec } = await executor(backend);
    const { handle, leader, child } = await startGroup(exec);
    const stopped = await exec.execute(tuiExecutor.actions.stop({ handle }), ctx());
    expect(stopped.status).toBe("completed");
    expect(stopped.raw.exit).not.toBeNull();
    expect(running(leader)).toBe(false);
    expect(running(child)).toBe(false);
  });

  it("escalates to SIGKILL when the program ignores SIGTERM", async () => {
    const { exec } = await executor(backend);
    const { handle, leader, child } = await startGroup(exec, "ignore-term");
    const stopped = await exec.execute(tuiExecutor.actions.stop({ handle }), ctx());
    expect(stopped.status).toBe("completed");
    expect(stopped.raw.exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(running(leader)).toBe(false);
    expect(running(child)).toBe(false);
  });

  it("dispose kills every program it started, and is idempotent", async () => {
    const { exec } = await executor(backend);
    const first = await startGroup(exec);
    const second = await startGroup(exec);
    await exec.dispose?.();
    await exec.dispose?.();
    for (const pid of [first.leader, first.child, second.leader, second.child])
      expect(running(pid)).toBe(false);
    const late = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, args: ["-e", ""] }),
      ctx(),
    );
    expect(late.status).toBe("failed");
    expect(late.diagnostics?.[0]?.code).toBe("tui.disposed");
  });

  it("refuses a start past maxSessions, and allows one again after a stop", async () => {
    const { exec } = await executor(backend, { config: { maxSessions: 1 } });
    const { handle } = await startGroup(exec);
    const refused = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, args: ["-e", ""] }),
      ctx(),
    );
    expect(refused.status).toBe("failed");
    expect(refused.raw.handle).toBeNull();
    expect(refused.diagnostics?.[0]?.code).toBe("tui.session-limit");
    await exec.execute(tuiExecutor.actions.stop({ handle }), ctx());
    const again = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, args: [fixture("prompt.mjs")] }),
      ctx(),
    );
    expect(again.status).toBe("completed");
  });

  it("refuses a command that is not installed, by name, instead of starting a blank screen", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({ command: "definitely-not-installed-anywhere" }),
      ctx(),
    );
    expect(started.status).toBe("failed");
    expect(started.raw.handle).toBeNull();
    expect(started.diagnostics?.[0]?.code).toBe("tui.command-not-found");
  });

  it("refuses a missing working directory by name instead of as a missing command", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({ command: NODE, cwd: "/no/such/directory/anywhere" }),
      ctx(),
    );
    expect(started.status).toBe("failed");
    expect(started.diagnostics?.[0]?.code).toBe("tui.missing-cwd");
  });
});
