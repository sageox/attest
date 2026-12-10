# Examples

Runnable Attest suites. Each folder is a complete project with its own `attest.server.ts`, run from a checkout of this repository.

| Example | What it shows | Needs beyond Shuru |
|---|---|---|
| [`scorekeeper`](scorekeeper/) | Five browser scenarios against a static page, with deterministic clicks and DOM checks in real Chromium. The finished [Getting started](../docs/guides/getting-started.md) suite | Nothing: no model key, no server, no network |
| [`tui-fake-deploy`](tui-fake-deploy/) | A full-screen terminal tool approved at its prompt, checked by the program's own OSC 7501 status and by terminal screenshots | Nothing: no network, no accounts |
| [`tui-claude-code`](tui-claude-code/) | Claude Code asked a question in its terminal UI, waited on by its own status until it answers | `ANTHROPIC_API_KEY`, and a session image with `claude` installed. Not run in CI |

## Run one

From the repository root, with `<name>` one of the folders above:

```bash
pnpm install && pnpm build
node dist/cli.js compile --strict --app examples/<name>
node dist/cli.js exec --app examples/<name> --report
```

- **Every example runs in Shuru microVMs.** It needs a [supported host](../docs/guides/platforms.md), Shuru, and the `attest-base` image: `scripts/attest-base/build.sh`, once per machine ([setup](../docs/guides/getting-started.md#1-create-the-project-and-the-scorekeeper-app)).
- **`--report` opens the HTML report** when the run ends. Each example's README says what to look for.
- **`node dist/cli.js` is this checkout's CLI.** In your own project, run `npx --no-install attest` instead.
