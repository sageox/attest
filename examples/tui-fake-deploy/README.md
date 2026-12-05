# Example: fake deploy

A deploy tool with a full-screen TUI asks for approval, then deploys. The scenario approves it at the prompt and checks that it finished, by its OSC 7501 status and by its screen.

| Piece | File |
|---|---|
| The tool under test | [`app/fake-deploy.mjs`](app/fake-deploy.mjs) |
| Scenario | [`acceptance/features/deploy.feature`](acceptance/features/deploy.feature) |
| Driver | [`acceptance/drivers/terminal/deploy.ts`](acceptance/drivers/terminal/deploy.ts) |
| App file | [`attest.server.ts`](attest.server.ts) |

## Run it

From the repo root of a fresh checkout:

```bash
pnpm install && pnpm build
node dist/cli.js compile --app examples/tui-fake-deploy
node dist/cli.js exec --app examples/tui-fake-deploy
```

No network and no accounts. `attest exec` runs the session in Attest's Shuru backend, so it needs Shuru and the Attest base image.

`tui` is a built-in executor, so nothing is installed or staged for it. It declares `browser: "render"`, so Attest starts a render-only browser for its screenshots.

<details><summary>What you'll see</summary>

- Each `screen` step leaves a terminal screenshot with the program's OSC 7501 status as a chip.
- Inside the session VM, terminals run on `script(1)`. node-pty is optional, so it isn't staged there, and `resize` reports that it's unsupported.

</details>
