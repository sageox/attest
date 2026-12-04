// Starts a second, throwaway Chromium through the built-in cli executor because
// the answer lives in the warning page's own source, which no web action
// returns. Both browsers read the same managed policy directory at startup.
// The framework import is type-only so the transpiled module loads on stock
// Node in the guest.
import type { VerbContext } from "../../../../../../../src/index.js";

// Runs under `node -e` in the guest. The warning page is read over the DevTools
// protocol, not with `--dump-dom`: since Chromium 156 a headless `--dump-dom`
// of a page whose load failed prints nothing, so it can no longer see the
// warning. Port 0 plus the DevToolsActivePort file avoids colliding with the
// session browser's own debugging port.
const PROBE = `
const { spawn } = require('child_process');
const { readFileSync } = require('fs');
const profile = '/tmp/attest-interstitial-probe';
const chromium = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-setuid-sandbox',
  '--disable-dev-shm-usage', '--user-data-dir=' + profile, '--remote-debugging-port=0', 'about:blank'],
  { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  let dom = '';
  try {
    let port;
    for (let i = 0; i < 100 && port === undefined; i++) {
      try { port = readFileSync(profile + '/DevToolsActivePort', 'utf8').split('\\n')[0]; } catch { await sleep(100); }
    }
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
    const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); };
    const send = (method, params) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    await send('Page.navigate', { url: process.argv[1] });
    for (let i = 0; i < 80 && !/ERR_[A-Z_]+/.test(dom); i++) {
      await sleep(100);
      const got = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
      dom = String(got.result?.result?.value ?? '');
    }
  } catch {}
  chromium.kill('SIGKILL');
  const overridable = /"overridable":(true|false)/.exec(dom);
  const code = /ERR_[A-Z_]+/.exec(dom);
  process.stdout.write(JSON.stringify({
    overridable: overridable ? overridable[1] === 'true' : null,
    code: code ? code[0] : null,
    proceedLink: dom.includes('id="proceed-link"') }));
  process.exit(0);
})();
`;

export const verbs = {
  async certificateWarning(ctx: VerbContext, body?: { url?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "cli",
      kind: "run",
      payload: {
        command: "node",
        args: ["-e", PROBE, typeof body?.url === "string" ? body.url : ""],
        cwd: null,
        stdin: null,
        timeoutMs: 60_000,
        tag: "certificate-warning",
      },
    });
    const raw = outcome.raw as { stdout: string };
    return JSON.parse(raw.stdout);
  },
};
