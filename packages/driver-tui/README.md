# @sageox/attest-driver-tui

Test interactive terminal programs (a deploy prompt, a full-screen TUI, Claude Code) the way a person uses them: keystrokes in, the screen out, and a screenshot in the report.

```mermaid
flowchart LR
  D[Driver verb] -->|start, type, press| X[tui executor]
  X --> P[Program in a real PTY]
  P -->|bytes| R[OSC 7501 / 7577 reader]
  P -->|bytes| S[xterm screen]
  S -->|query replies| P
  R --> O[Observation]
  S --> O
  S -->|screen| C[Screenshot with status chip]
```

It is an [Attest](../../README.md) executor: a plug-in a driver verb dispatches to.

## Status

**A workspace package in the Attest repo**, built and tested against the `@sageox/attest` beside it, so a core API change that breaks it fails CI. Not on npm yet.

**Runs under `attest exec`.** Attest stages this package and its dependencies into each session and binds it at the version you installed.

<details><summary>Inside the session VM</summary>

- **node-pty** is an optional dependency, so it isn't staged into the Linux VM. A macOS build of it couldn't load there anyway. The executor uses `script(1)` instead, and `resize` reports that it's unsupported.
- **Screens** need the session browser. This executor declares `browser: "render"`, so Attest starts a render-only browser even with no web steps.

</details>

## Install

In this repo it is a workspace package. Build `@sageox/attest` first, because this package reads its `dist/`:

```bash
pnpm install && pnpm build                      # at the repo root
pnpm --filter @sageox/attest-driver-tui build   # emits packages/driver-tui/dist
```

Once it is on npm, a project adds it with `pnpm add -D @sageox/attest-driver-tui`. It needs `@sageox/attest` 0.0.24 or later and Node 22.15+.

`node-pty` is an optional dependency; without it the executor uses `script(1)`.

## Quick start

Register it in `attest.server.ts`:

```ts
import { tuiExecutor } from "@sageox/attest-driver-tui";

app.registerExecutor(tuiExecutor);
```

A driver dispatches typed action literals. It imports types only, because a driver runs inside the session:

```ts
import type { VerbContext } from "@sageox/attest";
import type { TuiStartAction, TuiTypeAction } from "@sageox/attest-driver-tui";

export const verbs = {
  async approveDeploy(ctx: VerbContext) {
    const start: TuiStartAction = {
      executor: "tui",
      kind: "start",
      payload: { command: "deploy", args: ["production"], until: { status: { state: "blocked" } } },
    };
    const { raw } = await ctx.dispatch(start);
    const approve: TuiTypeAction = { executor: "tui", kind: "type", payload: { handle: raw.handle as string, text: "y" } };
    await ctx.dispatch(approve);
  },
};
```

[`examples/fake-deploy`](examples/fake-deploy) is a complete project. [`examples/claude-code`](examples/claude-code) drives Claude Code.

## Actions

| Action | Payload | Returns |
|---|---|---|
| `start` | `command`, `args?`, `cwd?`, `env?`, `columns?`, `rows?`, `tag?`, `until?` | observation, `match`, `statusMatch` |
| `type` | `handle`, `text` | observation |
| `press` | `handle`, `keys` | observation |
| `waitFor` | `handle`, `timeoutMs?`, one wait | observation, `match`, `statusMatch` |
| `screen` | `handle`, `label?` | observation, `captured` |
| `resize` | `handle`, `columns`, `rows` | observation |
| `stop` | `handle`, `signal?` | observation with `exit` |

Every observation holds `lines` (the visible screen, right-trimmed), `text`, `cursor`, `title`, `exit` and `program` (what the program reported).

<details><summary>Keys, outcomes and config</summary>

- **Keys:** `Enter Tab Escape Backspace Up Down Left Right Home End PageUp PageDown Space Ctrl+a`…`Ctrl+z`. Cursor keys follow the program's application cursor mode, as xterm sends them.
- **Outcomes:** `completed` when the action did its job. `failed` when it could not (a wait whose program exited first, an unknown handle). `timeout` when a wait's deadline passed. Every failure carries a diagnostic that names its cause.
- **Config:** `defaultColumns` 100, `defaultRows` 30, `defaultTimeoutMs` 30000, `maxSessions` 4, `backend` `"auto"` (or `"node-pty"`, `"script"`).
- **Stop:** sends `signal` (default SIGTERM) to the program's process group, then SIGKILL after 2 s. Dispose kills every program the executor started.

</details>

## Waits

| Wait | Satisfied when |
|---|---|
| `text: { pattern: { source, flags? } }` | the visible screen matches; flags `i m s u` |
| `status: { state, kind?, id?, after? }` | the program reports that OSC 7501 status |
| `stable: { ms }` | the screen text has not changed for `ms` |

A status wait means what it means for Attest's `cli` executor. Without `after`, the current status counts. With it, only a later report does: "idle again after my input".

## Program status and resume

Programs can report their own state with [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) and how to relaunch them with [OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume). Every observation returns both as `program`.

| Sequence | What the executor does |
|---|---|
| `OSC 7501 ; ?` (query) | Answers on the PTY with the rev 0.4 reply listing every state and kind. Claude Code reports status only after this reply. |
| `OSC 7501` report | Records it; waits and the screenshot chip read it. |
| `OSC 7577` resume | Records it when signed with this program's own token. Never runs it. |

## Security notes

- **Resume commands are never run.** Each program gets a fresh `OSC7577_TOKEN`, so it cannot register a command with the terminal Attest runs in.
- **Raw observations are unmasked**, like `cli` raw output. Screenshots are masked with the session's secrets, and the program's token is masked even when wrapped across rows.
- **`start.env` values are not secrets.** A program that prints one shows it on screen. Pass credentials as approved session secrets instead.

## Platforms and backends

| Backend | Resize | Where it loads |
|---|---|---|
| `node-pty` | yes | where its native binary was built for this platform |
| `script` | no | macOS, BSD and Linux, using the system `script(1)` |

`auto` uses node-pty when it loads, otherwise `script`. Attest's Shuru backend runs executors in a Linux guest, where a node-pty built on a Mac cannot load. That is why the fallback exists.

<details><summary>Backend details</summary>

- **node-pty 1.1.0 on macOS** ships `spawn-helper` without its execute bit ([node-pty#919](https://github.com/microsoft/node-pty/issues/919)). The executor sets the bit when it can, and otherwise falls back with the fix in the message.
- **script(1)** sets the size with `stty` before the program starts. On macOS it bridges stdin through `cat`, because macOS `script` refuses a socket as stdin.
- **Exit status on `script`:** a program ended by SIGTERM reports exit code 15, the way `script` passes it on. A SIGKILL escalation reports the signal.
- **Linux** needs util-linux `script` (Debian's `bsdutils`). BusyBox `script` lacks `-e`.

</details>

## Development

From the repo root, after `pnpm install && pnpm build`:

```bash
pnpm --filter @sageox/attest-driver-tui typecheck
pnpm --filter @sageox/attest-driver-tui lint
pnpm --filter @sageox/attest-driver-tui test
```

The root `pnpm test` covers `@sageox/attest` only. CI runs these three for every package under `packages/`.

Tests run real PTYs against small Node programs in `tests/fixtures`, on both backends. Where node-pty does not load (it has no Linux prebuild), its suites report skipped. See [AGENTS.md](AGENTS.md).

## License

MIT, SageOx Inc.
