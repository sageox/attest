# SageOx Attest

[![CI](https://github.com/sageox/attest/actions/workflows/ci.yml/badge.svg)](https://github.com/sageox/attest/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js 22.15+](https://img.shields.io/badge/node-22.15%2B-brightgreen)](#install)

**Give your coding agent a target it can see.** Describe the experience your users should have in plain-English Gherkin. Claude Code, Codex, Cursor, Antigravity, Pi or any coding agent builds until Attest proves it, with evidence for every step.

**Attest is a standalone, [MIT-licensed](LICENSE) open-source project.** Run tests on your machine or in CI and use `attest report` to open the offline HTML report. You can review every step without visiting SageOx or creating an account.

**Runs on** Apple Silicon macOS, or x86-64 or ARM64 Linux with `/dev/kvm`. [Intel Macs and Windows](docs/guides/platforms.md) can write and compile scenarios and read reports.

Each scenario runs as a real end-to-end test in its own isolated sandbox, against your web app, CLI, terminal program, REST API or an executor you write, and ends in a verdict with the evidence behind it.

**Optional team review on SageOx.** [Publish a run](docs/guides/getting-started-for-your-team.md#5-upload-the-run-to-sageox-optional) so your whole team can see where a journey broke and when it last passed. Use **Flows** to follow each person’s screens and **Paths** to see the routes your tests took through a page. [See a Home Assistant run on SageOx](https://sageox.ai/repo/repo_01a1be54-dc56-74f1-a213-f1e72c782e4f/attest?run=bdd_01a206d7-ce78-70dc-b899-c8e6b50c552a).

## What a scenario looks like

**1. Describe the behavior in plain Gherkin** (`acceptance/features/session-sanity.feature`). Each step names a persona — the user it acts as.

```gherkin
Feature: Session sanity

  Scenario: Robin verifies the session runtime
    When Robin runs a sanity command
    Then Robin should see the session release
```

**2. Inspect the run in a local HTML report.** These two pages come from a real Chromium run against a sample shop.

![Attest run page: the run verdict, totals, and one row per scenario with its own verdict and duration](docs/images/run-report.png)

*Run page: every scenario with its verdict, duration, and cost.*

![Attest scenario page: four Gherkin steps marked PASS, with the last step opened to show its screenshot, sub-actions and checks](docs/images/run-report-scenario.png)

*Scenario page: open any step to see the exact browser screenshot each action captured and the check it passed.*

## End-to-end testing for AI coding agents

- **A target for your coding agent:** A unit test tells an agent the code runs; a scenario tells it what the user must see. It iterates until the report proves it, and you review the evidence, not diffs.
- **Plain English anyone can read:** Scenarios are standard Gherkin (`Given / When / Then`). Product managers, designers, and reviewers read what the product should do; CSS selectors and plumbing stay in TypeScript drivers.
- **One isolated sandbox per persona:** Every user in a multi-user scenario gets their own filesystem, browser, and allowlisted network. Each scenario starts with a new browser and reset home and temp directories; [`sessionReuse: "off"`](docs/guides/platforms.md) gives every scenario a brand-new microVM.
- **Visual proof, not just green checkmarks:** Open the offline HTML report with `attest report` (or `attest exec --report`) to inspect the evidence for each step, such as a browser screenshot, an HTTP exchange, or a redacted command transcript.
- **Agents wire the plumbing:** The shipped Attest skill lets your coding agent write the step definitions and drivers; you write and review the Gherkin.

### Attest vs Playwright, Cucumber and asking the agent

What each gives the coding agent doing the work, and the person reviewing it.

| | Attest | Playwright | Cucumber | Asking the agent |
|---|---|---|---|---|
| **What you write** | Gherkin scenarios; your agent writes the step code with the shipped skill | Test code: selectors, actions and assertions | Gherkin, mapped to step-definition code you write | A prompt |
| **What it drives** | A real browser, CLIs, REST APIs, terminal programs, or an executor you write | Browsers and HTTP APIs | Whatever your step code calls | Whatever the agent tries |
| **Where it runs** | A microVM with an allowlisted network and a new browser for each persona in each scenario; clean scenarios without secrets reuse a microVM unless you set `sessionReuse: "off"` | Your machine or CI runner, with a fresh browser context per test | Wherever your step code runs | Inside the agent's own session |
| **What the agent gets back** | A verdict per scenario, with each step's evidence | Pass or fail per test, with the failing assertion | Pass or fail per step | Its own judgment |
| **What a reviewer opens** | An offline HTML report: each step's screenshot, HTTP exchange or redacted transcript | An HTML report, with screenshots and traces when enabled | A step-by-step report, plus anything your steps attach | The agent's summary; no recorded evidence |

## Executors

An executor is what a step drives. These are the most used; each links to its guide.

<!-- Up to 8 rows: built-ins first, then community packages by npm weekly downloads.
     The full list, with how to add yours, lives in docs/guides/runner-catalog.md. -->

| Executor | What it drives | Ships |
|---|---|---|
| [`web`](docs/guides/web-actions.md) | A real Chromium: click, fill, wait, inspect, opt-in AI steps | Built in |
| [`cli`](docs/guides/live-cli-processes.md) | Commands and long-running processes, with redacted transcripts | Built in |
| [`rest-api`](docs/guides/rest-targets.md) | HTTP APIs, with a recorded request ladder | Built in |
| [`tui`](docs/guides/terminal-programs.md) | Interactive terminal programs in a real PTY, screenshotted | Built in |
| [`screen`](docs/guides/rendered-screens.md) | Emails and terminal output drawn as screenshots | Built in |
| [`judge`](docs/guides/semantic-judgment.md) | Text scored by a language model against a threshold you set | Built in |

**Executor packages** drive one platform or device, each from its own repository:

| Package | What it drives | Status |
|---|---|---|
| [`attest-exec-ios-simulator`](https://github.com/sageox/attest-exec-ios-simulator) | An app on an iOS Simulator, on a Mac | Build from source |
| [`attest-exec-android`](https://github.com/sageox/attest-exec-android) | An app on an Android emulator | Build from source |
| [`attest-exec-windows`](https://github.com/sageox/attest-exec-windows) | Apps on a real Windows desktop | Experimental: build from source |
| [`attest-exec-physical-iphone`](https://github.com/sageox/attest-exec-physical-iphone) | A real iPhone or iPad, through a Mac | Early: build from source, no screenshots in reports yet |

**[See more…](docs/guides/runner-catalog.md)**: the full catalog, community packages, and [every package on npm](https://www.npmjs.com/search?q=keywords%3Aattest-executor). Building one? Read [Writing a custom executor](docs/guides/writing-runners.md).

## Getting started

- **Let your coding agent do it:** in your repo, paste this into Claude Code, Codex, Cursor, Antigravity, Pi or any coding agent. It sets up Attest, asks you five questions on one screen, then writes and runs your first tests.

  ```text
  Test this product the way our customers use it with Attest. Run `npx @sageox/attest init`, then follow the attest skill's onboarding. Never touch production. Ask me before publishing or filing issues.
  ```

- **Faster: a quick taste.** One set of scenarios for your last big UI change, run in a real browser, with no questions and nothing published:

  ```text
  Try Attest on the last big UI change in this repo. Run `npx @sageox/attest init`, then follow the attest skill's quick taste: one set of scenarios for that change, run in a real browser. Never touch production.
  ```

- **Step by step in your own repo:** **[Your first Attest test in your repo](docs/guides/getting-started-for-your-team.md)**: install Attest, run `attest init`, let your agent test your latest UI change, open the HTML report, and optionally upload it to SageOx.
- **Hands-on tutorial from scratch:** Follow the **[Getting started guide](docs/guides/getting-started.md)** to scaffold a project, run five browser scenarios in real Chromium (no model key required), inspect the screenshots, and watch Attest catch a bug (~10 minutes).

Requires **Node.js 22.15 or newer** and **Apple Silicon macOS**, or **ARM64 or x86-64 Linux with `/dev/kvm`** ([other hosts](docs/guides/platforms.md)).

**Status:** pre-1.0 and experimental. The CLI, config and report formats may change between minor versions ([status and known limits](docs/guides/platforms.md)).

## How a sentence becomes a test

A Gherkin step passes through three thin layers:

| Layer | File | What it owns |
|---|---|---|
| **1. Scenario** | `acceptance/features/*.feature` | Plain Gherkin (`Given / When / Then`) describing user behavior — what humans write and review |
| **2. Step definition** | `acceptance/business-actions/*.md`, `verifications/*.md` | Maps a Gherkin phrase onto a typed driver call and assertions, checked once at compile time |
| **3. Driver** | `acceptance/drivers/**/*.ts` | TypeScript verb functions that dispatch actions to a browser, CLI, REST API, or custom executor |

Step matching is deterministic pattern matching during `attest compile` — no model guesses what a sentence means. Ambiguous steps fail compile, and `--strict` fails on any unmatched step (without `--strict`, scenarios with unmatched steps are warned and skipped).

In day-to-day use, your coding agent writes layers 2 and 3 using the shipped Attest skill while you review the Gherkin and the HTML report.

<details>
<summary>See the step definition and TypeScript driver for the sample above</summary>

**Step definition** (`acceptance/business-actions/run-sanity-command.md`, comments trimmed):

````markdown
---
aliases:
  primary:
    - "{persona} runs a sanity command"
---

# Business Action: Run a sanity command

```yaml runspec=primary
version: 2
source:
  kind: action
  id: run-sanity-command
operations:
  - call:
      surface: smoke
      module: session
      verb: run
    body:
      note: first sanity check
    assert:
      - expr: ".data.ok == true"
        check: the sanity command completed inside the session
```
````

**TypeScript driver** (`acceptance/drivers/smoke/session.ts`, comments trimmed):

```ts
import type { CliRunAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async run(ctx: VerbContext, body?: { note?: string }) {
    const action: CliRunAction = {
      executor: "cli",
      kind: "run",
      payload: {
        command: "uname",
        args: ["-sm"],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "sanity",
      },
    };
    const outcome = await ctx.dispatch(action);
    return {
      ok: outcome.status === "completed" && outcome.raw.exitCode === 0,
      runtime: outcome.raw.stdout.trim(),
      note: typeof body?.note === "string" ? body.note : null,
    };
  },
};
```

</details>

Ready to try it on a real browser app? Follow **[Getting started](docs/guides/getting-started.md)**.

## Install

**Not the other "attest":** SageOx Attest is unrelated to the unscoped `attest` package on npm, and to GitHub's artifact attestations (`actions/attest`, `gh attestation`), which sign build provenance.

Requires **Node.js 22.15 or newer**. `@sageox/attest` is on the public npm registry with no token or registry config required:

```bash
npm install @sageox/attest    # npm
pnpm add @sageox/attest       # pnpm
yarn add @sageox/attest       # yarn
```

Run the installed CLI with `npx --no-install attest`, `pnpm exec attest`, or `yarn attest`.

> [!NOTE]
> **Keep `--no-install` with `npx`, and include the `@sageox/` scope.** Bare `npx attest` runs that unscoped npm package when `@sageox/attest` isn't installed, and `npx sageox/attest` (no `@`) is a GitHub repo shorthand.

Under Yarn Plug'n'Play, use `yarn attest …` (there is no `node_modules/.bin`).

To try the CLI without installing, run `npx --yes @sageox/attest --help` (pin `@sageox/attest@<version>` in CI scripts). Installing downloads no host browser — see [Platforms, status and known limits](docs/guides/platforms.md) for everything an install brings.

## Use it in CI

Compile strictly, then gate the build on `attest exec`:

```bash
npx --no-install attest compile --strict --app tests/bdd &&
  npx --no-install attest exec --app tests/bdd
```

- By default, `compile` warns and skips a scenario with an unmatched step. `--strict` exits `2` if a step matches neither a business action nor a verification; tag exclusions stay allowed.
- `attest exec` gives the verdict: it exits `4` when a selected scenario fails, and `2` for an infrastructure fault such as a sandbox that fails to start.
- `attest report` is for viewing a run, not gating CI: it exits `0` even on a failed run.
- `--json` prints one machine-readable summary, `--export <dir>` writes the publication package, and `--rerun <run>` retries only what failed ([In CI](docs/guides/cli.md#in-ci)).

See the full [exit code table](docs/guides/cli.md#exit-codes). For a complete GitHub Actions workflow, with the run uploaded as an artifact, see **[Run Attest in CI](docs/guides/ci.md)**.

## Commands

```text
attest <command> [options]

  init      scaffold a runnable project in [dir] (default: here)
  compile   compile the scenarios into plans and a selection manifest
  verify    is the compiled output fresh for the current scenarios?
  exec      check freshness, then run scenarios and write a run report
  report    build the static HTML report for [run] (newest by default) and open it
  export    write <run> as a publication package under --out <dir>
  prune     remove sandboxes left behind by interrupted runs
```

The CLI looks for `attest.server.ts` in the current directory only; pass `--app <path>` for an app elsewhere (parent directories are never searched because loading an app executes its code).

Exit codes are stable and distinct so CI and agents can branch on them: `0` passed, `1` usage error, `2` infrastructure fault, `3` stale compiled plans, `4` scenario failure.

Every command, option, and output path is in the **[CLI reference](docs/guides/cli.md)**.

## Coding agents

Attest ships an agent skill covering app discovery, the `compile → verify → exec → report` loop, exit codes, backends, and evidence triage.

`attest init` copies it to both conventional locations: `.claude/skills/attest/` (Claude Code) and `.agents/skills/attest/` (Codex-style agents).

To load it in Claude Code without scaffolding a project, install this repository as a plugin:

```text
/plugin marketplace add sageox/attest
/plugin install attest@sageox-attest
```

The plugin and the copied skill come from the same `skills/attest/` directory shipped in the npm package.

## Reports for other tools

`attest exec` writes a run report and its evidence to a local directory. To hand a finished run to another tool (a dashboard, archive, or CI viewer), export a self-contained directory with `exportFrozenRun`.

You can [host the exported report yourself](docs/guides/publishing.md). Copy the entire export directory so the screenshots load alongside the HTML.

## Documentation

### Start here

- [Your first Attest test in your repo](docs/guides/getting-started-for-your-team.md) — install Attest in an existing repo, let your coding agent create and run a BDD test for your latest UI change, inspect the local report, and optionally publish to SageOx
- [Getting started](docs/guides/getting-started.md) — write five Gherkin scenarios for a browser app, let your coding agent wire them in Chromium, inspect the screenshots, and catch a real bug
- [Glossary](docs/guides/glossary.md) — one-line definitions for every Attest term
- [Platforms, status and known limits](docs/guides/platforms.md) — supported hosts, known limits, and bringing your own backend
- [FAQ](docs/guides/faq.md) — LLM keys, exit codes, `unknown` verdicts, `/dev/kvm`, local dev servers, CI, and maturity

### Using Attest

- [CLI reference](docs/guides/cli.md) — every command, option, output path, and exit code
- [Run Attest in CI](docs/guides/ci.md) — a GitHub Actions workflow on a KVM runner, with the run kept as an artifact
- [Examples](examples/README.md) — runnable suites for a browser app, a terminal deploy tool, and Claude Code
- [Executor catalog](docs/guides/runner-catalog.md) — built-in `web`, `cli`, `tui`, `rest-api`, `screen`, and `judge` executors
- [Web actions reference](docs/guides/web-actions.md) — clicking, filling, waiting, inspecting, highlighting, and opt-in AI steps
- [Writing a custom executor](docs/guides/writing-runners.md) — author your own executor with `defineExecutor`
- [Terminal programs](docs/guides/terminal-programs.md) — the built-in `tui` executor: drive interactive terminal programs in a real PTY
- [Hyprland desktops](docs/guides/hyprland-desktops.md) — the `hyprland` executor, built in: drive a Hyprland desktop from inside its session

### Safety & architecture

- [What `web.*` actions guarantee](docs/guides/web-guarantees.md) — what a completed browser action proves, and where it stops
- [What Attest masks in evidence](docs/guides/redaction.md) — what is redacted, and what to check before sharing a run
- [Threat model](docs/security/threat-model.md) — trust boundaries, security guarantees, and known limits

Browse the full categorized index in **[`docs/guides/README.md`](docs/guides/README.md)**. To build and test Attest itself, see [Contributing](CONTRIBUTING.md); to report a vulnerability, see the [security policy](SECURITY.md). Release notes live in [CHANGELOG.md](CHANGELOG.md).

## This week in Attest

A poster of the last seven days of work on Attest, drawn by [SageOx](https://sageox.ai) from the project's public activity and kept up to date automatically.

[![SageOx Glance](https://sageox.ai/visual/wnr5Y8yjjTt8YVa7LXe0orUB5b5FhiWObUhP_QiAkwI/img)](https://sageox.ai/visual/wnr5Y8yjjTt8YVa7LXe0orUB5b5FhiWObUhP_QiAkwI)

## Get help

- **Questions and ideas:** [GitHub Discussions](https://github.com/sageox/attest/discussions)
- **Bugs and feature requests:** [GitHub Issues](https://github.com/sageox/attest/issues)
- **Security vulnerabilities:** report privately, as the [security policy](SECURITY.md) describes
- **Quick answers:** the [FAQ](docs/guides/faq.md)

## License

MIT © SageOx Inc. See [LICENSE](LICENSE).
