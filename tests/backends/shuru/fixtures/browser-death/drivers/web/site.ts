// The framework import is type-only so the transpiled bundle module loads on
// stock Node in the guest.
import type { VerbContext } from "../../../../../../../src/index.js";

export const verbs = {
  async open(ctx: VerbContext, body?: { url?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "goto",
      payload: { path: typeof body?.url === "string" ? body.url : "", timeoutMs: null },
    });
    return outcome.raw;
  },

  // Reads /proc directly: procps may not exist in the slim image. Returns the
  // kill count so the test can assert the death happened.
  async killBrowser(ctx: VerbContext): Promise<unknown> {
    const script =
      "const fs = require('fs');" +
      "let killed = 0;" +
      "for (const entry of fs.readdirSync('/proc')) {" +
      "  if (!/^\\d+$/.test(entry)) continue;" +
      // Never self-target: this node child's own cmdline contains the word 'chromium'.
      "  if (Number(entry) === process.pid) continue;" +
      "  let cmd = '';" +
      "  try { cmd = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8'); } catch { continue; }" +
      "  const argv0 = cmd.split('\\u0000')[0] || '';" +
      "  if (!argv0.includes('chromium')) continue;" +
      "  try { process.kill(Number(entry), 'SIGKILL'); killed += 1; } catch {}" +
      "}" +
      "process.stdout.write(JSON.stringify({ killed }));";
    const outcome = await ctx.dispatch({
      executor: "cli",
      kind: "run",
      payload: {
        command: "node",
        args: ["-e", script],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "kill-browser",
      },
    });
    const raw = outcome.raw as { stdout: string; exitCode: number };
    const parsed = JSON.parse(raw.stdout) as { killed: number };
    return { exitCode: raw.exitCode, killed: parsed.killed };
  },
};
