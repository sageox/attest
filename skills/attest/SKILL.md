---
name: attest
description: Use when working in a project that has an attest.server.ts app — writing or fixing Gherkin features, business actions, verifications, personas, or driver verbs; running attest compile/verify/exec; configuring a session backend; or reading a run's pass/fail evidence. Also use to onboard a repo with no Attest project yet ("set up Attest", "test my product with Attest"), or for a quick taste: one set of scenarios for the last big UI change ("quick taste"). Covers app discovery, the driver/executor contract (cli, web, rest-api), the compile → verify → exec → report loop, exit codes, and where evidence lands for the Attest BDD acceptance framework (@sageox/attest).
---

# Attest

Attest is a declarative BDD acceptance framework. Gherkin scenarios compile to
versioned, structured test plans ("RunSpecs") that run against a real system
under test through a pluggable session backend, and every run hands back a
caller-asserted pass/fail verdict plus the evidence to back it up.

## First run

Someone asked you to test their product with Attest, or to set it up, and the repo
has no Attest project yet? Follow
**[references/onboarding.md](references/onboarding.md)** from the top: set up, ask
five questions on one screen, plan, run, then publish and file issues only after a
yes. It never touches production.

Asked for a **quick taste** instead: one set of scenarios for the last big UI change,
run in a real browser? Follow
**[Quick taste](references/onboarding.md#quick-taste)**: one feature file, run green,
open the report, then offer the full onboarding.

Five reference files go deeper on one phase of the workflow each — open the
one that matches what you're doing:

- **[references/compile.md](references/compile.md)** — authoring or fixing the
  acceptance corpus (features, business actions, verifications, personas) and
  running `attest compile`.
- **[references/drivers.md](references/drivers.md)** — writing driver verbs
  (the *system interactions* a business action composes): why step definitions
  and drivers are separate layers, the `ctx.dispatch` contract, what the built-in `cli` /
  `web` / `rest-api` executors can do and when to use each, page-readiness
  waits, and the labels/titles that make the run report readable.
- **[references/executors.md](references/executors.md)** — writing a custom
  executor, or publishing one as an npm package other projects install: the
  authoring and packaging checklists.
- **[references/exec.md](references/exec.md)** — running scenarios with
  `attest exec`: configuring a session backend, reading the gates it runs
  through, and the refusals/remedies you'll hit.
- **[references/review.md](references/review.md)** — reading a `run-report.json`,
  `attest report`, and triaging a failure as an assertion, infrastructure, or
  staleness problem.

## Is this project on Attest?

Look for `attest.server.ts` — the one required app-entry file. The CLI checks
only the current directory unless you pass `--app <path>`. It never searches
parents or children implicitly: loading an app executes code, and an ancestor
may be shared with other users. Only pass an app path you trust.
`attest init` scaffolds it under `tests/bdd/`, so from a repo root check that
directory yourself and pass `--app tests/bdd` (or run from inside it). If no
such file exists in the working directory or at a trusted location you can
name with `--app`, Attest isn't wired up yet and nothing else
below applies.

The project depends on the `@sageox/attest` npm package. Session backends are
separate importable subpaths — e.g. `@sageox/attest/backends/shuru` — never
the package root, so grep imports for `@sageox/attest/backends/*` to see which
backend(s) a project has pulled in.

## The shape of an Attest project

`attest.server.ts` is **import-time registration, not a config file to
execute**: importing it must synchronously build the app and
`export default` it. Every path inside it is explicit config — there is no
hardcoded directory name to assume, so always read the file rather than
guessing a layout:

```ts
import { createAttestApp, defineSurface } from "@sageox/attest";

const app = createAttestApp({
  project: {
    name: "...",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: { /* ... */ },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
});

const surface = app.registerSurface(defineSurface({ id: "..." }));
app.registerDrivers({ surface, root: new URL("./acceptance/drivers/.../", import.meta.url) });
app.registerExecutor(/* a built-in or custom executor */);
app.useSessionProvider(/* a constructed backend, or the app cannot run a session */);

export default app;
```

`project.acceptanceRoot` is a live `URL`, and `features` / `businessActions` /
`verifications` are globs relative to it — resolve the actual directory names
from these fields, don't assume `acceptance/`. The corpus underneath is:

- **`personas.md`** — the actor table every `{persona}` alias placeholder
  binds against. Mandatory; see compile.md for its exact contract.
- **`features/*.feature`** — plain Gherkin: the scenario a human reads.
- **`business-actions/*.md`** and **`verifications/*.md`** — Markdown whose
  front-matter maps a step phrase onto a structured `call: {surface, module,
  verb}` address plus assertions. This is where a Gherkin sentence turns into
  something machine-executable.
- **`drivers/<surface>/*.ts`** — the *system interactions* a business action
  or verification's `call` address resolves to: each file exports a `verbs`
  map of functions performing one UX-level task each, dispatching to a
  registered executor for the concrete UI actions. Structured to mirror the
  app's surface area so UI changes localize — see drivers.md for the layer
  model, the contract, and the built-in executors.
- **`<compiledRoot>/`** (e.g. `compiled/`) — generated by `attest compile`:
  one plan artifact per feature, plain-text and readable by design, plus a
  selection manifest. Never hand-edit — the freshness gate (`attest verify`,
  and `exec`'s own gate) recomputes fingerprints and treats a hand edit as
  tampering. It is a build output, not a source file: regenerate it with
  `attest compile` rather than committing it. `attest init` writes a
  `.gitignore` that ignores this tree alongside the evidence/cache roots
  (`evidence.runsRoot`, `evidence.cacheRoot`), so don't try to `git add` it —
  and if a project you're working in ignores it, that is the intended setup, not
  a mistake to fix.

## Authoring rules

- **Write few, small scenarios from what customers do.** When drafting a suite,
  above all the first one for a project, start from the product's promises and
  journeys, not its code: 5 to 10 critical journeys, then a capped breadth pass,
  one action per scenario, setup seeded — see
  [references/scenarios.md](references/scenarios.md).
- **Treat existing `.feature` files and app code as acceptance criteria.** Do
  not rewrite scenario wording or modify the system under test to make a test
  pass; wire personas, step definitions, drivers, and `attest.server.ts` to
  satisfy them as written.
- **Verify real coverage, not silent skips.** Compile with `--strict` before
  running `exec` so unmatched steps fail fast instead of being dropped, and run
  real sessions (never `--dry-run`) unless the user specifically asks for a
  simulated dry run.
- **Prefer deterministic web actions when you can read the app's DOM.** When
  creating a web suite for local app source, use selector-based `goto`,
  `click`, `fill`, `press`, `waitFor`, `waitForURL`, and `inspect` with
  `app.registerExecutor(webExecutor)` (no `model` required) rather than
  requiring an LLM API key — see [references/drivers.md](references/drivers.md).
- **Stage static local HTML/JS files as `session.fixtures`.** When testing
  static files with no server, stage them into `/fixtures/...` and point
  `session.baseUrl` at `file:///fixtures/...` instead of opening host paths or
  starting a host dev server — see [references/exec.md](references/exec.md).

## The workflow loop: compile → verify → exec → report

The CLI is the `attest` bin of the `@sageox/attest` dependency, which an
install links into `node_modules/.bin` and nowhere else — so run it through the
package runner unless the project has added a script of its own. A bare
`attest` is `command not found` in a freshly scaffolded project.

```bash
npx --no-install attest compile   # corpus → versioned RunSpecs + a selection manifest
npx --no-install attest verify    # is the compiled output still fresh for the current corpus?
npx --no-install attest exec      # backend gate, freshness gate, then run against a backend
npx --no-install attest report    # the latest run's summary + its static HTML page, no re-run
```

(`pnpm exec attest …` and `yarn attest …` are the equivalents. Every runnable
fence here and in the reference files is written with `npx --no-install`, and
reads the same under any of the three. Keep the flag: an unrelated package
named `attest` is published on the public npm registry, so a bare `npx attest`
in a project that has not installed this dependency fetches and runs *that*
one. `--no-install` makes the missing bin an error instead. One project shape
is not interchangeable: a Yarn **Plug'n'Play** install has no
`node_modules/.bin` for `npx` to look in at all, so use `yarn attest …` there —
`npx --no-install` reports the bin as missing no matter how healthy the install
is.)

`attest exec` runs the freshness check itself — right after resolving the
configured session backend, and before expanding or running anything (when
`compiler.requireFreshBeforeExpand` is on — a required config field with no
schema default, but one every project should enable) — so you don't need to
call `verify` first in normal use. A project that is *both* stale and missing a
backend reports the missing backend first (exit 2, not 3); exec.md lists the
full gate order. `attest verify` and `attest report` exist for a wrapper or a
human who wants the answer without re-running the suite — neither touches the
system under test, and the only thing `report` writes is the run's own
`report/` directory (`index.html` and one page per scenario under
`scenarios/`).

`attest exec` runs the whole corpus by default and takes selectors to run
less of it — positional feature paths, globs, or directories, plus `--tag`
and `--scenario`. Selectors only narrow: they AND together, none can widen
what another excluded, and none resurrects a scenario the compiler excluded
by tag (`@wip` in the scaffold). A selector that matches nothing is refused
(exit 2) with what *is* in scope listed, never run as a green over an empty
set — and a green filtered run certifies nothing by itself: a set is green
only when every member passed in one unfiltered run. exec.md *Selecting what
runs* carries the rules and the red-fix loop they exist for.

A project can also declare one **warm-up** (`warmup` in `createAttestApp`'s
config): a disposable, RunPlan-shaped scenario `exec` runs through the real
session path before fan-out, so a cold system under test is warmed by a probe
rather than by the first real scenario. If it fails, the round is blocked
(exit 2) with the failed check named and nothing dispatched; it never appears
in the run report. exec.md *Warming the path before fan-out* has the shape.

Every command that needs an app discovers it the same way (`--app`, else cwd only)
and every command is non-interactive: it returns a documented exit code and
writes diagnostics to stderr rather than throwing.

## Exit-code vocabulary

Stable across every command; a wrapper script can branch on these without
parsing stderr:

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | OK | Compile/verify succeeded, `init` scaffolded a project, or `exec`'s run verdict was `passed`. |
| 1 | USAGE | Unknown command or bad CLI option. |
| 2 | INFRA | App failed to load, a compile defect, no/invalid session backend, a backend or session daemon fault, `init` refusing to overwrite an existing project, or another I/O failure. |
| 3 | STALE | Compiled artifacts don't match the current corpus (`verify`, or `exec`'s freshness gate refusing to run). |
| 4 | RUN_FAILED | `exec` ran to completion but the run verdict was not `passed` — a genuine scenario failure, not an infrastructure problem. |

Codes 2 and 4 are deliberately different: 2 means the harness could not do its
job (nothing was learned about the system under test), 4 means it did its job
and the system under test failed a scenario. See review.md for how `exec`
tells the two apart at run end.

## Where evidence lands

The run report is written to `<evidence.runsRoot>/<runId>/run-report.json`
(`.attest/runs` is a common choice, but it's a required config field with no
schema default — read `evidence.runsRoot` rather than assuming the path).
`attest exec` prints its exact location on stdout as the run's last two
lines:

```text
run <runId>: <finalizeStatus>
report <path/to/run-report.json>
```

Runs older than the newest five become `<runId>.attestpack` after an `exec`.
`attest report <runId>`, `export` and `exec --rerun` open one by themselves.
Before reading an older run's files yourself (its screenshots, say), run
`attest unpack <evidence.runsRoot>/<runId>.attestpack`. Set
`evidence.plainRuns` to a number, or to `"all"`, to change how many stay files.

Session-captured evidence (screenshots, DOM snapshots, subprocess output,
request/response transcripts) is referenced from the report by relative path,
never inlined and never absolute — see review.md for the shape and for how
secret values are kept out of it.

## When to open which reference

| Doing this | Open |
| --- | --- |
| Onboarding a repo with no Attest project: the first suite, run, publish, issues and fix prompt, end to end | [references/onboarding.md](references/onboarding.md) |
| A quick taste: one feature file for the last big UI change, run in a real browser, no publishing | [references/onboarding.md#quick-taste](references/onboarding.md#quick-taste) |
| Drafting a suite, above all the first one; choosing which scenarios to write and how small | [references/scenarios.md](references/scenarios.md) |
| Writing or fixing a `.feature`, a business-action/verification `.md`, or `personas.md`; debugging a compile error or an "ambiguous step" failure | [references/compile.md](references/compile.md) |
| Writing or fixing a driver verb; choosing between the cli/web/rest-api executors; a web act failing "No action found"; making report rows readable | [references/drivers.md](references/drivers.md) |
| Writing a custom executor, publishing one as an npm package, or installing a community executor package | [references/executors.md](references/executors.md) |
| Running `attest exec`; adding/configuring a session backend; debugging a boot, handshake, staleness, or "no session backend configured" failure | [references/exec.md](references/exec.md) |
| Reading a `run-report.json` or `attest report`; deciding whether a red run is an assertion failure, an infrastructure fault, or a staleness refusal | [references/review.md](references/review.md) |
