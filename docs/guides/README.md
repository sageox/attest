# Attest Guides

Start with one of the tutorials below, then jump to the executor or safety reference you need. Unfamiliar terms are defined in the [glossary](glossary.md).

## Start here

| Guide | What you will learn |
|---|---|
| [Your first Attest test in your repo](getting-started-for-your-team.md) | Fastest path for your team: install Attest, run `attest init`, let your coding agent test your latest UI change, open the HTML report, and upload to SageOx |
| [Getting started](getting-started.md) | Hands-on tutorial: write five Gherkin scenarios for a real browser app with no model key, let your agent wire them up, inspect screenshots, and catch a real bug |
| [Glossary](glossary.md) | One-line definitions for every term used across the docs, CLI, and source |
| [Platforms, status and known limits](platforms.md) | Supported hosts, current limits, what installing brings, and how to bring your own sandbox backend |
| [FAQ](faq.md) | Short answers: LLM keys, exit codes, `unknown` verdicts, `/dev/kvm` access, local dev servers, CI, and maturity |

## Built-in executors

See the [executor catalog](runner-catalog.md) for the full overview of the built-in executors.

| Guide | Executor | What it covers |
|---|---|---|
| [Web actions](web-actions.md) | `web` | Every browser action (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `setInputFiles`, `inspect`, `highlight`, plus opt-in AI `act` and `extract`) |
| [What `web.*` actions guarantee](web-guarantees.md) | `web` | What a completed browser action proves, when it fails loudly, and known limits |
| [Run on every device](devices.md) | `web` | Compare phone and desktop, the uncovered-control gate, the baseline, and one persona on two devices |
| [CLI commands that keep running](live-cli-processes.md) | `cli` | Interactive, long-lived subprocesses (`start`, `waitFor`, `write`, `waitForExit`, `stop`) alongside browser steps |
| [Multiple authenticated REST origins](rest-targets.md) | `rest-api` | Named REST targets, credential scopes, and `sensitiveResponse` |
| [Session files as REST bodies](rest-file-bodies.md) | `rest-api` | Uploading declared session fixtures over HTTP without reading bytes into driver code |
| [Binary REST bodies](rest-binary-bodies.md) | `rest-api` | Sending raw binary payloads in REST calls |
| [Browser sign-in for REST calls](browser-authenticated-rest.md) | `rest-api` + `web` | Borrowing the session browser's cookies for same-origin REST requests (`credentials: "browser"`) |
| [Terminal programs](terminal-programs.md) | `tui` | Driving interactive terminal programs in a real PTY: keystrokes, waits on screen text or OSC 7501 status, screenshots |
| [Hyprland desktops](hyprland-desktops.md) | `hyprland` | Driving a Hyprland desktop from inside its session: key chords, typed text, clicks, compositor state, screenshots |
| [Screens a browser does not show](rendered-screens.md) | `screen` | Capturing email and terminal (`tui`) views as screenshots |
| [Semantic judgment](semantic-judgment.md) | `judge` | Scoring text similarity with an LLM (0–10 score, inclusive threshold, usage metering) |

## Workflow, CLI and exports

| Guide | What it covers |
|---|---|
| [CLI reference](cli.md) | Every `attest` command, option, output layout, live dashboard, HTML report, `prune`, and exit code |
| [Run Attest in CI](ci.md) | A GitHub Actions workflow on a KVM runner: strict compile, exit-code gate, the run uploaded as an artifact, and a one-time retry of failures |
| [Session fixtures](session-fixtures.md) | Staging read-only host files into every session with `session.fixtures` |
| [Corpus snapshot](corpus-snapshot.md) | The `corpus-snapshot.json` written alongside every run report |
| [Exporting a run](publishing.md) | Freezing a run directory (`exportFrozenRun`) and building `screens.json` (`writeScreensDocument`) for external tools |

## Evidence safety and security

| Guide | What it covers |
|---|---|
| [What Attest masks in evidence](redaction.md) | What Attest treats as secret, what is masked per evidence channel, and a pre-sharing checklist |
| [Masking rules](masking-rules.md) | Exact shape-matching and recorded-body masking rulebook |
| [Threat model](../security/threat-model.md) | Trust boundaries, attacker model, security guarantees, `npm audit` analysis, and known limits |

## Extending and architecture

| Guide | What it covers |
|---|---|
| [Writing custom executors](writing-runners.md) | Authoring a new executor with `defineExecutor`, explained field by field with a full worked example |
| [Architecture Decision Records](../adr/README.md) | Why Attest is designed the way it is (surfaces, executors, backends, network allowlists, event journal) |
