// The executor's registration and wire contract: what the host-side
// constructors accept, and what the session factory does with input a
// driver wrote by hand.
import { describe, expect, it } from "vitest";
import {
  type TuiAction,
  createTuiExecutor,
  tuiConfigSchema,
  tuiExecutor,
} from "../../../src/executors/tui/index.js";
import { runtimeProvidedFactory } from "../../../src/runtime/runtime-executors.js";
import { ctx, fakeResources } from "./helpers.js";

describe("tuiExecutor", () => {
  it("is registered under id tui and supplied by the session runtime, as a built-in", () => {
    expect(tuiExecutor.id).toBe("tui");
    expect(tuiExecutor.runtime).toEqual({
      module: "@sageox/attest",
      exportName: "createTuiExecutor",
    });
    // The daemon binds a built-in from its own table, never by importing a package.
    expect(runtimeProvidedFactory(tuiExecutor.runtime)).toBe(createTuiExecutor);
    expect(tuiExecutor.evidence).toEqual({ after: [] });
    expect(tuiExecutor.defaults).toEqual({
      defaultColumns: 100,
      defaultRows: 30,
      defaultTimeoutMs: 30_000,
      maxSessions: 4,
      backend: "auto",
    });
  });

  it("builds plain JSON actions and refuses input the executor would refuse", () => {
    const start = tuiExecutor.actions.start({
      command: "claude",
      until: { status: { state: "idle" } },
    });
    expect(JSON.parse(JSON.stringify(start))).toEqual({
      executor: "tui",
      kind: "start",
      payload: { command: "claude", until: { status: { state: "idle" } } },
    });
    const refusals: (() => unknown)[] = [
      // Two waits at once.
      () =>
        tuiExecutor.actions.waitFor({
          handle: "tui-1",
          stable: { ms: 10 },
          status: { state: "idle" },
        } as never),
      // A stateful RegExp flag.
      () =>
        tuiExecutor.actions.waitFor({
          handle: "tui-1",
          text: { pattern: { source: "x", flags: "g" } },
        }),
      () => tuiExecutor.actions.press({ handle: "tui-1", keys: ["Ctrl+1" as never] }),
      () => tuiExecutor.actions.resize({ handle: "tui-1", columns: 0, rows: 10 }),
      () => tuiExecutor.actions.start({ command: "x", extra: true } as never),
    ];
    for (const refuse of refusals) expect(refuse).toThrow();
  });

  it("rejects an invalid config before any session starts", () => {
    expect(() => tuiConfigSchema.parse({ backend: "tmux" })).toThrow();
    expect(() => createTuiExecutor({ maxSessions: 0 } as never, fakeResources().resources)).toThrow(
      /tui executor config is invalid/,
    );
  });

  it("fails a hand-written invalid payload as an outcome, never a throw", async () => {
    const exec = await createTuiExecutor(tuiConfigSchema.parse({}), fakeResources().resources);
    const outcome = await exec.execute(
      {
        executor: "tui",
        kind: "press",
        payload: { handle: "tui-1", keys: ["Hyper"] },
      } as unknown as TuiAction,
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toMatchObject({ handle: null, lines: [], exit: null });
    expect(outcome.diagnostics?.[0]?.code).toBe("tui.invalid-payload");
    const unknown = await exec.execute(
      tuiExecutor.actions.type({ handle: "tui-404", text: "hello" }),
      ctx(),
    );
    expect(unknown.status).toBe("failed");
    expect(unknown.diagnostics?.[0]?.code).toBe("tui.unknown-handle");
    await exec.dispose?.();
  });
});

describe("terminal backend selection", () => {
  it("treats a missing node-pty as expected, and an installed but broken one as news", async () => {
    const { nodePtyIsAbsent } = await import("../../../src/executors/tui/pty/load.js");
    const missing = Object.assign(
      new Error("Cannot find package 'node-pty' imported from /x/dist/pty/node-pty.js"),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    const otherMissing = Object.assign(new Error("Cannot find package 'zod' imported from /x"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(nodePtyIsAbsent(missing)).toBe(true);
    expect(nodePtyIsAbsent(otherMissing)).toBe(false);
    expect(nodePtyIsAbsent(new Error("dlopen: invalid ELF header"))).toBe(false);
  });
});
