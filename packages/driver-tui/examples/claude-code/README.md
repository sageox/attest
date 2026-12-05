# Example: Claude Code

Opens Claude Code, asks it a question and waits for the answer, by Claude Code's own OSC 7501 status: `idle` at the prompt, `working` while it answers, `idle` again after.

Not run in CI: it needs a real model and a real account.

## What it needs

| Need | Why |
|---|---|
| `claude` on the session's PATH, v2.1.295 or later | Earlier versions send no status; the driver then falls back to waiting for a still screen |
| `ANTHROPIC_API_KEY` in your environment | Approved as a session secret in `attest.server.ts` |
| Network to `api.anthropic.com` | The only host the session allows |
| A session image with Node and `claude` installed | Attest's base image has Node but not Claude Code |

## Run it

Like the fake deploy, `attest exec` cannot load this package into a session yet; see the [package README](../../README.md#status).

From the package root (the app file imports `dist/`):

```bash
pnpm build
pnpm exec attest compile --app examples/claude-code
pnpm exec attest exec --app examples/claude-code
```

<details><summary>How the driver handles first run</summary>

A fresh session asks whether to trust the folder before showing the prompt. If no status arrives in 30 s, the driver waits for the screen to settle, accepts that dialog with Enter when it sees it, and tries again.

</details>
