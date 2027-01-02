# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Old runs can be packed into one small file.** `attest pack <run>` writes a
  finished run as `<run>.attestpack`, and `attest unpack` restores it. Six real
  runs came out 3 to 137 times smaller. Text returns byte for byte and
  screenshots with identical pixels. `--remove` deletes the run directory once
  the pack has been read back and matches.

### Changed

- **Older runs are packed automatically.** After an `exec`, runs past the newest
  five are packed in the background, each on its own, and every command that
  takes a run opens a packed one by id. 47 real runs went from 372 to 212 MB,
  and the 27 packed ones from 178 to 17 MB.
  Scripts that read an older run's files directly must run `attest unpack`
  first. Set `evidence.plainRuns` to change how many stay files, or to
  `"all"` to turn this off.
- **Exports and uploads are smaller.** Equal screenshots in a run share one file,
  which report links and `screens.json` both name. Screenshots in 45 real
  exports went from 226 to 159 MB. A script that builds an evidence path itself
  should read it from `screens.json` instead.
- **Image-heavy screenshots hold up a step for less time.** Web captures use
  Chromium's fast PNG mode, and the run recompresses the files after its last
  scenario. Pixels are identical. Inside a sandbox, image-filled 1920x1080
  screens went from about 480 to 200 ms; ordinary pages take 30 to 55 ms either
  way. The recompressed files were about 11% larger than before on 18 real
  screenshots; storing repeats once (below) saves more than that.
- **Runs take less disk.** Identical evidence files of 4 KB or more are stored
  once per run and once per export, as hard links; every ref keeps its own path.
  In a sample of 309 screenshots from four apps this removed 24% of the bytes.
  Edit a copy of an evidence file, not the file itself: a linked file changes
  everywhere it appears.
- **Smaller run records.** `run-report.json` and `corpus-snapshot.json` put each
  operation or scenario on one line (about a third smaller, same JSON). The
  event journal writes a response's diagnostics once (43% smaller on the same
  runs): `envelope.diagnosticsShared: n` stands for the first `n` entries of the
  operation's `diagnostics`. Older journals still read.

## [0.5.4] - 2027-01-01

### Changed

- **Scenarios reuse microVMs by default.** On the Shuru backend, a scenario that passes and never held a secret leaves its microVM to a later scenario with the same setup. Each scenario still gets its own daemon process and browser, and the guest is reset in between. Files written outside `/tmp`, the home directory and the artifacts directory, and kernel state such as the clock, can carry over. Set `sessionReuse: "off"` on the Shuru adapter for a fresh microVM every time, as before.

### Added

- **Run sessions on a real machine.** `hostSessionProvider`, from `@sageox/attest/backends/host`, is the base for
  an executor that drives something a microVM cannot hold: a Windows desktop, an iOS simulator, a phone. It loads
  the bundle and installed executor packages, queues sessions for the one device and cleans up; you write
  `prepare`. It is no sandbox, says so in its capabilities, and is never chosen for you. See
  [Driving something a microVM cannot hold](docs/guides/writing-runners.md#driving-something-a-microvm-cannot-hold).
- `web` executor: opt-in `act: { resolver: "compact", plans }`. `act` resolves through one compact closed-choice model request, replays recorded plans with no model call while the recorded control is unchanged, and hands frames, shadow roots and non-click/fill steps to Stagehand. Default behavior is unchanged.
- `web` executor, same opt-in: a schema'd `extract` on a plain page makes one model request instead of two and reports a missing value as missing instead of the word "null". Pages with frames or shadow roots, and page text over 24,000 characters, still go to Stagehand's `extract`.
- `attest plans [run]`: records the steps the compact resolver resolved in a finished run into `<acceptanceRoot>/web-act-plans.json`; `readActPlans` loads it for the executor config.

## [0.5.3] - 2027-01-01

### Added

- **Name and tag a run.** `--run-title`, `--run-tag` (repeatable), `--run-device` and `--run-device-name` on
  `attest exec` and `attest export` label the whole run: `nightly`, `official`, `linux`. They are published as
  the `attest.title`, `attest.tags`, `attest.device` and `attest.device_name` extensions, so a viewer can name
  and filter runs. `exportFrozenRun` takes the same as `labels`. No label enters a scenario's identity: runs of
  one suite on macOS, Windows and Linux still line up. See
  [Name and tag a run](docs/guides/publishing.md#name-and-tag-a-run).

### Changed

- **Hyprland screenshots are over four times faster** on a virtual machine, where compressing the image took most
  of the time: about 195 ms instead of 880 ms for a 1920x1080 screen. The pixels are the same; the files are
  about 20% larger. Waiting for a still screen no longer times out on a busy host.

## [0.5.2] - 2026-12-20

### Changed

- **Screenshots show what most desktop visitors see.** The `desktop` profile
  is now 1920x960, a maximized browser on a 1080p screen, instead of the
  1440x900 design frame. A browser no config pins now presents as `desktop`
  (fine pointer, hover, Chrome on Windows) instead of the guest's 1288x711
  with no pointer, so hover menus open. `ctx.device` stays undefined for it,
  so run ids and exports are unchanged. The `wide` view is now 2560x1320.
  Screenshot baselines from earlier releases need re-accepting. See
  [ADR-010](docs/adr/010-device-profiles-size-to-real-browser-viewports.md).

### Added

- **Two more desktop sizes.** `laptop` (1440x800, the width designers draw at)
  and `desktop-large` (2560x1320, a 1440p monitor) work anywhere a device does:
  `device`, `devices`, `runOn`, limits and `on Sam's laptop`. Both run a verb's
  `desktop` path unless the verb gives them their own.

### Fixed

- **Device comparison reads a suite that seeds data per instance.** When each
  instance gets its own namespace or records, `runOn` no longer reports every
  page, request and row as a device gap. Ids only one instance shows are
  compared as `:id`, so baselines stay the same from run to run. A run of three
  Temporal UI scenarios on three desktop sizes went from 500 false gaps to 3
  real ones.

## [0.5.1] - 2026-12-17

### Added

- **A run fails when a device hides a control nothing tests.** With
  `browser.runOn`, each web action records the controls a page offers and the
  ones the driver used (names and roles, never values). `attest exec` compares
  devices step by step, reports where they split, and fails a full run with
  `attest.device.uncovered-control` (exit 4) when a control shown on one device
  is never used there. `attest baseline` accepts today's gaps so the gate only
  shrinks. See the [devices guide](docs/guides/devices.md).
- **One persona on two devices.** A step ending `on Sam's phone` runs on that
  device: one browser per persona and device, evidence under `sam@desktop/` and
  `sam@phone/`, and one exported outcome per device used. See
  [journeys](docs/guides/devices.md#one-persona-on-two-devices-journeys).
- **Look-only views.** `browser.views: ["dark", "wide"]` adds a screenshot of
  each distinct screen in that view, listed under `views` in `screens.json`. A
  view never changes a verdict. See the
  [web actions guide](docs/guides/web-actions.md#control-inventory-and-views-per-device-suites).

## [0.5.0] - 2026-12-17

### Added

- **Run every web scenario on each device.** `browser.runOn` expands each web
  scenario into one instance per device (`-d-<device>` id suffix), `browser.limits`
  narrows a scenario tag to some devices with a required reason, `ctx.device`
  names the session's device, and a verb may be an object keyed by device. A verb
  with no path for the running device fails with `attest.device.no-path`. With
  `runOn` set, `run.json` outcomes and `screens.json` captures and steps carry
  `device`; without it, exports are unchanged. See the
  [web actions guide](docs/guides/web-actions.md).

## [0.4.0] - 2026-12-10

### Added

- **One prompt tests a product end to end.** Paste it into a coding agent and the
  shipped skill's new onboarding playbook (`skills/attest/references/onboarding.md`)
  sets Attest up, asks five pre-filled questions on one screen, writes and runs a
  small first suite, and, only after a yes, publishes the run and files the
  findings, then hands back a fix prompt. It never targets production. A companion
  guide (`skills/attest/references/scenarios.md`) keeps that first suite to a few
  small scenarios drawn from what customers do. See the
  [README](README.md#getting-started).
- **A quick taste in one prompt.** A faster path in the same playbook: the agent
  writes one feature file of 3 to 6 scenarios for the last big UI change, runs it
  green in a real browser, opens the report, then offers the full onboarding. No
  questions, nothing published. See the [README](README.md#getting-started).

## [0.3.0] - 2026-12-09

### Added

- **CLI conveniences for CI and reruns** ([CLI reference](docs/guides/cli.md)):
  - `exec --rerun <run>` runs only what did not pass in that run.
  - `export <run> --out <dir>`, and `exec --export <dir>` as the run ends.
  - `exec` prints the run id first, a progress line per scenario, and a summary.
  - `exec --json` prints one summary object, validated by `execSummarySchema`.
  - `systemUnderTest` starts your app and stops its process group on every exit.
  - `suites` in the config, run with `exec --suite <name>`.
- **Scenarios run on x86-64 Linux with `/dev/kvm`**, through the bundled Shuru
  backend (Shuru 0.12 or later; its Linux support is experimental upstream).
  `attest init` registers `shuruProvider({})` there, and the `attest-base`
  recipe installs the Node build for the guest's CPU. The recipe change is a
  new base revision, so every host rebuilds `attest-base` once
  (`build.sh --force`). See [Platforms](docs/guides/platforms.md).
- **A Linux user who cannot open `/dev/kvm` is told how to fix it**, on either
  CPU. `attest init` still registers the Shuru backend but puts the `kvm` group
  step first, and `attest exec` refuses before staging anything, with the same
  fix, instead of failing inside the VM boot.
- An executor can attach its own evidence: `resources.evidence.write(name,
  payload, format)` lands a PNG, JPEG, WebP, text, log, JSON or JSONL file in
  the executor's own channel, masked with the session's secrets, and the
  report draws a PNG in the action's sub-action row.
  `resources.secrets.learn(values)` adds a value the executor minted to the
  session's mask. A PNG written with `screen: { kind: "native", name }` is
  placed in the published run map by that screen name. See
  [Attaching your own evidence](docs/guides/writing-runners.md#attaching-your-own-evidence).
- A built-in `hyprland` executor drives a Hyprland desktop
  (0.57 or newer): key chords, typed text, clicks, compositor state and
  screenshots. Import it from its own entry point,
  `@sageox/attest/executors/hyprland`; the package root does not export it.
  Its tools (`hyprctl`, `ydotool`, `wtype`, `grim`) run inside the desktop
  session. A session that runs elsewhere names an executable in
  `ATTEST_HYPRLAND_TOOL_WRAPPER`, and every tool then runs as
  `<wrapper> <tool> <args...>`, for example over SSH into a VM. Core ships no
  backend that provides the desktop. See
  [Hyprland desktops](docs/guides/hyprland-desktops.md).

### Changed

- **A run with a `native` screen needs Attest 0.3.0 to read**: the run
  envelope's `surface` gains `"native"`, and the strict report reader in 0.2.0
  and earlier refuses a report that carries one. Runs without a `native` screen
  read as before.

### Fixed

- **Masking no longer hides clean values in a session that learned thousands
  of similar ones**: a sensitive response listing thousands of links on one
  origin made later clean URLs on that origin read `<redacted-secret>`. A cut
  secret is now looked up among those that share its opening instead of
  compared with each one ([#7](https://github.com/sageox/attest/issues/7)).

### Docs

- New [CI guide](docs/guides/ci.md), [FAQ](docs/guides/faq.md) and [examples index](examples/README.md); the README adds where Attest runs, a comparison with Playwright and Cucumber, and where to get help.

## [0.2.0] - 2026-12-07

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
- Executors can ship as npm packages. `npm install` one, register it in
  `attest.server.ts`, and `attest exec` stages it, with its `dependencies`,
  into every session, then imports it at the version the project installed.
  A package that is not installed, or a session holding another version, is
  refused with the package named. `optionalDependencies` are never staged, so
  host-built native addons stay out of the Linux guest. Backends declare
  `capabilities.supportsExecutorPackages`; Shuru does. See
  [Ship an executor as a package](docs/guides/writing-runners.md#ship-an-executor-as-a-package)
  and the new `executors` skill reference.
- `defineExecutor({ browser: "render" })` marks an executor that draws
  screens. Registering one starts a render-only browser in each session:
  Chromium that draws captures and never navigates, calls a model, or widens
  the network. `screenExecutor` declares it.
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
- A built-in `tui` executor drives interactive terminal programs in a real
  PTY. See [Terminal programs](docs/guides/terminal-programs.md).
  - Actions: `start`, `type`, `press`, `waitFor` (screen text, an OSC 7501
    status, or a still screen), `screen`, `resize` and `stop`.
  - It answers the OSC 7501 feature query, so Claude Code reports its state.
  - Each program's `OSC7577_TOKEN` is a session secret from start, masked in
    envelopes, diagnostics and evidence, as for `cli`.
  - `node-pty` is an optional peer dependency that adds `resize`. Without it,
    and always inside the session VM, terminals run on the system `script(1)`.

### Changed

- A project that registers `screenExecutor` now gets its email and terminal
  captures drawn without registering `webExecutor` or a web step: a
  render-only browser starts for it. `cli`'s `screen: true` draws through the
  same browser, so register `screenExecutor` for those pictures. A project
  that registers `screenExecutor` pays a Chromium launch per session.
- The Shuru host/guest protocol moves to revision 8. A checkpoint carrying an
  older session daemon is refused at the handshake.

### Fixed

- Screenshots of a staged HTML fixture (`session.baseUrl` at
  `file:///fixtures/...`) now appear in published Flows. Before, the run
  published but Flows showed "No screens for this run". A `file://` page is
  placed by its declared fixture location. The export leaves out a page at
  any other path, so a host path never reaches `screens.json`.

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

[0.5.4]: https://github.com/sageox/attest/releases/tag/v0.5.4
[0.5.3]: https://github.com/sageox/attest/releases/tag/v0.5.3
[0.5.2]: https://github.com/sageox/attest/releases/tag/v0.5.2
[0.5.1]: https://github.com/sageox/attest/releases/tag/v0.5.1
[0.5.0]: https://github.com/sageox/attest/releases/tag/v0.5.0
[0.4.0]: https://github.com/sageox/attest/releases/tag/v0.4.0
[0.3.0]: https://github.com/sageox/attest/releases/tag/v0.3.0
[0.2.0]: https://github.com/sageox/attest/releases/tag/v0.2.0
[0.1.0]: https://github.com/sageox/attest/releases/tag/v0.1.0
