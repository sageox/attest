# Terminal programs

Test interactive terminal programs (a deploy prompt, a full-screen TUI, Claude Code) the way a person uses them: keystrokes in, the screen out, and a screenshot in the report.

```mermaid
flowchart LR
  D[Driver verb] -->|start, type, press| X[tui executor]
  X --> P[Program in a real PTY]
  P -->|bytes| R["OSC 7501 / 7577 reader"]
  P -->|bytes| S[xterm screen]
  S -->|query replies| P
  R --> O[Observation]
  S --> O
  S -->|screen| C[Screenshot with status chip]
```

`tui` is a built-in [executor](glossary.md#executor), shipped with `@sageox/attest` beside `cli`.

## `tui` or `cli`?

| Your program | Use |
|---|---|
| Prints text and exits, or keeps running and prints lines | [`cli`](live-cli-processes.md): pipes, stdout and stderr |
| Needs a real terminal: raw keys, cursor movement, a full-screen redraw | `tui`: a PTY, and the screen as a person sees it |

## Quick start

Register it in `attest.server.ts`:

```ts
import { tuiExecutor } from "@sageox/attest";

app.registerExecutor(tuiExecutor);
```

A driver dispatches typed action literals. It imports types only, because a driver runs inside the session:

```ts
import type { TuiStartAction, TuiTypeAction, VerbContext } from "@sageox/attest";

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

[`examples/tui-fake-deploy`](../../examples/tui-fake-deploy) is a complete project. [`examples/tui-claude-code`](../../examples/tui-claude-code) drives Claude Code.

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

A status wait means what it means for `cli.waitFor`. Without `after`, the current status counts. With it, only a later report does: "idle again after my input".

## Program status and resume

Programs can report their own state with [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) and how to relaunch them with [OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume). Every observation returns both as `program`.

| Sequence | What the executor does |
|---|---|
| `OSC 7501 ; ?` (query) | Answers on the PTY with the rev 0.4 reply listing every state and kind. Claude Code reports status only after this reply. |
| `OSC 7501` report | Records it; waits and the screenshot chip read it. |
| `OSC 7577` resume | Records it when signed with this program's own token. Never runs it. |

## Security notes

- **Resume commands are never run.** Each program gets a fresh `OSC7577_TOKEN`, so it cannot register a command with the terminal Attest runs in.
- **The token is a session secret from start**, as for `cli`. Envelope data, diagnostics and evidence mask it; a full secret registry refuses the start.
- **Raw observations mask only what the terminal split.** A secret shown whole stays in raw, like `cli` raw; the envelope masks it. One wrapped across rows is bulleted in `text`, `lines` and `match`, since the envelope cannot rejoin pieces.
- **Screenshots mask the session's secrets**, whole or wrapped across rows.
- **`start.env` values are not secrets.** A program that prints one shows it on screen. Pass credentials as approved session secrets instead.

## Platforms and backends

| Backend | Resize | Where it loads |
|---|---|---|
| `node-pty` | yes | where its native binary was built for this platform |
| `script` | no | macOS, BSD and Linux, using the system `script(1)` |

`auto` uses node-pty when it loads, otherwise `script`. `node-pty` is an optional peer dependency: add it (`pnpm add -D node-pty`) for `resize` on your host.

<details><summary>Inside the session VM, and backend details</summary>

- **Session VM:** node-pty is never staged into the Linux guest (a Mac build of it could not load there), so terminals run on `script(1)` and `resize` reports that it is unsupported.
- **Screens** need the session browser. `tui` declares `browser: "render"`, so Attest starts a render-only browser even with no web steps.
- **node-pty 1.1.0 on macOS** ships `spawn-helper` without its execute bit ([node-pty#919](https://github.com/microsoft/node-pty/issues/919)). The executor sets the bit when it can, and otherwise falls back with the fix in the message.
- **script(1)** sets the size with `stty` before the program starts. On macOS it bridges stdin through `cat`, because macOS `script` refuses a socket as stdin.
- **Exit status on `script`:** a program ended by SIGTERM reports exit code 15, the way `script` passes it on. A SIGKILL escalation reports the signal.
- **Linux** needs util-linux `script` (Debian's `bsdutils`). BusyBox `script` lacks `-e`.

</details>

<details><summary>Working on the executor</summary>

- **Code:** `src/executors/tui/`. `index.ts` registers it, `executor.ts` is the session factory, `session.ts` is one program, `pty/` holds both backends.
- **Tests:** `tests/executors/tui/` drives real PTYs against small Node programs in `fixtures/`, on both backends. Where node-pty does not load (no Linux prebuild), its suites report skipped.
- **No sleeps to synchronize:** every wait is a condition on screen text, a status report or the program exiting.
- **Stream handlers never throw.** A fault is recorded and reported on the next action.
- **Memory stays bounded:** one screen per program (no scrollback), flow control on PTY output, and a cap on retained finished programs.
- **One scripted backend:** `eviction.test.ts` replaces the PTY, because only a single chunk makes that case deterministic.

</details>
