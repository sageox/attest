# CLI reference

Every `attest` command, what it writes and how it exits. First run: [Getting started](getting-started.md). Terms: the [glossary](glossary.md).

```bash
npx --no-install attest --version   # print the installed version
npx --no-install attest --help      # usage: commands, options and exit codes
```

`attest <command> [options]`

| Command | What it does |
|---|---|
| [`init [dir]`](#attest-init) | Scaffold a runnable project in `[dir]` (default: here) |
| [`compile`](#attest-compile-and-attest-verify) | Compile the scenarios into plans and a selection manifest |
| [`verify`](#attest-compile-and-attest-verify) | Check whether the compiled output is fresh for the current scenarios |
| [`exec`](#attest-exec) | Check freshness, then run scenarios and write a run report |
| [`report [run]`](#attest-report) | Build the static HTML report for `[run]` (newest by default) and open it |
| [`export <run>`](#attest-export) | Write a run as a publication package under `--out <dir>` |
| [`baseline [run]`](#attest-baseline) | Record a device run's uncovered controls as the accepted baseline |
| [`prune`](#attest-prune) | Remove sandboxes left behind by interrupted runs |

Also: [How the CLI finds your app](#how-the-cli-finds-your-app) · [Rerun what failed](#rerun-what-failed) · [In CI](#in-ci) · [Where a run's files go](#where-a-runs-files-go) · [Options](#options) · [Exit codes](#exit-codes)

## How the CLI finds your app

Every command except `init` loads `attest.server.ts` from the **current directory only**, or from `--app <path>` (the file, or the directory holding it). Parent directories are not searched: they may be shared with other users, and loading an app executes its code. To use an app elsewhere, pass an explicit `--app` path you trust.

- A scaffolded project keeps its app in `tests/bdd/`: from the repository root every command takes `--app tests/bdd`; from inside `tests/bdd/`, no flag.
- `attest report` needs no app when you name a run directory or pass `--runs-root` ([details](#reading-a-run-from-another-machine)).
- The examples use `npx --no-install attest`, which runs the copy your project installed. `pnpm exec attest` and `yarn attest` work the same way. Why not a bare `npx attest`: see [Install](../../README.md#install).

## `attest init`

```bash
npx --yes @sageox/attest init            # scaffold in the current directory
npx --yes @sageox/attest init ./tests    # or in a directory it creates
```

`init` is the one command that needs nothing installed yet, so copy the scoped form. In a project that already depends on Attest, `npx --no-install attest init` does the same.

### What it writes

| Path | Contents |
|---|---|
| `tests/bdd/attest.server.ts` | The app entry, with a **registered backend** when the host can run one |
| `tests/bdd/acceptance/` | Personas and two sample scenarios against the built-in executors |
| `tests/bdd/scripts/session-image.sh` | A stub for layering your own session image |
| `tests/bdd/README.md` | A project README |
| `package.json` | Names this exact Attest version |
| `.gitignore` | Ignores generated directories |
| `.claude/skills/attest/`, `.agents/skills/attest/` | The Attest agent skill, the same bytes for Claude Code (`.claude`) and Codex-style agents (`.agents`) |

The last three rows are at the target root. The rest sits under `tests/bdd/`, so the scaffold drops cleanly into an existing repository.

One sample is a CLI check that needs no model and runs out of the box. The other is a web scenario that drives a real browser at your app. It is tagged `@web` and excluded by `compiler.excludedTags` until you turn it on, because it needs your app and a model key. `attest exec --tag @web` before then tells you where the switch is.

Session network access is an allowlist: the model provider's API, plus your app's host when `APP_URL` is HTTPS.

### It never overwrites

| Already there | What `init` does |
|---|---|
| `attest.server.ts` | Aborts the whole command with exit 2; nothing is written |
| `package.json` | Leaves it alone and prints, to stderr, the exact fields to add. A merge would have to guess your version policy and rewrite scripts `init` knows nothing about |
| `.gitignore` | The one exception: adds missing entries. Adding them twice changes nothing |
| Any other file | Reports it as kept |

### It never half-writes

Each file is written as a temporary file beside its target, then renamed, so a failure part-way through, such as a full disk, leaves every path untouched or complete. The app entry is written last, so an interrupted run leaves no `attest.server.ts`: fix the cause and run `attest init` again, and it writes only what is missing.

### On a host the bundled backend cannot run

On anything but Apple Silicon macOS, or ARM64 or x86-64 Linux with `/dev/kvm`, `init` does **not** write `shuruProvider({})`, which would type-check, install cleanly, and fail on the first `attest exec`. It writes a comment instead, naming the platform it was scaffolded on and the two ways forward: move to a supported machine, or [supply your own backend](platforms.md#sessions-and-backends). `attest compile` works everywhere either way.

## `attest compile` and `attest verify`

```bash
npx --no-install attest compile
npx --no-install attest verify
```

- **`compile`** reads your corpus (the feature files plus the business actions, verifications and personas they use) and writes one compiled plan per feature file, plus a selection manifest listing which scenarios will run.
- **`verify`** exits 3 when the compiled output no longer matches the corpus: a cheap CI check for a forgotten recompile.

### Which scenarios are left out

`compile` prints how many scenarios it selected and excluded. It excludes a scenario for:

- **A tag.** Any tag listed in `compiler.excludedTags` in `attest.server.ts`. The app file must set that key; `attest init` writes `["@wip", "@web"]`.
- **A step that matches nothing.** Each such scenario gets a warning on stderr naming the feature, the scenario and the step. By default the scenario is dropped and the command still exits 0.

**Use `attest compile --strict` in CI.** It rejects unmatched-step exclusions with exit 2, before any plan or manifest is written, so a typo cannot quietly remove a scenario from a green run. Tag exclusions stay allowed.

### Alias syntax

The phrases a step can match are listed in the front matter of business-action and verification files, as YAML strings (wrapped quoted strings and folded blocks included) in a flat list or a map of bucket names to lists. Invalid YAML or an invalid structure fails compilation and names the file.

## `attest exec`

```bash
npx --no-install attest exec
```

```text
run run_…: started
[1/2] passed   features/auth/login.feature › Sign in  3.1s
[2/2] failed   features/auth/login.feature › Sign in with a wrong password  4.2s
run run_…: failed
report …/.attest/runs/run_…/run-report.json
scenarios: 1 passed, 1 failed, 0 unknown, 0 skipped
failed   features/auth/login.feature › Sign in with a wrong password — …
```

In order, `exec`:

1. Checks the compiled plans are fresh for the current corpus; exits 3 if not.
2. Starts the [system under test](#starting-the-system-under-test), if the project declares one.
3. Runs the warm-up, if the project declares one.
4. Prints `run <id>: started`, then starts a session per persona on the configured [backend](platforms.md#sessions-and-backends) and runs the selected scenarios.
5. Writes `run-report.json`, prints its path, and ends with a [summary](#progress-and-the-summary).

### Selecting scenarios

`exec` runs every compiled scenario by default. Narrow it with:

| Selector | Meaning |
|---|---|
| Positional scope | A `*.feature` path, a glob over the feature tree (`features/auth/*.feature`), or a directory (`features/auth`) |
| `--tag <tag>` | Scenarios carrying this tag. Repeatable; several tags are OR-ed. The leading `@` is optional |
| `--scenario <name>` | The scenario with exactly this name. Repeatable; several names are OR-ed. Use it to re-run one failing scenario |
| `--suite <name>` | A [named suite](#named-suites) from the app config |
| `--rerun <run>` | The scenarios that did not pass in an earlier run ([Rerun what failed](#rerun-what-failed)) |

Every kind is AND-ed with the others, and each prints what it admitted before the run starts (`selected --tag @smoke: 2 scenario(s)`).

- **A selector that matches nothing exits 2** and lists the tags or scenario names in scope, so a typo can never read as a green run over an empty set. Every `--scenario` name must match a runnable scenario.
- **Selectors only narrow.** None brings back a scenario the compiler excluded by tag.
- **Unselected scenarios never block a run.** Selection finishes before any scenario becomes a plan, so one the selectors left out cannot fail the run.
- **A green filtered run is not the whole set's verdict.** The freshness check always covers the whole corpus, but only the selected scenarios ran. Finish with one unfiltered run.

### Rerun what failed

```bash
npx --no-install attest exec --rerun run_…             # its failed and unknown scenarios
npx --no-install attest exec --rerun run_… --outcome failed
```

- **`<run>` is a run id or a run directory.** Its `run-report.json` decides what runs, matched by each scenario's stable id.
- **Nothing to rerun exits 0** and creates no run: `nothing to rerun: run_… had no failed or unknown scenarios`.
- **A scenario gone from the corpus exits 2**, named, and nothing runs. A rename counts as gone.
- **An Examples row that changed since that run exits 2**, named. Rows are found by position, so a reordered or edited table, or two rows that read alike, could rerun the wrong example. Rerun it with `--scenario`.
- **`--outcome`** takes a comma list of `failed`, `unknown` and `skipped`. Default: `failed,unknown`.

### Named suites

A suite names a selection once, in the app config, so CI and people run the same set:

```ts
createAttestApp({
  // ...
  suites: {
    smoke: { tags: ["@smoke"] },
    auth: { scope: ["features/auth"], tags: ["@critical"] },
  },
});
```

- **`attest exec --suite smoke`** applies it. Each field narrows like the matching selector; `scope` resolves against the acceptance root, wherever you run from.
- **A suite ANDs with the CLI selectors.** `--suite auth --tag @slow` runs the auth scenarios tagged both `@critical` and `@slow`.
- **An unknown name exits 2** and lists the suites the config defines.
- **Every name in `scenarios` must match** a runnable scenario within the suite's own `scope` and `tags`. Otherwise `exec` exits 2 naming the suite and the missing names, so a renamed scenario cannot silently leave it.

### Starting the system under test

`exec` can start your app on the host and stop it when the run ends:

```ts
createAttestApp({
  // ...
  systemUnderTest: {
    command: "pnpm",
    args: ["dev"],
    cwd: new URL("../../", import.meta.url),
    env: { PORT: "3000" },
    ready: { url: "http://localhost:3000/health" },
  },
});
```

| Step | What happens |
|---|---|
| Start | After every refusal check, before the warm-up. `command` runs directly, never through a shell |
| Ready | `ready.url` is polled from the host until it answers 2xx or 3xx. Default wait: `timeoutMs: 120000` |
| Not ready | Exit 2 with the last 20 lines of its output. A command that exits first fails at once |
| Stop | On every exit, Ctrl-C included: SIGTERM to its process group, SIGKILL 5 s later. Ctrl-C during the ready wait ends it at once, and no scenario runs |

- **Its output goes to `<runsRoot>/system-under-test.log`**, overwritten by each `exec`.
- **Environment:** yours plus `env`. Approved secret values are never added.
- **`reuseExisting: true`**: if `ready.url` already answers, `exec` uses it and starts or stops nothing.
- **Already answering without it:** `exec` exits 2 before starting anything, since the run would test whatever serves there. Stop that server, or set `reuseExisting: true`.
- **Networking is unchanged.** Each session must still reach `session.baseUrl` as it would if you had started the app yourself.
- **`cwd`** defaults to the directory holding `attest.server.ts`; a relative string resolves against it.

<details><summary>Limits: Windows, launchers and <code>kill -9</code></summary>

- On Windows a process cannot be stopped with its children as a group, so `exec` refuses to start one. Start it yourself and set `reuseExisting: true`.
- `command` must stay in the foreground for the whole run. A launcher that daemonizes, like `docker compose up -d`, exits at once and fails the start.
- A `SIGKILL` of `attest` itself cannot be caught. Only then can the system outlive the run.

</details>

### Real browser or simulator

Web scenarios run in the **real browser inside the session by default**. The backend must declare `capabilities.supportsRealBrowser`; the bundled Shuru backend does, because its session image carries Chromium. Otherwise `exec` refuses before starting any session and names `--dry-run` as the way out.

`--dry-run` runs web scenarios through a deterministic simulator instead: no browser, no model, no network. This repository's own CI runs that way. The simulator covers `goto`, `act`, `extract` and `waitFor`; the other web actions (`click`, `fill`, `press`, `inspect`, `waitForURL`, `setInputFiles`) need a real browser. The run report records the mode as `browser.mode: "real" | "simulated"`.

On Shuru, a real-browser session is refused, before any VM boots, when its `baseUrl` is HTTPS on the default port and on a host one of its approved secrets is bound to. The message names the secret and the host. Pages in the session's browser [cannot use a bound secret](web-guarantees.md#known-limits), and the browser refuses the connection that would carry it, so the app could not load. Take the host out of the secret's `hosts`, or serve the app from a host no secret is bound to and send the secret from server-side code.

### Warm-up

A project can declare one warm-up (`warmup` in the `createAttestApp` config): a disposable scenario that `exec` runs through the real session path before the others, so a probe, not the first real scenario, warms a cold system under test.

If it fails, `exec` exits 2 with the failed check named and runs nothing. The warm-up never appears in the run report.

### Watching a run

`exec` hosts a live dashboard for its own run; there is no separate server to start.

| Dashboard | Behaviour |
|---|---|
| Address | An ephemeral port on `127.0.0.1`, printed as `dashboard http://127.0.0.1:<port>` before the first session starts. The listener closes when the run ends |
| Default | **On in a terminal, off when stdout is piped**, so CI logs stay clean and no port is bound on a shared build machine. `--serve` and `--no-serve` override that either way |
| `--open` | Also opens your browser. Implies `--serve` |
| `--serve-port <n>` | Pins the port, for a URL that survives across runs (a bookmark, a port forwarded out of a container). Implies `--serve`. If the port is taken, `exec` warns and runs without a dashboard; the run does not fail |

The page reads one endpoint, `GET /v1/events?since=<seq>`: the run's whole event journal replayed from `<seq>`, then the live tail, then a clean close when the run finishes. Opening the URL late, or reloading, shows the entire run.

The dashboard only observes. It can read the run's event stream and never write to it, and killing it mid-run leaves the run and its report unchanged.

### Progress and the summary

- **`run <id>: started`** is printed as soon as the run exists, before any scenario runs. Find its directory early, or `tail -f` its [event journal](#the-event-journal).
- **One progress line per scenario as it finishes**, always on stderr, terminal or piped: `[3/12] failed   <feature> › <scenario>  4.2s`. `--quiet` drops them.
- **The run ends with a summary**: a count line, then one line per non-passing scenario, failed first, then unknown, then skipped, each with its first error clipped to one line.

### JSON for scripts

`exec --json` prints **exactly one JSON object** on stdout when the run ends. Every human line moves to stderr, so `stdout` pipes straight into `jq`:

```json
{
  "version": 1,
  "runId": "run_…",
  "finalizeStatus": "failed",
  "reportPath": "/…/.attest/runs/run_…/run-report.json",
  "exitCode": 4,
  "counts": { "passed": 11, "failed": 1, "unknown": 0, "skipped": 0 },
  "scenarios": [
    {
      "scenarioInstanceId": "features-auth-login-…",
      "feature": "features/auth/login.feature",
      "name": "Sign in with a wrong password",
      "outcome": "failed",
      "reason": "…"
    }
  ]
}
```

- **`scenarios` lists every scenario** in report order. `reason` is the first error, clipped to one line, and is absent when there is none.
- **`exitCode` is the process exit code.** It is printed whenever the run wrote its report, so exits `0`, `2` and `4` all carry it.
- **No run, no JSON.** A refusal before the run, or `--rerun` with nothing to rerun, prints none; branch on the exit code.
- **Validate it with `execSummarySchema`**, exported by `@sageox/attest`. Within version 1 fields are only added, so a reader should ignore fields it does not know.

### The event journal

Each run streams its events to `<runsRoot>/<runId>/events.jsonl` as it goes: one JSON event per line, each with a `seq` counting from 1 and a `ts`. Follow it with `tail -f`.

| Kind | When |
|---|---|
| `run-started` | The run exists; carries its features, network posture and engine |
| `scenario-started`, `scenario-finished` | A scenario begins; it ends with its outcome |
| `session-ready` | A persona's session is up |
| `step-started`, `step-finished` | A Gherkin step begins; it ends with status and duration |
| `operation-finished` | One verb call inside a step, with its envelope and checks |
| `evidence-pulled` | Evidence copied out of a session into the run directory |
| `run-finished` | The verdict and duration |

- **`run-report.json` stays the durable record** ([ADR-007](../adr/007-the-runner-is-the-single-writer-of-an-event-journal.md)). Read the journal to follow a run, the report to judge one.
- **A failed journal write stops journaling, not the run.** The file is then a prefix of the run, and the report says so with an `attest.runner.journal-write-failed` diagnostic.
- **Event shapes carry no version.** They are read by the release that wrote them; for a stable contract, read the report.
- **`envelope.diagnosticsShared: n`** in an `operation-finished` line means the envelope's diagnostics are the first `n` entries of that operation's `diagnostics`. They are written once because response bodies ride in them.

### In CI

```bash
npx --no-install attest compile --strict --app tests/bdd
npx --no-install attest exec --app tests/bdd --suite smoke --json --export attest-export > attest-summary.json
```

- **Gate on the exit code**, as always: `4` a scenario failed, `2` infrastructure.
- **`--export <dir>`** writes the [publication package](#attest-export) once the run ends, whatever its verdict. An export failure warns and never changes the exit code.
- **Piped, `exec` serves no dashboard** and opens nothing. Progress lines still stream to stderr, so a long job shows signs of life.

## `attest report`

Builds a **static HTML report** for a run and opens it.

```bash
npx --no-install attest report                    # the newest run
npx --no-install attest report run_…              # a run id
npx --no-install attest report /tmp/artifact/run_…   # a run directory
```

It prints `report <path>`, `run <id>: <status>` and `scenarios <passed>/<total> passed`, plus `html <path>` for the run page and `pages <dir>` for the per-scenario pages.

In a terminal the run page opens in your browser. With stdout piped, `report` prints the paths and opens nothing; `--open` forces it. `attest exec --report` builds the same report the moment a run ends.

### Reading a run from another machine

Naming a run **directory** needs no project. A run directory carries everything the page is built from, so an unpacked CI artifact renders on a machine with no `attest.server.ts`, or a different version of it.

A bare run id or no operand loads the app for one question only: where the runs root is. `--runs-root <dir>` answers that too. Loading the app runs its `attest.server.ts`, so:

- Use the bare form only inside a project you trust.
- For an artifact you did not build, pass `--runs-root <dir>` or the run directory, and no project code runs.
- A mistyped directory path is read as a run id, which loads the app in the current directory. Check the path exists.

### What is in the report

The report lands inside the run directory it describes:

```text
<runsRoot>/<runId>/report/index.html                            the run page
<runsRoot>/<runId>/report/scenarios/<scenarioInstanceId>.html   one page per scenario
```

- **The run page is an index**: per scenario, its verdict, its name linked to its own page, duration, cost, diagnostics count and the first line of its failure. It stays small however much evidence a run captured.
- **A scenario page carries the detail**: the scenario name, its feature, the outcome, the session status, and the run's browser and network settings, with a link back.
- **Screenshots are linked, logs are embedded.** Screenshots load by relative path from the run's own evidence directory, so a capture that several steps show is stored once. Log tails are embedded, up to 32 MB per page; anything larger is linked the same way.
- **The report travels with its run directory.** Copy, zip or upload the whole run directory and every image and link still resolves; `report/` on its own shows no screenshots. The pages run no script and load only the run's own screenshots, so they read the same offline.
- **Review a run before you share it.** Look at its screenshots, logs and run metadata first. Web page screenshots capture the page as shown and are never masked, and text masking has limits; use synthetic data for anything public. [Before you share a run](redaction.md#before-you-share-a-run) has the checklist and [Masking rules](masking-rules.md) the full rules.

### Summary only

`--no-html` prints the summary and writes nothing into the run directory. Use it for a CI artifact you unpacked read-only, or a script that only wants the three lines. A page that renders but cannot be written is reported on stderr, and stdout still carries the verdict.

### A run that crashed

A run that crashed before writing `run-report.json` still gets a report, built from its event journal. The page leads with the step the run stopped after and a note that everything below is the first part of a run that never finished.

With no operand, `report` picks the newest run that finished. A crashed run is picked only when no run finished; name it to see it otherwise.

## `attest export`

```bash
npx --no-install attest export run_… --out ./attest-export
npx --no-install attest export /tmp/artifact/run_… --out ./attest-export
```

Writes a run as a publication package: `run.json`, the static report and the run's evidence. It is the same package as the SDK's `exportFrozenRun`.

- **`<run>` is a run id or a run directory.** As with `report`, a directory needs no project.
- **`--out <dir>` must be empty or absent.** Export never deletes or merges into files already there.
- **`--allow-incomplete`** exports a run that never wrote `run-report.json`, from its journal. Only use it once nothing is still writing to that run.
- **`--run-tag`, `--run-title`, `--run-device`, `--run-device-name`** [label the run](publishing.md#name-and-tag-a-run). Tags add to the ones given to `exec`; the others replace them.
- **Exit 0** when the package is written; **exit 2** with the reason otherwise.

## `attest pack` and `attest unpack`

Old runs take little space without you doing anything. When `exec` ends, runs older than the newest five are packed in the background, each into one `<runId>.attestpack`. Name a packed run to any command and it is unpacked first.

```bash
npx --no-install attest report run_…          # opens a packed run like any other
npx --no-install attest pack --old --keep 1   # pack now, leaving only the newest
npx --no-install attest pack run_… --remove   # pack one run
npx --no-install attest unpack .attest/runs/run_….attestpack
```

| 47 real runs from four projects | Before | After |
|---|---|---|
| The 27 older runs, packed | 178 MB | 17 MB |
| Everything, newest five of each project left as files | 372 MB | 212 MB |
| Everything, with `plainRuns: 2` | 372 MB | 91 MB |

- **Change how many stay plain files:** set `evidence.plainRuns` in the app config. A lower number saves more disk; `"all"` turns packing off.
- **Reading files directly:** a script or agent that opens `.attest/runs/<runId>/…` itself must run `attest unpack` first if the run is packed.
- **Each run stands alone.** A pack never refers to another run, so you can copy or delete any of them.
- **Left alone:** a run a command opened in the last hour, and an unfinished run until it has been silent for a day.
- **What comes back:** text byte for byte; a PNG with the same pixels and metadata, though its file bytes may differ. Export a run before packing it if something recorded its image hashes.
- **Deleted only when safe:** the run directory goes after its pack has been read back and matches it. `pack <run>` without `--remove` keeps it.
- **Refused:** a file over 512 MiB, and a damaged or truncated pack. `pack <run>` never replaces an existing pack.
- **Cost:** packing uses about 0.6 GB of memory at low priority, and took one to five seconds a run on average. Opening a packed run took half a second at the median and 11 seconds at most, on a busy laptop.

## `attest baseline`

```bash
npx --no-install attest baseline [run]
```

Writes `uncovered-controls.baseline.json` from a judged [device run](devices.md#the-uncovered-control-gate). `[run]` defaults to the newest.

- **Only shrinks.** Gaps already listed stay only if the run still finds them. A gap the file lacks is never added.
- **First time:** no file yet, so every gap is adopted.
- **Exit 0** when written. **Exit 1** when the run found gaps the file lacks; they are printed to stderr.
- **Exit 2** when the run was not judged (filtered, dry-run, simulated or not all passed) or has no device gate.

## `attest prune`

```bash
npx --no-install attest prune
```

Asks the configured backend to reclaim sandboxes left by runs killed hard enough, by a `SIGKILL` or a power loss: for the Shuru backend, a microVM and its instance data.

**Nothing runs it for you**, not at startup and not before a run. A backend cannot tell its own leftovers from the live sandbox of a concurrent run, and concurrent runs are ordinary: two `attest` processes in one CI job, or a developer running a suite beside a coding agent. An automatic prune would kill the other run's VM mid-scenario with no explanation. So pruning happens when a person types it, at a moment they know nothing else is running.

What it reclaims with Shuru:

| When | Reclaimed |
|---|---|
| Always | Attest's own staging directories |
| Shuru before 0.9.2 | Also `shuru prune`. From 0.9.2, Shuru frees a VM's instance data itself when the run ends, so `attest prune` skips that half and says so in one line |
| Never, by either | Disks an older Shuru left before you upgraded. They sit in `instances/` under Shuru's data directory (`~/.local/share/shuru` by default). Remove them while no VM is running. On a copy installed with the install script, `shuru upgrade` deletes that directory. On a Homebrew copy, where `shuru upgrade` refuses to run, delete it yourself |

A backend with no cleanup hook says so, and does not report a cleanup it did not perform. A project with no backend configured is told to configure one.

When a run could not reclaim a session itself, the run report says so with an `attest.runner.substrate-unreaped` diagnostic naming the session and this command. Attest retries a failed teardown twice, then reports the leak and moves on, so one stuck backend cannot stall every remaining scenario.

## Where a run's files go

`--runs-root` (default: `evidence.runsRoot` in the app config) decides where the run directory goes. It holds the run report, the event journal and the evidence captured in each session: subprocess transcripts, screenshots and page snapshots.

Attest copies evidence out of each session before teardown, so a backend that deletes its storage with the session (Shuru does) still yields its evidence. It lands in:

```text
<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/<ref path>
```

Identical files of 4 KB or more are stored once per run, as hard links, so several paths can share one file. Edit a copy, never the file in place. Copying a run with a tool that ignores hard links gives each path its own file again; `rsync -H` keeps them.

An `EvidenceRef` in the run report resolves against that path. It is **per session**, so two personas in one scenario never overwrite each other.

When a run is resumed:

- **The same session is read again.** The copy can only add bytes to what an earlier copy landed, so a dying session that serves a truncated read never destroys good evidence.
- **The scenario runs again on a fresh session.** Its capture replaces the abandoned attempt's. The `.attest-evidence-pull.json` file beside the persona directories records whose bytes are there.

A custom backend may also write its own captured output wherever its configuration says. The report and the dashboard read the copy under the runs root.

## Options

| Option | Applies to | Meaning |
|---|---|---|
| `--app <path>` | all but `init` | Path to `attest.server.ts` or its directory. Default: the current directory, with [no parent search](#how-the-cli-finds-your-app) |
| `--strict` | `compile` | Exit 2 on a scenario [excluded for an unmatched step](#which-scenarios-are-left-out), before writing anything |
| `--base-url <url>` | `exec` | Origin of the system under test. Default `http://localhost` |
| `--runs-root <dir>` | `exec`, `report`, `export` | [Where run directories go](#where-a-runs-files-go), relative to the current directory or absolute |
| `--var KEY=VALUE` | `exec` | Seed a substitution variable. Repeatable |
| `--tag <tag>` | `exec` | Run only [scenarios carrying this tag](#selecting-scenarios). Repeatable |
| `--scenario <name>` | `exec` | Run only [the scenario with exactly this name](#selecting-scenarios). Repeatable |
| `--suite <name>` | `exec` | Apply a [named suite](#named-suites) from the app config |
| `--rerun <run>` | `exec` | Run only what [did not pass](#rerun-what-failed) in that run |
| `--outcome <list>` | `exec` | With `--rerun`: which outcomes to rerun. Default `failed,unknown` |
| `--export <dir>` | `exec` | [Export](#attest-export) the run there when it ends |
| `--json` | `exec` | Print one [JSON summary](#json-for-scripts) on stdout; human lines go to stderr |
| `--quiet` | `exec` | No [progress lines](#progress-and-the-summary) |
| `--dry-run` | `exec` | [Simulate](#real-browser-or-simulator) web scenarios: no browser, no model, no network |
| `--sessions <n>` | `exec` | How many persona sessions run at once. Default 4; falls back to `ATTEST_SESSIONS`. A two-persona scenario takes two. Keep it at 12 or lower ([known limit](platforms.md#known-limits)) |
| `--serve` / `--no-serve` | `exec` | Host the [live dashboard](#watching-a-run), or never host it |
| `--serve-port <n>` | `exec` | Bind the dashboard to this port; implies `--serve` |
| `--open` | `exec`, `report` | `exec`: open the dashboard in a browser; implies `--serve`. `report`: open the page even when stdout is piped |
| `--report` | `exec` | Build and open the [static HTML report](#attest-report) when the run ends |
| `--no-html` | `report` | Print the [summary](#summary-only), write no page |
| `--runs-root <dir>` | `baseline` | Where to find `[run]`, as for `exec` |
| `--out <dir>` | `export` | Where the package goes; must be empty or absent |
| `--allow-incomplete` | `export` | Export a run that never wrote its report |
| `--run-title <text>` | `exec`, `export` | Name the run, in one line of at most 120 characters |
| `--run-tag <tag>` | `exec`, `export` | Tag the whole run, such as `nightly`. Repeatable, at most 20. Not `--tag`, which selects scenarios |
| `--run-device <slug>` | `exec`, `export` | What the whole run ran on: `macos`, `windows`, `linux`, `android`, `iphone` |
| `--run-device-name <text>` | `exec`, `export` | The same for a person to read, such as `Omarchy 4.6.0`. On `exec` it needs `--run-device` |
| `-v`, `--version` | | Print the installed version |
| `-h`, `--help` | | Print usage |

## Exit codes

Exit codes are stable and distinct, so a wrapper can branch on them.

| Code | Meaning |
|------|---------|
| `0`  | success: compile or verify is OK, `exec`'s run verdict is `passed`, `exec --rerun` found nothing to rerun, `export` wrote the package, or `report` read a run, whatever that run's verdict |
| `1`  | usage error: unknown command or option |
| `2`  | infrastructure fault: app load, compile, backend or I/O failure, `compile --strict` rejecting a scenario with an unmatched step, an `exec` run that did not pass although no scenario failed (a session teardown fault), a system under test that never became ready, a failed `export`, or `init` refusing to overwrite an existing project |
| `3`  | stale artifacts: `verify` found drift, or `exec` refused to run on stale plans |
| `4`  | scenario failure: `exec` ran and at least one scenario failed, or the [device gate](devices.md#the-uncovered-control-gate) failed a run whose scenarios all passed |

**In CI, gate on `exec`, not `report`.**

- `attest compile --strict` fails on a step that matches nothing; `attest exec` exits `4` when a scenario fails.
- `attest report` reads a failed run successfully and exits `0`, so its exit code is not a test verdict.
- Recipe: [In CI](#in-ci); see also [Use it in CI](../../README.md#use-it-in-ci).
