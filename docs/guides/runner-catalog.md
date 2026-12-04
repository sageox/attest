# Executor catalog

An [executor](glossary.md#executor) is the plug-in a driver verb dispatches to: a browser, a subprocess, an HTTP client, or one you wrote. This page is the directory: what ships with Attest today, and where to list what you build. To write one, read [Writing custom executors](writing-runners.md).

**We'd love more executors here.** If you've written one — for a message queue, a mobile driver, an internal RPC client, a piece of lab hardware — it's probably useful to someone else too.

## Built-in executors

Ship with `@sageox/attest`; register them like any other executor.

| Executor | Executor id | What it drives | Guides |
|---|---|---|---|
| [Web](../../src/executors/web.ts) | `web` | A real Chromium inside the session: navigation, instruction-based `act` and `extract`, and deterministic `click`, `fill`, `press`, `waitFor`, `waitForURL`, `setInputFiles` and `inspect`. `--dry-run` simulates `goto`, `act`, `extract` and `waitFor`; the others need a real browser. | [Web actions](web-actions.md), [web guarantees](web-guarantees.md) |
| [CLI](../../src/executors/cli.ts) | `cli` | Subprocess commands, with secrets redacted from the recorded transcript. `run` waits for a command to end; `start`, `waitFor`, `write`, `waitForExit` and `stop` handle one that keeps running. | [Run a single command](../../README.md#how-a-sentence-becomes-a-test) · [CLI commands that keep running](live-cli-processes.md) |
| [REST API](../../src/executors/rest.ts) | `rest-api` | HTTP calls over `fetch`, with a recorded [request ladder](glossary.md#request-ladder). | [Named credential scopes](rest-targets.md), [session files as bodies](rest-file-bodies.md), [binary bodies](rest-binary-bodies.md), [browser sign-in for REST](browser-authenticated-rest.md) |
| [Screen](../../src/executors/screen.ts) | `screen` | Email and terminal captures rendered to screenshots, for steps that have no browser page of their own. | [Screens a browser does not show](rendered-screens.md) |
| [Semantic judgment](../../src/executors/judge.ts) | `judge` | Text comparison by a language model: a validated 0–10 score, a threshold you choose, and measured usage. No browser. | [Semantic judgment](semantic-judgment.md) |

## Community executors

None yet — be the first. Built an executor? Open a PR adding it here (name, handle, and a link to its repo or package) — no gate beyond the normal [CONTRIBUTING](../../CONTRIBUTING.md) process. If it's broadly useful and you'd rather it ship as a built-in, open an issue to discuss.
