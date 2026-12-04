import type {
  CliStartAction,
  CliWaitForAction,
  CliWaitForExitAction,
  VerbContext,
  WebAction,
} from "@sageox/attest";

// Inline so the transported driver needs no guest-side fixture file or package.
const approvalServer = `
const http = require('node:http');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (!input.includes('\\n')) return;
  if (input.trim() !== 'begin') process.exit(2);
  process.stdin.destroy();
  const server = http.createServer((req, res) => {
    if (req.url === '/approve' && req.method === 'POST') {
      res.setHeader('connection', 'close');
      res.end('Approved');
      console.log('Approval confirmed');
      server.close(() => { process.exitCode = 0; });
      server.closeIdleConnections();
    } else {
      res.setHeader('content-type','text/html');
      res.end('<form method="post" action="/approve"><button>Approve</button></form>');
    }
  });
  server.listen(0, '127.0.0.1', () => console.log('Approve at http://127.0.0.1:' + server.address().port + '/?flow=fixture'));
});
`;
function handle(ctx: VerbContext): string {
  const value = ctx.state.get("approvalHandle");
  if (typeof value !== "string") throw new Error("Start approval first");
  return value;
}
export const verbs = {
  async start(ctx: VerbContext): Promise<{ url: string }> {
    const action: CliStartAction = {
      executor: "cli",
      kind: "start",
      payload: {
        command: "node",
        args: ["-e", approvalServer],
        stdin: "begin\n",
        tag: "approval",
        until: { pattern: { source: "Approve at (http://\\S+)" } },
      },
    };
    const result = await ctx.dispatch(action);
    if (result.status !== "completed" || !result.raw.handle || !result.raw.match?.groups[0])
      throw new Error("Approval CLI did not provide its URL");
    ctx.state.set("approvalHandle", result.raw.handle);
    ctx.state.set("approvalCursor", result.raw.match.cursor);
    return { url: result.raw.match.groups[0] };
  },
  async approve(
    ctx: VerbContext,
    body?: { url?: string; fail?: boolean },
  ): Promise<{ approved: boolean }> {
    if (body?.fail) throw new Error("Synthetic browser failure before approval");
    if (!body?.url) throw new Error("Approval URL is required");
    const goto: WebAction = {
      executor: "web",
      kind: "goto",
      payload: { path: body.url, timeoutMs: null, label: "Open approval" },
    };
    if ((await ctx.dispatch(goto)).status !== "completed")
      throw new Error("Approval page did not open");
    const click: WebAction = {
      executor: "web",
      kind: "act",
      payload: {
        instruction: "Click the Approve button",
        variables: null,
        timeoutMs: null,
        label: "Approve",
      },
    };
    const result = await ctx.dispatch(click);
    if (result.status !== "completed" || !result.raw.success)
      throw new Error("Browser approval failed");
    return { approved: true };
  },
  async finish(ctx: VerbContext): Promise<{ exitCode: number | null; confirmed: boolean }> {
    const cursor = ctx.state.get("approvalCursor");
    const wait: CliWaitForAction = {
      executor: "cli",
      kind: "waitFor",
      payload: {
        handle: handle(ctx),
        pattern: { source: "Approval confirmed" },
        ...(typeof cursor === "string" ? { after: cursor } : {}),
      },
    };
    if ((await ctx.dispatch(wait)).status !== "completed")
      throw new Error("CLI confirmation missing");
    const exit: CliWaitForExitAction = {
      executor: "cli",
      kind: "waitForExit",
      payload: { handle: handle(ctx) },
    };
    const result = await ctx.dispatch(exit);
    if (result.status !== "completed" || !result.raw.completion)
      throw new Error("CLI completion missing");
    return { exitCode: result.raw.completion.exitCode, confirmed: true };
  },
};
