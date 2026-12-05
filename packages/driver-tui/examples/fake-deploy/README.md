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
pnpm install
pnpm build                                     # @sageox/attest, which the attest bin runs
pnpm install                                   # links the attest bin, now that it is built
pnpm --filter @sageox/attest-driver-tui build  # the executor package each session stages
```

Then from this directory:

```bash
pnpm exec attest compile
pnpm exec attest exec
```

No network and no accounts. `attest exec` runs the session in Attest's Shuru backend, so it needs Shuru and the Attest base image.

It needs an Attest build with executor packages (sageox/attest#17): Attest stages this package into each session and starts a render-only browser for its screenshots, because the executor declares `browser: "render"`.

<details><summary>What you'll see</summary>

- Each `screen` step leaves a terminal screenshot with the program's OSC 7501 status as a chip.
- Inside the session VM, terminals run on `script(1)`. node-pty is optional, so it isn't staged there, and `resize` reports that it's unsupported.

</details>
