# Executor catalog

An [executor](glossary.md#executor) is the plug-in a driver verb dispatches to: a browser, a subprocess, an HTTP client, or one you wrote.

This page is the directory: what ships with Attest today, and where to list what you build. To write one, read [Writing custom executors](writing-runners.md).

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
| [Terminal](../../src/executors/tui/index.ts) | `tui` | Interactive terminal programs in a real PTY: keystrokes in, the program's OSC 7501 status read (its feature query answered), and the screen drawn as a screenshot. `script(1)` everywhere, including the session VM; the optional `node-pty` peer adds `resize` where it loads. | [Terminal programs](terminal-programs.md) |
| [Hyprland](../../src/executors/hyprland/index.ts) | `hyprland` | A Hyprland desktop from inside its own session: key chords, typed text, clicks, the compositor's state, and screenshots. Imported from `@sageox/attest/executors/hyprland`, not from the package root. | [Hyprland desktops](hyprland-desktops.md) |

**Built in or a package?** Generic surfaces (web, CLI, terminal, REST, screen) live in core. Specific platforms, devices and vendors ship as executor packages. The exception: a first-party platform executor may ship inside the package behind its own entry point until a per-package release path exists.

## SageOx executor packages

Each lives in its own repository and is built from source for now: none is on npm yet.

| Package | What it drives | Needs |
|---|---|---|
| [`attest-exec-ios-simulator`](https://github.com/sageox/attest-exec-ios-simulator) | An app on an iOS Simulator: launch, tap, type, swipe, wait, with a screenshot per action | A Mac with Xcode and [AXe](https://github.com/cameroncooke/AXe) |
| [`attest-exec-android`](https://github.com/sageox/attest-exec-android) | An app on an Android emulator: launch, tap, type, swipe, wait, with a screenshot per action. Never touches a physical phone | The Android SDK with a virtual device |
| [`attest-exec-windows`](https://github.com/sageox/attest-exec-windows) | A Windows desktop through UI Automation: launch, click, type, wait, with a screenshot per step. Experimental | A Windows machine you can throw away, signed in and unlocked, with [winapp](https://github.com/microsoft/winappcli) |
| [`attest-exec-physical-iphone`](https://github.com/sageox/attest-exec-physical-iphone) | A real iPhone or iPad. Early: not proven end to end from a session VM, and reports carry no screenshots yet | A Mac with [iphone-control](https://github.com/Derrors/iphone-control) |

## Community executors

An executor can ship as an npm package. A project installs it and registers
it; Attest stages it into every session and imports it by name, at the
version the project installed.

```bash
npm install --save-dev @acme/attest-exec-serial
```

```ts
import { serialExecutor } from "@acme/attest-exec-serial";

app.registerExecutor(serialExecutor);
```

<details><summary>What to check before you install one</summary>

- **Backend:** the session backend must stage executor packages. The Shuru
  backend does; `attest exec` names the package and refuses before any session
  on one that does not.
- **Platforms:** a package's `dependencies` load in the session (a Linux guest
  on Shuru). Native addons belong in its `optionalDependencies`, which are never
  staged.
- **Screenshots:** a package that draws declares it, and every session then
  starts a render-only browser.

</details>

To publish one, read [Ship an executor as a package](writing-runners.md#ship-an-executor-as-a-package).

### Community executor packages

**Find one:** every package tagged `attest-executor` on npm shows up in
[this search](https://www.npmjs.com/search?q=keywords%3Aattest-executor). It is
always current and nobody maintains it.

**This table is the reviewed list.** None listed yet — be the first. Open a PR
adding a row: the package, what it drives, and the platforms its dependencies
load on. The most-downloaded rows also appear in the README's executor table.

The normal [CONTRIBUTING](../../CONTRIBUTING.md) process applies. Does it drive
a generic surface rather than one platform or device? Open an issue to discuss
making it a built-in.

| Package | What it drives | Platforms |
|---|---|---|
