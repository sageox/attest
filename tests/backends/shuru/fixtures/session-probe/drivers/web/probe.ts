// Every verb dispatches to the built-in `cli` executor (ADR-004 D10), so this
// bundle carries a driver and nothing else. The framework import is type-only,
// so the transpiled module is dependency-free.
import type { VerbContext } from "../../../../../../../src/index.js";

async function run(
  ctx: VerbContext,
  command: string,
  args: string[],
  tag: string,
  stdin: string | null = null,
): Promise<{ stdout: string; exitCode: number }> {
  const outcome = await ctx.dispatch({
    executor: "cli",
    kind: "run",
    payload: { command, args, cwd: null, stdin, timeoutMs: null, tag },
  });
  const raw = outcome.raw as { stdout: string; exitCode: number };
  return { stdout: raw.stdout, exitCode: raw.exitCode };
}

export const verbs = {
  async listFiles(ctx: VerbContext, body?: { dir?: string }): Promise<{ entries: string[] }> {
    const dir = typeof body?.dir === "string" ? body.dir : "/attest/bundle";
    const { stdout } = await run(ctx, "find", [dir, "-type", "f"], "bundle-listing");
    return { entries: stdout.split("\n").filter((line) => line !== "") };
  },

  /**
   * Names only, never values. The needle rides on stdin, never in argv: the
   * built-in `cli` executor copies `args` into its `attest.cli.command-result`
   * diagnostic, which is persisted into run-report.json.
   */
  async envSearch(ctx: VerbContext, body?: { needle?: string }): Promise<{ names: string[] }> {
    const needle = typeof body?.needle === "string" ? body.needle : "";
    const script =
      "const n = require('fs').readFileSync(0, 'utf8');" +
      "process.stdout.write(JSON.stringify(Object.keys(process.env)" +
      ".filter((k) => n !== '' && String(process.env[k]).includes(n))));";
    const { stdout } = await run(ctx, "node", ["-e", script], "env-search", needle);
    return { names: JSON.parse(stdout) as string[] };
  },

  /** The shape of the value, never the value itself. */
  async secretShape(
    ctx: VerbContext,
    body?: { name?: string },
  ): Promise<{ present: boolean; placeholder: boolean; length: number }> {
    const name = typeof body?.name === "string" ? body.name : "";
    const script =
      "const v = process.env[process.argv[1]] ?? '';" +
      "process.stdout.write(JSON.stringify({" +
      "present: v.length > 0, placeholder: /^shuru_tok_/.test(v), length: v.length }));";
    const { stdout } = await run(ctx, "node", ["-e", script, name], "secret-shape");
    return JSON.parse(stdout) as { present: boolean; placeholder: boolean; length: number };
  },

  /**
   * Emits onto the child's stdout so the marker lands in this invocation's
   * captured subproc log. Synthetic, never a secret.
   */
  async echoMark(
    ctx: VerbContext,
    body?: { scenario?: string; persona?: string },
  ): Promise<{ exitCode: number }> {
    const scenario = typeof body?.scenario === "string" ? body.scenario : "";
    const persona = typeof body?.persona === "string" ? body.persona : "";
    const { exitCode } = await run(
      ctx,
      "node",
      [
        "-e",
        "process.stdout.write('evsep:' + process.argv[1] + ':' + process.argv[2] + '\\n');",
        scenario,
        persona,
      ],
      "echo-mark",
    );
    return { exitCode };
  },
};
