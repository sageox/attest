# CLI commands that keep running

Some commands pause for work outside the terminal. A login command prints a URL,
waits for browser approval, then finishes. The built-in `cli`
[executor](glossary.md#executor) keeps that command alive inside the
[session](glossary.md#session) while [driver](glossary.md#driver) verbs take
turns dispatching to the CLI and the browser.

Use `run` when one call can wait until the command ends. Use `start` when another
operation needs to happen before it can end. A process handle belongs to one
session; store it in `ctx.state` and export business data such as the approval URL.

For issued credentials needed by later verbs, use the same session-local
ownership pattern: [store the secret and export a numeric reference](browser-authenticated-rest.md#share-issued-credentials-across-verbs).
State is plaintext memory, and storing a value does not register it for redaction.
Export an approval URL only when it is safe business data, not when it contains
a credential; text masking cannot protect browser screenshot pixels.

## What an action tells you

Every action has the usual `completed`, `failed`, or `timeout` status. Its
`raw.completion` answers a separate question: is the final process result available?

- `null`: final output and exit facts are not available yet. This does not promise
  the OS process is still alive; descendants might still be closing output pipes.
- A result: stdout/stderr are drained, with an actual nullable `exitCode`, nullable
  `signal`, duration, and termination reason. No exit zero is invented.

`waitForExit` observing exit 1 is **completed**. Your assertion on the exit code
makes that a business failure. A `start` that cannot spawn is **failed**, has
no usable handle, and has null completion. A `run` that cannot spawn is
different: it is **completed**, with `spawnFailed: true` and exit 127.

## Actions

A driver writes each as a typed [action](glossary.md#action) literal
(`CliStartAction`, `CliWaitForAction`, `CliWriteAction`, `CliWaitForExitAction`,
`CliStopAction`), as in the example below. Host-side code can build the same
objects with `cliExecutor.actions`; a driver cannot import it.

| Action | Purpose | Main inputs |
| --- | --- | --- |
| `start` | Spawn, optionally waiting for readiness | `command`, `args`, `cwd`, `env`, `stdin`, `keepStdinOpen`, `until`, `timeoutMs`, `maxLifetimeMs`, `tag` |
| `waitFor` | Find output already buffered or printed later | `handle`, `pattern`, `stream`, `mode`, `after`, `timeoutMs` |
| `write` | Send input, optionally closing stdin | `handle`, `text`, `end`, `timeoutMs` |
| `waitForExit` | Observe the final process result | `handle`, `timeoutMs` |
| `stop` | Terminate the owned process group | `handle` |

`write` reports bytes accepted by the stream, not proof the child consumed them.
Writes are queued and honor backpressure. `end: true` sends EOF. Initial stdin
leaves the pipe open by default; set `keepStdinOpen: false` to close it at startup.
`run` always closes stdin. Neither stdin contents nor environment values
are written to process snapshots. Environment precedence is process environment,
then session bindings, then the action's `env` overrides.

If a write times out before reaching stdin, it is removed from the queue without
affecting other writes. Once a write reaches stdin, delivery cannot be rolled back:
an in-flight timeout closes stdin and rejects queued and later writes, preventing
a retry from duplicating partially delivered input. The child remains available
for output inspection or stopping; start a new process before retrying input.
`bytesWritten` confirms acceptance only on a completed write; zero in a timeout
result does not prove that no bytes reached the child.

## A driver that starts, yields, and finishes

```ts
import type { CliStartAction, CliWaitForExitAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async startLogin(ctx: VerbContext) {
    const action: CliStartAction = {
      executor: "cli",
      kind: "start",
      payload: {
        command: "mytool",
        args: ["login"],
        until: { pattern: { source: "(https://\\S+)" } },
      },
    };
    const outcome = await ctx.dispatch(action);
    if (outcome.status !== "completed" || !outcome.raw.handle || !outcome.raw.match) {
      throw new Error("Login did not provide its browser URL");
    }
    ctx.state.set("loginHandle", outcome.raw.handle);
    ctx.state.set("loginCursor", outcome.raw.match.cursor);
    return { url: outcome.raw.match.groups[0] };
  },
  async finishLogin(ctx: VerbContext) {
    const handle = ctx.state.get("loginHandle");
    if (typeof handle !== "string") throw new Error("Start login first");
    const action: CliWaitForExitAction = {
      executor: "cli", kind: "waitForExit", payload: { handle },
    };
    const outcome = await ctx.dispatch(action);
    if (outcome.status !== "completed" || !outcome.raw.completion) {
      throw new Error("Login did not finish");
    }
    return { exitCode: outcome.raw.completion.exitCode };
  },
};
```

Between those verbs, a browser driver opens the exported URL and accepts the
login. [The approval fixture](../../tests/fixtures/cli-process-app/acceptance/drivers/web/approval.ts)
in this repository is a complete, runnable version of this flow, including
initial input and confirmation.

## Choosing what output to match

The default is stdout in **line mode**. Waits examine complete LF-delimited lines,
strip CR in CRLF, and consider an unterminated final line at EOF. This avoids
capturing half a URL from a partially delivered line. Use `mode: "text"` for prompts
without a newline; include a closing delimiter when capturing a variable-length
value. Patterns are driver-authored trusted regular expressions; flags are limited
to `i`, `m`, `s`, and `u`, and empty matches are rejected.

Both output streams are consumed continuously, including between verbs. Every
match returns its text, positional `groups`, `namedGroups`, stream, and an opaque
`cursor`. Pass the cursor as `after` to search after that match. It marks the end
of the match, not the end of the chunk, so a second message delivered in the same
chunk remains available. Concurrent waits have independent cursors. A cursor is
valid only for its process and selected stream.

Without `after`, searching starts at output position zero. Each stream retains at
most 2 MiB; if the requested position has been evicted, the action fails explicitly
with `cursor-expired` and the available range. It never silently skips missing
history. An unmatched stream EOF fails with `output-not-observed` after checking
its final buffer.

## What the program says about itself

Some programs report their own state with two terminal escape sequences:
[OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) (status)
and [OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume)
(how to relaunch it). Claude Code sends OSC 7501, for example. Attest reads
both from every `run` and live process and returns them as `raw.program`.

| Field | What it holds |
|---|---|
| `status` | The latest status: `state` (`idle`, `working`, `done`, `blocked`, `error`), `kind` when blocked (`permission`, `question`, `auth`), `progress`, `app`, decoded `title` and `message`, and `seq` |
| `records` | Every live status record, keyed by `id`, after replacements and `clear` |
| `resume` | The latest resume declaration whose mac matched this process's token |
| `events` | Every accepted report in order, each with its `seq` |
| `counts` | `accepted`, `rejected` (malformed, oversized, unverified), `dropped`, `queries` |

Wait for a status instead of output text:

```ts
import type { CliWaitForAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async waitUntilAsked(ctx: VerbContext, args: { handle: string; after: number }) {
    const action: CliWaitForAction = {
      executor: "cli",
      kind: "waitFor",
      payload: { handle: args.handle, status: { state: "blocked", kind: "permission", after: args.after } },
    };
    const outcome = await ctx.dispatch(action);
    if (outcome.status !== "completed" || !outcome.raw.statusMatch) {
      throw new Error("The program never asked for permission");
    }
    return { seq: outcome.raw.statusMatch.seq };
  },
};
```

Without `after`, the status already current satisfies the wait. With it, only a
report numbered after that `seq` does, which is what "idle again after my input"
needs. If both streams close first, the wait fails with `status-not-observed`.

A status is the program's own claim. Use it to know when to look, then assert on
what actually happened.

**Resume declarations are recorded, never run.** Each process gets its own
`OSC7577_TOKEN`, which replaces any token Attest inherited from the terminal it
runs in. A program under test therefore cannot register a resume command with
your real terminal. Pass your own `OSC7577_TOKEN` in `env` to use a known token,
or an empty string to give the program none.

**Evidence:** process evidence stores the observation with titles, messages,
record ids, app names and resume commands masked like the rest of the output.
The process's `OSC7577_TOKEN` is masked wherever the program prints it. A `run`
that reported anything adds an `attest.cli.program-status` row naming the final
state; it holds no free text.

## Deadlines and cleanup

Action deadlines default to `cli` configuration `defaultTimeoutMs` (five minutes).
`start.timeoutMs` covers spawn, initial input, and readiness together. An independent
`maxLifetimeMs` defaults to five minutes from spawn. A failed readiness wait cleans
up its new child. An ordinary wait deadline retains the child for a later action.
An invocation abort terminates the target child; a successful start survives the
completed invocation's signal.

The resource defaults to eight live processes and fifty retained terminal handles.
Set `maxLiveProcesses` and `maxRetainedProcesses` on the CLI registration to change
those positive integer limits. Active processes are never evicted; old completed
handles eventually expire.

Live actions support **macOS and Linux** process groups. Stop sends SIGTERM, waits
one second, then escalates to SIGKILL, with a five-second total cleanup bound.
On native Windows, live actions fail before spawn; `run` works. There are no PTYs, reconnectable handles, or public output subscriptions.

At scenario end, Attest stops any process a driver left running, then collects
the scenario's evidence, then discards the session. Successful cleanup of an
unfinished child adds a warning and preserves the business verdict. Cleanup that
cannot be confirmed is reported as an infrastructure failure.

## Evidence while work is unfinished

Each live action references an immutable process snapshot. Raw output stays separate
from redacted evidence: unfinished lines are withheld from intermediate snapshots,
known secrets are masked across chunk boundaries, and oversized unfinished lines
are omitted. Final snapshots flush safe output at EOF. A backend configured
with diagnostics off (`diagnosticsEnabled: false` on the Shuru backend) writes
none of these files.

Reports attach snapshots by their exact evidence references and show **Awaiting
completion** until a final result exists. Repeated observations may share a terminal
snapshot; distinct revisions stay distinct. Artifact write failure adds a diagnostic
without changing the command's execution result or inventing an evidence reference.
