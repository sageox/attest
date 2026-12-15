# Your first Attest test in your repo

Get a real Chromium BDD test written, running, and producing visual evidence in an existing repository in a few minutes — then optionally publish the run to SageOx for your team to review.

> **Before you start:** You need **Node.js 22.15+**, **Apple Silicon macOS**, or **ARM64 or x86-64 Linux with `/dev/kvm`** ([other hosts](platforms.md)), and a coding agent (Claude Code, Codex, or similar). Deterministic browser checks need **no LLM API key**.

## 1. Install Attest

From the root of your repository, install `@sageox/attest` using your package manager:

```bash
npm install @sageox/attest
```

*(Using pnpm or yarn? Run `pnpm add @sageox/attest` or `yarn add @sageox/attest` instead.)*

Installing downloads no host browser — real Chromium ships inside the Attest session image.

## 2. Initialize Attest

Scaffold `tests/bdd/` and install the Attest agent skill in your repo:

```bash
npx --no-install attest init
```

*(Using pnpm or yarn? Run `pnpm exec attest init` or `yarn attest init`. Keep `--no-install` with `npx` — an unrelated package named `attest` exists on npm.)*

If this is your first time running Attest on this machine, install [Shuru](https://github.com/superhq-ai/shuru) (the microVM sandbox) and build the Chromium base image once (~2 minutes; skip if already done):

```bash
# Apple Silicon macOS:
brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru
# ARM64 or x86-64 Linux with /dev/kvm (instead of Homebrew):
# curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh

node_modules/@sageox/attest/scripts/attest-base/build.sh
```

*(Under Yarn, this build script requires `node_modules` mode rather than Plug'n'Play.)*

## 3. Tell your coding agent to write and run a test for your latest UI change

Open your repository in your coding agent and paste this prompt:

```text
Use the installed Attest skill to inspect the latest UI change in this repo (check recent git commits or uncommitted changes), create an Attest BDD test for it under tests/bdd/, compile strictly, and run it in real Chromium with `npx --no-install attest exec --app tests/bdd --report`. Prefer deterministic web actions so no model API key is needed.
```

If your app needs a running URL, export `APP_URL=https://...` — or, for a plain-HTTP local dev server, bind it to `0.0.0.0` (e.g. `vite --host` or `next dev -H 0.0.0.0`) and replace `allowHosts` with `allowAllHosts: true` in `tests/bdd/attest.server.ts` (which grants the session unrestricted network access).

## 4. Open the Attest report

Open the latest run's HTML report in your browser — no run ID needed:

```bash
npx --no-install attest report --app tests/bdd
```

Every run writes a self-contained, offline report under `tests/bdd/.attest/runs/<run-id>/` (the exact run ID and report path are printed at the end of `attest exec`):

| Path | What you'll find |
|---|---|
| `tests/bdd/.attest/runs/<run-id>/report/index.html` | **Open this in your browser** — run summary with pass/fail verdicts, durations, and links to each scenario |
| `tests/bdd/.attest/runs/<run-id>/report/scenarios/*.html` | Per-scenario pages — expand any Gherkin step to see sub-actions, checks, and Chromium screenshots |
| `tests/bdd/.attest/runs/<run-id>/run-report.json` | Machine-readable verdicts, diagnostics, and evidence references |
| `tests/bdd/.attest/runs/<run-id>/scenarios/` | Original Chromium PNG screenshots and logs (keep alongside `report/` if you copy or zip the run) |

## 5. Upload the run to SageOx (optional)

Local HTML reports are great on your laptop. When you want to share visual test evidence with your team on [SageOx](https://sageox.ai) — for PR review, design sign-off, or a permanent record — freeze the run and publish it with the `ox` CLI (requires `ox login` and `ox init` in your Git repository).

First, set `RUN_ID` to the run ID printed by `attest exec` or `attest report`:

```bash
export RUN_ID="<your-run-id>"
```

Export (freeze) the run into an empty directory:

```bash
node --input-type=module -e '
  import { exportFrozenRun } from "@sageox/attest";
  await exportFrozenRun({
    runDir: `tests/bdd/.attest/runs/${process.env.RUN_ID}`,
    outDir: `tests/bdd/.attest/exports/${process.env.RUN_ID}`,
  });
'
```

Open `tests/bdd/.attest/exports/$RUN_ID/report/index.html` to double-check what you are sharing — Attest masks known secrets in text logs, but screenshots show the actual page pixels and are never masked ([pre-sharing checklist](redaction.md#before-you-share-a-run)).

Then publish the frozen export to SageOx:

```bash
ox attest publish \
  --from "tests/bdd/.attest/exports/$RUN_ID" \
  --out "tests/bdd/.attest/publications/$RUN_ID" \
  --open
```

- `--from` points at the frozen export directory (`ox` publishes frozen exports only and never reconstructs a report from current files).
- `--out` stores the deterministic archive and a durable resume journal — if an upload is interrupted, re-run `ox attest publish` with the same paths to resume instead of restarting.
- `--open` opens the published report in SageOx when processing finishes (pass `--json` instead in CI scripts for machine-readable output).

See [Exporting a run](publishing.md) for the export layout and options.

## Want to learn more?

If you want to understand how Attest works under the hood — how Gherkin scenarios map to step definitions, TypeScript drivers, and Chromium checks — walk through the hands-on **[Getting started guide](getting-started.md)** (~10 minutes, zero external dependencies, and you watch Attest catch a real bug).

When you're ready to go deeper, explore the rest of the documentation:

- **[All Attest guides](README.md)** — full categorized documentation index
- **[CLI reference](cli.md)** — every command, scenario selector (`--tag`, `--scenario`), live dashboard, and CI exit code
- **[Web actions reference](web-actions.md)** — deterministic clicks, fills, waits, and DOM inspections, plus opt-in AI `act` and `extract` steps
- **[Executor catalog](runner-catalog.md)** — testing browsers (`web`), CLIs (`cli`), terminal programs (`tui`), REST APIs (`rest-api`), rendered screens (`screen`), and LLM rubric checks (`judge`)
- **[What Attest masks in evidence](redaction.md)** — secret redaction rules and pre-sharing checklist
- **[Glossary](glossary.md)** — one-line definitions for every Attest term
- **[Platforms, status and known limits](platforms.md)** — supported hosts and bringing your own sandbox backend
