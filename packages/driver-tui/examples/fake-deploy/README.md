# Example: fake deploy

A deploy tool with a full-screen TUI asks for approval, then deploys. The scenario approves it at the prompt and checks that it finished, by its OSC 7501 status and by its screen.

| Piece | File |
|---|---|
| The tool under test | [`app/fake-deploy.mjs`](app/fake-deploy.mjs) |
| Scenario | [`acceptance/features/deploy.feature`](acceptance/features/deploy.feature) |
| Driver | [`acceptance/drivers/terminal/deploy.ts`](acceptance/drivers/terminal/deploy.ts) |
| App file | [`attest.server.ts`](attest.server.ts) |

## Run it

From the package root (the app file imports `dist/`):

```bash
pnpm build
pnpm exec attest compile --app examples/fake-deploy
pnpm exec attest exec --app examples/fake-deploy
```

No network and no accounts. `attest exec` runs the session in Attest's Shuru backend, so it needs Shuru and the Attest base image.

It needs an Attest release with executor packages (sageox/sageox-attest#325): Attest stages this package into each session and starts a render-only browser for its screenshots, because the executor declares `browser: "render"`.

<details><summary>What you'll see</summary>

- Each `screen` step leaves a terminal screenshot with the program's OSC 7501 status as a chip.
- Inside the session VM, terminals run on `script(1)`. node-pty is optional, so it isn't staged there, and `resize` reports that it's unsupported.

</details>
