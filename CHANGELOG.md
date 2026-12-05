# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Attest reads the program status ([OSC 7501](https://www.superlogical.com/rex/docs/build/program-status))
  and program resume ([OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume))
  sequences a program prints, from every `cli` `run` and live process. They
  arrive as `raw.program`: the current status, every status record, the
  latest verified resume declaration, and counts of rejected reports.
  `cli.waitFor` takes `status: { state, kind?, id?, after? }` to wait on a
  program's own report instead of its output text. Each process gets its
  own `OSC7577_TOKEN`, so a program under test cannot register a resume
  command with the terminal Attest runs in, and Attest never runs one.
  See [What the program says about itself](docs/guides/live-cli-processes.md#what-the-program-says-about-itself).
- The web executor can present a persona's browser as a named device.
  `browser.device` sets one for every persona and `browser.devices` sets one per
  persona key; both take `"desktop"` (1440x900, fine pointer with hover, a Windows
  Chrome user agent) or `"phone"` (390x844, mobile layout, touch, no hover, an
  iPhone Safari user agent). Media queries such as `(hover: hover) and
  (pointer: fine)`, the request's `User-Agent` and `navigator.userAgent` see the
  device from the first request. The headless guest used to report no pointer or
  hover at all, so suites faked a device shape by hand. With neither key set the
  browser launches exactly as before. See
  [Choose the device a persona's browser presents as](docs/guides/web-actions.md#choose-the-device-a-personas-browser-presents-as).

## [0.0.23] - 2026-11-30

## [0.1.0] - 2026-12-04

Initial public release of Attest (`@sageox/attest`).

### Highlights

- **Gherkin scenarios as end-to-end tests**: plain `Given / When / Then` steps are matched to typed driver calls at compile time, so no model guesses what a sentence means.
- **One isolated sandbox per persona**: each user in a scenario gets their own filesystem, browser and allowlisted network, discarded when the scenario ends.
- **Built-in executors**: `web` (real Chromium, with opt-in AI steps), `cli`, `rest-api`, `screen` (email and terminal views) and `judge` (LLM text scoring), plus `defineExecutor` for your own.
- **Evidence for every step**: an offline HTML report with screenshots, HTTP exchanges and command transcripts, and a live dashboard while a run is going.
- **Secrets masked in text evidence**: values Attest is told about or learns are redacted from reports, logs and exports. Screenshots show the page as drawn; the [threat model](docs/security/threat-model.md) lists the guarantees and the known limits.
- **Built for coding agents**: `attest init` scaffolds a project that runs and copies in the Attest skill for Claude Code and other agents.
- **CLI**: `attest init`, `compile`, `verify`, `exec`, `report` and `prune`.
- **Exports for other tools**: `exportFrozenRun` freezes a run directory with `run.json` and `screens.json`.
- **Platforms**: Node.js 22.15 or newer, on Apple Silicon macOS or ARM64 Linux with `/dev/kvm`.

[0.1.0]: https://github.com/sageox/attest/releases/tag/v0.1.0
