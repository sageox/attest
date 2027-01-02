# Platforms, status and known limits

Where Attest runs, what is not finished yet, and what installing it brings with it. Terms are defined in the [glossary](glossary.md).

## Status and supported hosts

Attest is **experimental and pre-1.0**: the CLI, config and report formats may change between minor versions.

| | macOS, Apple Silicon | Linux ARM64 or x86-64, with `/dev/kvm` | macOS Intel, Linux without KVM, Windows |
|---|---|---|---|
| Install, author scenarios, `attest compile` / `verify`, read reports (`attest report`) | Yes | Yes | Yes |
| Run scenarios (`attest exec`) with the bundled [Shuru](https://github.com/superhq-ai/shuru) microVM backend | Yes | Yes | No: [bring your own backend](#sessions-and-backends) |
| Web scenarios (real Chromium; AI steps optional) | Experimental | Experimental | No |

Every scenario runs inside a microVM, and Shuru boots one only on those hosts. Scenarios that hold no secret and share the same setup take turns in one microVM, each with its own browser; set the Shuru adapter's `sessionReuse: "off"` to give every scenario a microVM of its own. The option's doc comment lists what a shared one does not isolate. Shuru's Linux support, on either CPU, is experimental upstream. On Linux, your user must also be able to open `/dev/kvm`, usually by joining the `kvm` group; `attest init` and `attest exec` name the fix when it cannot. Everything up to running works wherever Node.js runs.

## Known limits

Known limits of this release:

- **On Linux, keep Shuru's data directory on btrfs or XFS.** Shuru clones each session's disk with reflinks; on ext4 it copies the whole image instead, which [Shuru's README](https://github.com/superhq-ai/shuru#readme) puts at about ten seconds per boot rather than one.
- **Windows is untested.** Nothing is run on Windows in CI or before a release, including opening a report. Expect rough edges and please report them.
- **Node.js 22.0 to 22.14 is untested.** Those releases load your app module through an older Node API that no test covers. Use Node.js 22.15 or newer.
- **About 16 or more sessions at once can fail a healthy step.** Past that, in-flight responses can exceed a fixed host budget and the step fails with "retry later" ([#4](https://github.com/sageox/attest/issues/4)). Keep `--sessions` at 12 or lower.
- **A short DNS stall inside a session VM fails the REST steps in flight** with a connect timeout, even though your app is healthy ([#3](https://github.com/sageox/attest/issues/3)). Re-run the scenario.
- **A session VM can abort at boot, rarely.** The scenario is then reported as `unknown`, not failed ([#2](https://github.com/sageox/attest/issues/2)). Treat `unknown` as "no verdict" and re-run it.

Security limits are in the [threat model](../security/threat-model.md#limits-what-attest-does-not-protect-against).

Web scenarios are experimental and run real Chromium inside each session microVM. Deterministic actions (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `setInputFiles`, `inspect`) require **no model API key** and no external model traffic. Opt-in AI actions (`act`, `extract`) additionally need a model API key and egress to your model provider, and the page under test runs in a session that holds that key binding. Read [what the web executor guarantees](web-guarantees.md) and [what Attest masks in evidence](redaction.md) before you point web tests at anything real.

## Sessions and backends

Each scenario runs in a session on the backend your project registers with `app.useSessionProvider(...)`, or the command fails. Attest has **no default backend**: a project that registers none gets a message naming the fix. It never falls back to running your tests in the host process, where there is no isolation and no network allowlist to enforce ([ADR-004, decision 11](../adr/004-backend-adapters-are-swappable-behind-one-contract.md#11-there-is-no-default-backend-a-session-runs-on-a-configured-one-or-the-command-fails)).

The isolated backend this package bundles is Shuru (`@sageox/attest/backends/shuru`), a microVM sandbox for Apple Silicon macOS and for ARM64 or x86-64 Linux with `/dev/kvm`.

**To drive something on a real machine**, such as a Windows desktop or a phone, use `hostSessionProvider` from `@sageox/attest/backends/host`. It runs sessions in this process, with no isolation and no network allowlist, so use a machine you can throw away. See [driving something a microVM cannot hold](writing-runners.md#driving-something-a-microvm-cannot-hold).

**For any other substrate you write the backend.** That means implementing the `SessionProvider` type exported from `@sageox/attest`. The contract is unstable before 1.0, and [ADR-004](../adr/004-backend-adapters-are-swappable-behind-one-contract.md) is its specification. The bundled backends under `src/backends/` are the working examples.

## What installing brings

- **`npm audit` findings.** A fresh install reports findings that arrive through [Stagehand](https://github.com/browserbase/stagehand), the browser automation library the web executor uses. The threat model lists them and explains why Attest does not reach the affected code: see [what `npm audit` reports](../security/threat-model.md#what-npm-audit-reports-after-installing).
- **A zod peer-dependency warning.** Attest pins zod 4, and `openai` (also through Stagehand) asks for zod 3. The warning is harmless to Attest. If you combine Attest's zod schemas with your own, use zod 4.
- **Stagehand 3.x and TypeScript.** The web executor is pinned to Stagehand 3.x; Stagehand 4 is a different SDK and is not supported yet ([#5](https://github.com/sageox/attest/issues/5)). TypeScript 5 is installed as a runtime dependency (about 20 MB), because Attest compiles your app module.
- **No host browser.** Installing Attest downloads no browser and does not install Playwright. Web scenarios run against the Chromium inside the session image ([ADR-006](../adr/006-chromium-ships-in-the-attest-base-image.md)), or through a deterministic simulator under `attest exec --dry-run`, so neither CI nor your laptop needs a browser installed.
