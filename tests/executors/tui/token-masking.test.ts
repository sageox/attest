// A program's OSC 7577 token is a session secret from the moment it starts,
// as a `cli` child's is: a verb that returns what the screen showed has the
// token masked in its envelope, while the raw observation the driver read
// keeps it. Where the terminal wraps a secret across rows, the executor
// bullets it before the driver sees it: the envelope's redactor never joins
// short rows back together. Run through a real daemon, with the factory the
// session runtime supplies for a built-in.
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

/** Every string in `value`, whitespace removed and run together: a value cut across rows reads whole. */
const squashed = (value: unknown): string => {
  if (typeof value === "string") return value.replace(/\s+/g, "");
  if (value === null || typeof value !== "object") return "";
  return Object.values(value).map(squashed).join("");
};

// An approved secret, long enough that `DEPLOY_KEY=` plus it wraps at 30 columns.
const SECRET = "amber-quartz-violet-copper-sunset-north";
// Generated tokens are 43 characters too; a caller-supplied one is the same
// session token to the executor, and one the test can know.
const WRAPPED_TOKEN = "caller-token-7f3a9c1e5b2d8a4c-0e6b9d2f7a1c5";

type Verb = (ctx: VerbContext) => Promise<JsonObject>;

async function daemonFor(backend: string, verb: Verb): Promise<DaemonClient> {
  const dir = await mkdtemp(join(tmpdir(), "attest-tui-envelope-"));
  dirs.push(dir);
  const daemon = await createDaemonSession({
    sessionId: "s-tui-token",
    // No factory injected: the daemon binds `tui` from its built-in table.
    manifest: makeManifest([{ id: "tui", runtime: tuiExecutor.runtime, config: { backend } }]),
    modules: makeModules({}, { surface: "terminal", module: "probe", verbs: { verb } }),
    artifactsDir: dir,
    secretNames: ["DEPLOY_KEY"],
    resolveSecret: (name) => (name === "DEPLOY_KEY" ? SECRET : undefined),
  });
  daemons.push(daemon);
  return daemon;
}

const invoke = (daemon: DaemonClient) =>
  daemon.invoke({ surface: "terminal", module: "probe", verb: "verb" });

describe.each(BACKENDS)("%s backend", (backend) => {
  skipUnlessLoads(backend);
  it.each([
    ["generated", {}],
    ["caller-supplied", { OSC7577_TOKEN: "caller-token-7f3a9c1e5b2d8a4c" }],
  ])(
    "a %s token the program prints is masked in the envelope, and raw for the driver",
    async (_label, env: Record<string, string>) => {
      let read = "";
      const daemon = await daemonFor(backend, async (ctx) => {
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
      });
      const envelope = await invoke(daemon);
      expect(envelope.status).toBe("completed");
      const token = tokenOf(read);
      expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
      expect((envelope.data as JsonObject).status).toBe("completed");
      expect(tokenOf((envelope.data as JsonObject).screen as string)).toBe("<redacted-secret>");
      expect(JSON.stringify(envelope)).not.toContain(token);
    },
  );

  it("a token the terminal wraps reaches neither the driver nor the envelope in pieces", async () => {
    const daemon = await daemonFor(backend, async (ctx) => {
      const started = await ctx.dispatch(
        tuiExecutor.actions.start({
          command: NODE,
          args: [fixture("token.mjs")],
          env: { OSC7577_TOKEN: WRAPPED_TOKEN },
          // "token=" plus 43 characters: 24 on the first row, 19 on the second.
          columns: 30,
          until: { status: { state: "idle" } },
        }),
      );
      // Each piece in its own group: no single string here holds the token.
      const waited = await ctx.dispatch(
        tuiExecutor.actions.waitFor({
          handle: started.raw.handle as string,
          text: { pattern: { source: "token=(\\S+)\\n(\\S+)" } },
        }),
      );
      return { started: started.raw, waited: waited.raw } as unknown as JsonObject;
    });
    const envelope = await invoke(daemon);
    expect(envelope.status).toBe("completed");
    expect(squashed(envelope.data)).not.toContain(WRAPPED_TOKEN);
    const waited = (envelope.data as JsonObject).waited as JsonObject;
    expect((waited.lines as string[]).slice(0, 2)).toEqual([
      `token=${"•".repeat(24)}`,
      "•".repeat(19),
    ]);
    expect(waited.match).toEqual({
      text: `token=${"•".repeat(24)}\n${"•".repeat(19)}`,
      groups: ["•".repeat(24), "•".repeat(19)],
    });
  });

  it("an approved secret the terminal wraps reaches neither the driver nor the envelope in pieces", async () => {
    const daemon = await daemonFor(backend, async (ctx) => {
      const started = await ctx.dispatch(
        tuiExecutor.actions.start({
          command: NODE,
          args: [fixture("print-env.mjs"), "DEPLOY_KEY"],
          // "DEPLOY_KEY=" plus 39 characters: 19 on the first row, 20 on the second.
          columns: 30,
          until: { text: { pattern: { source: "north$", flags: "m" } } },
        }),
      );
      return started.raw as unknown as JsonObject;
    });
    const envelope = await invoke(daemon);
    expect(envelope.status).toBe("completed");
    expect(squashed(envelope.data)).not.toContain(SECRET);
    const data = envelope.data as JsonObject;
    expect((data.lines as string[]).slice(0, 2)).toEqual([
      `DEPLOY_KEY=${"•".repeat(19)}`,
      "•".repeat(20),
    ]);
    // The pattern matched a piece of the secret, so the match is masked too.
    expect(data.match).toEqual({ text: "•".repeat(5), groups: [] });
  });

  it("an approved secret the screen holds whole is left to the envelope's redactor", async () => {
    let read = "";
    const daemon = await daemonFor(backend, async (ctx) => {
      const started = await ctx.dispatch(
        tuiExecutor.actions.start({
          command: NODE,
          args: [fixture("print-env.mjs"), "DEPLOY_KEY"],
          until: { text: { pattern: { source: "north$", flags: "m" } } },
        }),
      );
      read = started.raw.lines[0] ?? "";
      return { line: read };
    });
    const envelope = await invoke(daemon);
    expect(envelope.status).toBe("completed");
    expect(read).toBe(`DEPLOY_KEY=${SECRET}`);
    expect((envelope.data as JsonObject).line).toBe("DEPLOY_KEY=<redacted-secret>");
  });
});
