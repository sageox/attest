# Example: scorekeeper

The finished suite from [Getting started](../../docs/guides/getting-started.md): five Gherkin scenarios for a small scorekeeper page, run in real Chromium with deterministic clicks and DOM checks. No model key, no web server and no network.

| Piece | File |
|---|---|
| The app under test | [`app/index.html`](app/index.html), [`app/scorekeeper.js`](app/scorekeeper.js) |
| Scenarios | [`acceptance/features/scorekeeper.feature`](acceptance/features/scorekeeper.feature) |
| Step definitions | [`acceptance/business-actions/`](acceptance/business-actions/), [`acceptance/verifications/`](acceptance/verifications/) |
| Driver | [`acceptance/drivers/web/scorekeeper.ts`](acceptance/drivers/web/scorekeeper.ts) |
| App file | [`attest.server.ts`](attest.server.ts) |

## Run it

From the repo root of a fresh checkout:

```bash
pnpm install && pnpm build
node dist/cli.js compile --strict --app examples/scorekeeper
node dist/cli.js exec --app examples/scorekeeper --report
```

`attest exec` runs each scenario in Attest's Shuru backend, so it needs Shuru and the Attest base image. The page is staged into each session with `session.fixtures` and opened from a `file://` URL, so no server or network is involved.

## What to look at in the report

`--report` opens the run page when the run ends: five scenarios, each `passed`.

1. Open **Add two points in succession**.
2. Expand the second **Sam adds a point** step, then **Sub-actions**: the Chromium click, and a screenshot showing **2**.
3. Expand **Then Sam sees a score of 2**: its screenshot, with `#score` outlined, and the check that passed.

<details><summary>Watch it catch a bug</summary>

In `app/scorekeeper.js`, make **Add point** add `2` instead of `1`. Recompile first, because `session.fixtures` hashes the staged files into the compiled manifest:

```bash
node dist/cli.js compile --strict --app examples/scorekeeper
node dist/cli.js exec --app examples/scorekeeper --report
```

`exec` exits `4`. In **Add a point**, the click passed and the `Then` check failed: the screenshot shows `#score` at **2**, not **1**. Revert the change afterwards.

</details>
