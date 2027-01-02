# Glossary

Each term has one meaning in these guides. Where the source code, an error
message or an older decision record uses a different word for the same thing,
the last column says so.

## What you write

| Term | Meaning | Also seen as |
|---|---|---|
| <a id="corpus"></a>**Corpus** | Everything under your acceptance root that describes behaviour: feature files, step definitions and the persona table. | "acceptance corpus" |
| <a id="feature"></a>**Feature file** | A Gherkin `.feature` file: the scenarios a person reads. | |
| <a id="scenario"></a>**Scenario** | One example in a feature file, made of `Given` / `When` / `Then` steps. An outline row is one scenario instance. | |
| <a id="step-definition"></a>**Step definition** | A Markdown file that says what a step phrase does. It is either a **business action** (under `business-actions/`, something a persona does) or a **verification** (under `verifications/`, something a persona checks). | "L2" in source identifiers (`l2File`), the agent skill and older decision records |
| <a id="alias"></a>**Alias** | A phrase in a step definition's front matter, such as `"{persona} posts a greeting"`, that a Gherkin step must match. | |
| <a id="runspec"></a>**RunSpec** | The fenced `runspec` YAML block in a step definition: the calls to make, the values to export and the assertions to check. | "fence" |
| <a id="bucket"></a>**Bucket** | The name after `runspec=` on a fence. `compiler.phaseBuckets` says which bucket a `Given`, `When` or `Then` step resolves against. | "phase bucket" |
| <a id="persona"></a>**Persona** | A named actor from your `personas.md`, such as `sam`. Each persona in a scenario gets its own session. | |
| <a id="surface"></a>**Surface** | A namespace for drivers, registered with `defineSurface`. It is the first part of a call address and installs no machinery. | The `screen` executor also has a `surface` field (`email` or `tui`) that names the kind of screen captured; that is a different, narrower use |
| <a id="driver"></a>**Driver** | A TypeScript module you write that exports a `verbs` object. Its file path under a surface's driver root is its module id. | The browser automation library (Stagehand) is never called a driver in these guides |
| <a id="verb"></a>**Verb** | One function in a driver. A RunSpec calls it by address: `surface / module / verb`. | |
| <a id="app-file"></a>**App file** | `attest.server.ts`: the module that builds, configures and default-exports your Attest app. It runs on the host only. | "host module" |

## What runs it

| Term | Meaning | Also seen as |
|---|---|---|
| <a id="executor"></a>**Executor** | The plug-in a verb dispatches to when it needs to touch something outside itself. Built in: `web`, `cli`, `tui`, `rest-api`, `screen`, `judge`. You write your own with `defineExecutor`. | "Runner" in older text and in the file names `writing-runners.md` and `runner-catalog.md` |
| <a id="action"></a>**Action** | The plain JSON object a verb hands to `ctx.dispatch`: `{ executor, kind, payload }`. | "wire action" |
| <a id="action-constructor"></a>**Action constructor** | A function on an executor (`webExecutor.actions.click(...)`) that builds an action and fills its defaults. It is host-side only: a driver cannot import it and writes the action as a typed literal instead. | |
| <a id="dispatch"></a>**Dispatch** | `ctx.dispatch(action)`: send an action to the executor named in it and wait for the outcome. | |
| <a id="outcome"></a>**Outcome** | What a dispatch returns: a `status` (`completed`, `failed` or `timeout`), the executor's `raw` result and any diagnostics. `completed` means the executor did its work, not that the test passed. | "executor outcome" |
| <a id="envelope"></a>**Envelope** | The record of one verb call: its status, returned data and diagnostics. RunSpec assertions read it (`.status`, `.data`). | `RuntimeEnvelope` |
| <a id="session"></a>**Session** | The isolated environment one persona's verbs run in for one scenario: its own browser and processes, and a filesystem reset or discarded afterwards. By default a passing scenario's microVM is reset and reused; `sessionReuse: "off"` discards it every time. | |
| <a id="backend"></a>**Backend** | What provides sessions. The bundled backend is Shuru, which runs each session in a microVM. | "adapter" and "session provider" mean the same thing; `SessionProvider` is its TypeScript type and `app.useSessionProvider(...)` registers it |
| <a id="daemon"></a>**Session daemon** | The small Attest process inside a session that loads your drivers and executors and runs verbs on request. | "the daemon" |
| <a id="session-bundle"></a>**Session bundle** | Your drivers and custom executor factories, transpiled and copied into each session. The Attest package is not installed beside it, which is why those modules use `import type` only. | "bundle", "bundled driver", "transported driver" |
| <a id="runner"></a>**Runner** | The part of Attest that walks a compiled plan: it calls verbs in order, evaluates assertions and writes the run's records. You do not configure or replace it. This is the meaning in [ADR-003](../adr/003-runner-semantics-are-contract-not-configuration.md), [ADR-007](../adr/007-the-runner-is-the-single-writer-of-an-event-journal.md), CLI help and `attest.runner.*` diagnostic codes. | Older text also said "runner" for an executor; these guides do not |
| <a id="orchestrator"></a>**Orchestrator** | The part of Attest, started by `attest exec`, that hands out sessions to the runner and tears them down. | |
| <a id="model-provider"></a>**Model provider** | The vendor of a language model an executor calls, such as Anthropic. Never shortened to "provider" where a backend could be meant. | |

## What comes out

| Term | Meaning | Also seen as |
|---|---|---|
| <a id="compiled-plan"></a>**Compiled plan** | The `*.plan.json` file `attest compile` writes for each feature: every step already matched to its RunSpec. Regenerated whenever the corpus changes. | "plan artifact", "compiled artifact" |
| <a id="selection-manifest"></a>**Selection manifest** | `selection.manifest.json`, written beside the compiled plans. It fingerprints every input so `attest exec` can refuse a stale compile. | "freshness manifest" |
| <a id="run"></a>**Run** | One `attest exec`. It has a run id (`run_…`) and a run directory under `.attest/runs/`. | |
| <a id="run-report"></a>**Run report** | `run-report.json` in the run directory: the verdict and one entry per scenario. | |
| <a id="evidence"></a>**Evidence** | Files captured while a scenario ran, such as screenshots, DOM snapshots and command transcripts, linked from the run report. | "artifacts" |
| <a id="request-ladder"></a>**Request ladder** | The `rest-api` executor's evidence for one call: one entry per HTTP request actually sent, redirects included. | |
| <a id="diagnostic"></a>**Diagnostic** | A structured message with a severity and a stable `code` such as `attest.web.timeout`. Match on the code; message wording may change. | |
| <a id="session-fixture"></a>**Session fixture** | A host file you declare in `session.fixtures` so that Attest copies it, read-only, into every session. | |
