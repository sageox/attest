// A program's OSC 7577 token is a session secret from the moment it starts,
// as a `cli` child's is: a verb that returns what the screen showed has the
// token masked in its envelope, while the raw observation the driver read
// keeps it. Run through a real daemon, with the factory the session runtime
// supplies for a built-in.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tuiExecutor } from "../../../src/executors/tui/index.js";
import {
  type DaemonClient,
  type JsonObject,
  type VerbContext,
  createDaemonSession,
} from "../../../src/index.js";
import { makeManifest, makeModules } from "../../runtime/harness.js";
import { BACKENDS, NODE, fixture, skipUnlessLoads } from "./helpers.js";

const daemons: DaemonClient[] = [];
const dirs: string[] = [];
afterEach(async () => {
  // Disposing the daemon disposes the executor, which kills every program it started.
  for (const daemon of daemons.splice(0)) await daemon.dispose();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const tokenOf = (text: string) => /^token=(\S*)$/m.exec(text)?.[1];

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  it.each([
    ["generated", {}],
    ["caller-supplied", { OSC7577_TOKEN: "caller-token-7f3a9c1e5b2d8a4c" }],
  ])(
    "a %s token the program prints is masked in the envelope, and raw for the driver",
    async (_label, env: Record<string, string>) => {
      const dir = await mkdtemp(join(tmpdir(), "attest-tui-envelope-"));
      dirs.push(dir);
      let read = "";
      const daemon = await createDaemonSession({
        sessionId: "s-tui-token",
        // No factory injected: the daemon binds `tui` from its built-in table.
        manifest: makeManifest([{ id: "tui", runtime: tuiExecutor.runtime, config: { backend } }]),
        modules: makeModules(
          {},
          {
            surface: "terminal",
            module: "probe",
            verbs: {
              async printToken(ctx: VerbContext): Promise<JsonObject> {
                const started = await ctx.dispatch(
                  tuiExecutor.actions.start({
                    command: NODE,
                    args: [fixture("token.mjs")],
                    env,
                    until: { status: { state: "idle" } },
                  }),
                );
                read = started.raw.text;
                return { status: started.status, screen: started.raw.text };
              },
            },
          },
        ),
        artifactsDir: dir,
      });
      daemons.push(daemon);
      const envelope = await daemon.invoke({
        surface: "terminal",
        module: "probe",
        verb: "printToken",
      });
      expect(envelope.status).toBe("completed");
      const token = tokenOf(read);
      expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
      expect((envelope.data as JsonObject).status).toBe("completed");
      expect(tokenOf((envelope.data as JsonObject).screen as string)).toBe("<redacted-secret>");
      expect(JSON.stringify(envelope)).not.toContain(token);
    },
  );
});
