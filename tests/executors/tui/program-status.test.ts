// What a program says about itself: OSC 7501 status (and the query that
// asks whether the terminal listens) and OSC 7577 resume declarations.
import { afterEach, describe, expect, it } from "vitest";
import { tuiExecutor } from "../../../src/executors/tui/index.js";
import { PROGRAM_STATUS_QUERY_REPLY } from "../../../src/executors/tui/screen-model.js";
import { BACKENDS, NODE, ctx, disposeAll, executor, fixture, skipUnlessLoads } from "./helpers.js";

afterEach(disposeAll);

describe("the OSC 7501 query reply", () => {
  it("is the rev 0.4 feature detection reply, byte for byte", () => {
    expect(PROGRAM_STATUS_QUERY_REPLY).toBe(
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
    );
  });
});

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  it("answers the OSC 7501 query before the device attributes, as the program checks", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("osc-query.mjs")],
        until: { text: { pattern: { source: "OSC7501 (\\w+)" } } },
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    expect(started.raw.match?.groups).toEqual(["OK"]);
    expect(started.raw.lines[0]).toBe(
      "OSC7501 OK states=idle,working,done,blocked,error kinds=permission,question,auth",
    );
    expect(started.raw.program.counts.queries).toBe(1);
  });

  it("waits for blocked/permission, then for done after it", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("status.mjs")],
        until: { status: { state: "blocked", kind: "permission" } },
      }),
      ctx(),
    );
    expect(started.status).toBe("completed");
    const blocked = started.raw.statusMatch;
    expect(blocked).toMatchObject({
      state: "blocked",
      kind: "permission",
      app: "fake-deploy",
      message: "Approve the deploy",
    });
    expect(started.raw.lines[0]).toBe("Deploy to production? [y/N]");
    const handle = started.raw.handle as string;

    // Level-triggered without `after`: the status already current satisfies it.
    const level = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, status: { state: "blocked" } }),
      ctx(),
    );
    expect(level.raw.statusMatch?.seq).toBe(blocked?.seq);
    // Edge-triggered with it: only a newer report does, and none comes.
    const edge = await exec.execute(
      tuiExecutor.actions.waitFor({
        handle,
        timeoutMs: 300,
        status: { state: "blocked", after: blocked?.seq as number },
      }),
      ctx(),
    );
    expect(edge.status).toBe("timeout");

    await exec.execute(tuiExecutor.actions.type({ handle, text: "y" }), ctx());
    const finished = await exec.execute(
      tuiExecutor.actions.waitFor({
        handle,
        status: { state: "done", after: blocked?.seq as number },
      }),
      ctx(),
    );
    expect(finished.status).toBe("completed");
    expect(finished.raw.statusMatch?.state).toBe("done");
    expect(finished.raw.statusMatch?.seq).toBeGreaterThan(blocked?.seq as number);
    expect(finished.raw.program.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(finished.raw.program.events[1]).toMatchObject({ state: "working", progress: 50 });
    expect(finished.raw.lines.slice(0, 3)).toEqual([
      "Deploy to production? [y/N] y",
      "Deploying...",
      "Deployed.",
    ]);
  });

  it("catches a report the reader's log evicted before anyone looked", async () => {
    const { exec } = await executor(backend);
    const started = await exec.execute(
      tuiExecutor.actions.start({
        command: NODE,
        args: [fixture("status.mjs")],
        until: { status: { state: "blocked" } },
      }),
      ctx(),
    );
    const handle = started.raw.handle as string;
    const after = started.raw.statusMatch?.seq as number;
    // Registered before the burst is even asked for.
    const waiting = exec.execute(
      tuiExecutor.actions.waitFor({ handle, status: { state: "done", after } }),
      ctx(),
    );
    await exec.execute(tuiExecutor.actions.type({ handle, text: "b" }), ctx());
    const finished = await waiting;
    expect(finished.status).toBe("completed");
    expect(finished.raw.statusMatch).toMatchObject({ state: "done", seq: after + 1 });
    // The proof the case happened: once the whole burst is in (it ends with
    // `idle`), `done` is no longer in the log.
    const settled = await exec.execute(
      tuiExecutor.actions.waitFor({ handle, status: { state: "idle", after: after + 1 } }),
      ctx(),
    );
    expect(settled.raw.program.counts.dropped).toBeGreaterThan(0);
    expect(settled.raw.program.events.some((event) => event.seq === after + 1)).toBe(false);
  });

  describe("OSC 7577 tokens", () => {
    const INHERITED = "inherited-host-terminal-token-0123456789";
    const previous = process.env.OSC7577_TOKEN;
    afterEach(() => {
      // Assigning undefined would set the string "undefined".
      if (previous === undefined) Reflect.deleteProperty(process.env, "OSC7577_TOKEN");
      else process.env.OSC7577_TOKEN = previous;
    });

    const tokenOf = (lines: readonly string[]) => /^token=(\S*)$/m.exec(lines.join("\n"))?.[1];

    it("gives each program its own token instead of the one the host inherited", async () => {
      process.env.OSC7577_TOKEN = INHERITED;
      const { exec } = await executor(backend);
      const tokens: (string | undefined)[] = [];
      for (let run = 0; run < 2; run += 1) {
        const started = await exec.execute(
          tuiExecutor.actions.start({
            command: NODE,
            args: [fixture("token.mjs"), INHERITED],
            until: { status: { state: "idle" } },
          }),
          ctx(),
        );
        expect(started.status).toBe("completed");
        tokens.push(tokenOf(started.raw.lines));
        // Signed with its own token: verified. Signed with the host's: refused.
        expect(started.raw.program.resume).toMatchObject({
          verified: true,
          argv: [NODE, "token.mjs"],
        });
        expect(started.raw.program.counts.rejected).toBe(1);
      }
      expect(tokens[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokens[1]).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokens[0]).not.toBe(tokens[1]);
      expect(tokens).not.toContain(INHERITED);
    });

    it("keeps a token the action passes, and gives none for an empty one", async () => {
      const { exec } = await executor(backend);
      const own = await exec.execute(
        tuiExecutor.actions.start({
          command: NODE,
          args: [fixture("token.mjs")],
          env: { OSC7577_TOKEN: "a-token-the-scenario-chose-on-purpose" },
          until: { status: { state: "idle" } },
        }),
        ctx(),
      );
      expect(tokenOf(own.raw.lines)).toBe("a-token-the-scenario-chose-on-purpose");
      expect(own.raw.program.resume?.verified).toBe(true);

      const none = await exec.execute(
        tuiExecutor.actions.start({
          command: NODE,
          args: [fixture("token.mjs")],
          env: { OSC7577_TOKEN: "" },
          until: { status: { state: "idle" } },
        }),
        ctx(),
      );
      expect(tokenOf(none.raw.lines)).toBe("");
      // Without a token nothing can be verified, so nothing is a resume command.
      expect(none.raw.program.resume).toBeNull();
    });
  });
});
