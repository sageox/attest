# ADR-008: Executor packages get a versioned API, a conformance kit, masked evidence and placements beyond the VM

**Status:** Proposed; D2 and D5 Accepted (2026-12-07)
**Date:** 2026-12-04
**Decision Makers:** Attest maintainers (for review)
**Related:** [ADR-002](002-session-resources-port-fixed-daemon-behavior-def.md), [ADR-003](003-runner-semantics-are-contract-not-configuration.md), [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (with its [2026-12-03 amendment](004-backend-adapters-are-swappable-behind-one-contract.md#amendment-2026-12-03-executor-packages)), [ADR-005](005-real-browser-sessions-widen-the-network-only-by-.md), [ADR-007](007-the-runner-is-the-single-writer-of-an-event-journal.md), [threat model](../security/threat-model.md)

## Revision (2026-12-09): a first-party platform executor may ship in core while experimental

**Exception to the 2026-12-04 rule:** a first-party platform executor may ship inside `@sageox/attest`, behind its own entry point, while it is experimental. Decided on 2026-12-09, when `hyprland` moved into core.

- **First case:** `hyprland`, at `@sageox/attest/executors/hyprland`. It drives a Hyprland desktop from inside its own session.
- **Shape:** the package root does not export it, the way a backend adapter ships behind `@sageox/attest/backends/shuru` (ADR-004 decision 1). Unlike a backend, core does refer to it: the session daemon binds its factory from the built-in table (ADR-004 decision 10), so nothing is staged per session.
- **Why not a package yet:** D9's per-package release path does not exist, and D1, D3 and D4 are still Proposed. A package today would repeat the problems the 2026-12-04 revision removed.
- **Limits:** the factory's runtime imports are `node:` builtins only, so the root entry gains no dependency. Nothing that belongs to one distribution or desktop sits in its defaults; a project adds those through its own executor config.
- **Exit condition:** once D9's per-package release path exists, the executor moves to an executor package and this entry point is removed. Until then its actions and config may change between releases.
- **Still Proposed:** every decision below, unchanged.

## Revision (2026-12-07): D2 and D5 accepted

**Accepted, scoped:** the masked evidence writer, the `x/<executor-id>/` channel, `resources.secrets.learn`, and `native` in the envelope. Every other decision stays Proposed.

| Shipped | Detail |
|---|---|
| Writer | `resources.evidence.write(name, payload, format, { label?, screen? })` resolves an `EvidenceRef`, or `undefined` when nothing landed (kill switch, empty payload, no evidence directory). A refused write throws. |
| Names | A lowercase slug, written once per session: the host keeps the longer of two pulls, so a rewrite could publish stale bytes. |
| Media types | The proposed seven. A `png` is a `screenshot` the report draws; every other kind is its format. An image must carry its format's signature, since pixels are never masked. |
| JSON mask | Also masks keys and secret-valued numbers, a step past the network log's string-only mask. A string field is also read with its name, so `"password": "…"` is masked as the text mask would. Every other number keeps its source text, so a 64-bit id is not rounded. |
| Cap | 32 MiB per file: Shuru refuses a whole listing that names a file over 64 MiB. |
| `native` | A `png` written with `screen: { kind: "native", name }` places its row at `/<name>`, and the run map groups it there. A row whose screenshots are not all that one screen is left unplaced. |

- **Left out:** the `terminal` format (spike S6), and moving the capturer and judge to the session's mask, the other half of phase 1b. Phase 1e is done.
- **Spike S1:** v0.1.0's `parseRunReport` refuses a report carrying a `native` page, because `page.surface` is a strict enum there. Reports without one still parse. The report reader is strict throughout, so any field added since v0.1.0 does the same. The additive-documents rule's answer is a tolerant reader, as a separate change.

## Revision (2026-12-04): generic surfaces live in core

**Rule:** generic surfaces (web, CLI, terminal, REST, screen) live in core. Specific platforms, devices and vendors ship as executor packages.

- **TUI folded into core** as the built-in `tui` executor, beside `cli`. `packages/driver-tui` and the workspace are gone, so no first-party package exists yet.
- **Why:** a terminal is a generic surface, like the browser and the CLI. As a package it had an unbounded peer range, masking split across a package/core seam, a name clashing with the glossary, and per-session staging cost.
- **Open question 3 is resolved:** there is no package to rename.
- **Still Proposed:** every decision below stands for the packages to come.

## Decision in plain words

An executor package is an npm package that ships an [executor](../guides/glossary.md#executor). We expect 10 to 20, by different authors. This ADR gives them one versioned surface, a kit to prove it, and masking nobody hand-rolls.

| # | Decision | On the proposal | Phase |
|---|---|---|---|
| D1 | Packages declare a numbered **executor API level**, checked at bundle time and at boot, apart from core's 0.x version | Accepted, refined: a level, not a package | 1 |
| D2 | Every executor gets a **masked evidence writer** and its own evidence channel | Accepted, refined: core owns media types | 1 |
| D3 | A package sees **only the secrets the project grants it**; masking stays session-wide | Accepted, refined: containment, not isolation | 1 |
| D4 | Core ships a **conformance kit** built on real session resources | Accepted | 1 |
| D5 | Screen kinds stay a **closed set**; `native` joins the envelope | Open registry rejected | 1 |
| D6 | Session resources stay the **closed pair** | Open registry rejected | — |
| D7 | A session may span **placements**, daemons on other providers, routed by surface | Accepted, refined: per surface, not per executor | 2 |
| D8 | Drivers may **import registered packages** at runtime | Accepted, deferred | 2 |
| D9 | Packages get **owners, two tiers and their own releases** | Accepted | 1 |

**Biggest risk:** scoping secrets (D3) can silently weaken masking, because the screen capturer and the judge build their masks from the executor's own `resources.env`. Phase 1 moves masking to the session's set before any scoping lands.

```mermaid
flowchart TB
  subgraph core [Core]
    runner["Runner and orchestrator"]
    api["Executor API level 1: defineExecutor, resources, evidence writer, kit"]
  end
  subgraph pkgs [Executor packages]
    ios["iPhone Simulator package"]
    hw["Hardware package"]
  end
  subgraph vm [Default placement in the session microVM]
    d1["Session daemon: web, cli, tui surfaces"]
  end
  subgraph remote [Placement on a host or remote provider]
    d2["Session daemon: ios, hardware surfaces"]
  end
  ios -->|"builds against"| api
  hw -->|"builds against"| api
  runner -->|"verbs on default surfaces"| d1
  runner -->|"verbs on mapped surfaces"| d2
  d1 -->|"masked evidence"| runner
  d2 -->|"masked evidence"| runner
```

## Context

PR #24 moved the TUI executor into `packages/driver-tui` as a first-party executor package. Two core PRs had to land before it (#16 program status, #17 executor packages). That pattern does not scale to 20 packages.

The [2026-12-04 revision](#revision-2026-12-04-generic-surfaces-live-in-core) folded the TUI back into core.

Each friction row below was checked against `main` at `792ffc2`.

| Friction | Verdict | Evidence |
|---|---|---|
| Everything runs inside a Linux VM | True, refined: a project may write a host-process backend (ADR-004 decision 11 allows it), but one backend hosts every session, so every surface would leave the VM | `src/app/app.ts:266` (one provider slot) |
| Core has fixed lists | True for resources and evidence folders. **Corrected** for screens: publication already accepts `native`; the envelope is what refuses it | `src/executor/resources.ts:16`, `src/runtime/daemon.ts:1136`, `src/contracts/runtime-envelope.ts:84`, `src/publication/screens/screens-file.ts:50` |
| No helpers for test authors | True for drivers. A package itself may import core at runtime | `src/runtime/bundle.ts:127`; `src/runtime/session-files.ts:45` vs `src/backends/shuru/protocol.ts:37` |
| No conformance kit | True; the checklist tells authors to stub `resources` | `skills/attest/references/executors.md:76`; `tests/executors/tui/helpers.ts` |
| Security left to each author | Partly. Core already masks envelope `data`, diagnostics and capturer output. **Corrected:** "six leaks" is not checkable here; PR #16's branch carries four masking fixes from 2026-12-03 and 04 | `src/runtime/daemon.ts:759`; `src/runtime/daemon.ts:569`, `:608` (one `resources` for all) |
| Driver API isn't versioned | True, and worse: the documented peer range has no upper bound | `docs/guides/writing-runners.md:448` |
| Process for many packages | True: one package releases; one CODEOWNERS line | `.github/workflows/release.yml:83`, `.github/CODEOWNERS` |
| Author setup | **Corrected:** Apple Silicon macOS *or* ARM64 Linux with `/dev/kvm`, plus a current `attest-base` | `docs/guides/platforms.md`, `CONTRIBUTING.md` |

## Decision

Terms: an **API level** is an integer naming one version of the surface packages build against. A **channel** is a folder and file-type pair the daemon serves back to the host. A **placement** is one session daemon on one provider.

### D1. One numbered executor API, separate from core's version

A package declares the level it was built for: `"attest": { "executorApi": 1 }` in its `package.json`. Core supports a stated range of levels. A package outside it is refused, by name, before any session boots.

| Aspect | Detail |
|---|---|
| Why | Core is 0.x, so npm reads `^0.1.0` as one minor release. The guide's peer range `>=0.0.24` admits any breaking release without a word. |
| Tradeoff | Core carries the previous level through a deprecation window, and every change to a level-1 name needs a review question. |
| Cost to reverse | Low before the first package publishes. After, dropping a level breaks installed packages, but loudly and before any session. |

<details><summary>How the level is checked, and what it covers</summary>

- **Checked twice, like `version` already is.** The bundle generator reads the field beside `version` (`resolveExecutorPackage` in `src/runtime/executor-packages.ts`) and records `package: { name, version, api }`. The daemon re-checks the staged copy in `bindExecutorPackage` (`src/runtime/executor-package-binding.ts`).
- **Silence is refused**, with a remedy naming the field: ADR-004 decision 6's rule that silence is never credited.
- **Within a level, changes are additive only**, the repo's additive-documents rule applied to an API. Removing or retyping a name opens level 2.
- **Level 1 covers:** `defineExecutor`, `ExecutorDefinition`, `ExecutorType`, `InteractionAction`, `InteractionExecutor`, `InteractionExecutorFactory`, `ExecutorOutcome`, `ExecutorOutcomeStatus`, `ExecutorContext`, `EvidencePolicy`, `SessionResources` (with D2 and D3's members), `MissingSessionResourceError`, `createScreenCapturer` and its payload types, the program-status helpers, `Diagnostic`, `EvidenceRef`, `SubActionPage`, and the kit (D4).
- **Pinned by a test:** a level section in `tests/__snapshots__/public-api.txt`, so any change to those names fails CI until it names its level.
- **Outside level 1:** the backend seam, which ADR-004 calls unstable, and the compiler, runner and report contracts.
- **Peer range:** packages declare `"@sageox/attest": ">=<first core with levels> <1.0.0"`. The level, not npm, is the real gate; 1.0 revisits this.

</details>

### D2. Every executor gets a masked evidence writer and its own channel

`resources.evidence.write(name, payload, format)` writes under the executor's own channel, `x/<executor-id>/`. Text is masked as it is written, and no path is handed out. `resources.secrets.learn(values)` adds a value the executor minted to the session's mask.

| Aspect | Detail |
|---|---|
| Why | A package can write evidence only through `createScreenCapturer`, which needs a browser. The daemon serves seven fixed channels (`src/runtime/daemon.ts:1136`); any other file "is written but never pulled" (`src/executors/screen.ts:746`). |
| Tradeoff | Core owns the media types, so a new one is a core change. Evidence is grouped by executor in the run directory. |
| Cost to reverse | Additive now. Removing it later breaks every package that writes evidence. |

<details><summary>Channel, media types and masking mechanics</summary>

- **One new channel row:** the listing walks `x/<id>/` one level deep, where `<id>` is an executor-id slug and the extension is in a core-owned set. Ids still resolve only through the listing, so traversal stays impossible.
- **Proposed media types:** `.png`, `.jpg`, `.webp` (pixels, never masked, like web screenshots today); `.txt`, `.log` (masked as text); `.json`, `.jsonl` (masked per string leaf, like `web/network.jsonl`).
- **A `terminal` format** masks a value split across rows. PR #24's TUI package first hand-rolled this as `maskAcrossRows`; core already has `maskWhitespaceSplitSecrets`.
- **The mask is the session's**, never an executor's granted `env` (D3): every approved value, every learned value and the credential-shape scrubber, compiled as one set.
- **Parity with built-ins:** they learn values through the internal `sessionSecrets(resources)` (`src/runtime/session-secrets.ts:85`). `learn` gives packages the same.
- **No sink change:** the evidence sink "pulls whatever the session lists and names no channel" (`src/runtime/runner/evidence-sink.ts`).
- **Still the author's duty:** pixels. A screenshot that shows a secret is captured as is, the existing threat-model limit.

</details>

### D3. A package sees only the secrets the project grants it

The project grants each executor package the secret names it may read: `app.registerExecutor(serialExecutor, overrides, { secrets: ["DEPLOY_TOKEN"] })`. Its `resources.env`, and the children it starts, get plain values plus those names only. Built-in executors keep today's behavior.

This is containment, not isolation. Daemon code can still read `process.env`, where the backend placed every approved secret (`src/runtime/daemon.ts:479`). Only a separate placement (D7) keeps one executor's secrets from another.

| Aspect | Detail |
|---|---|
| Why | Every factory receives one `resources` holding every approved value (`src/runtime/daemon.ts:569`, `:608`). The `tui` executor copies it and `process.env` into every program it starts (`src/executors/tui/executor.ts:161`). |
| Tradeoff | One more registration argument, and a package must document the names it needs. Masking code must stop reading `resources.env`. |
| Cost to reverse | Widening later is easy. Narrowing after packages ship breaks them, which is why this is phase 1. |

<details><summary>The masking trap, the shared registry, and children</summary>

- **The trap:** the screen capturer and the judge build their mask from `resources.env` (`src/executors/screen.ts:756`, `src/executors/judge.ts:166`). A narrower `env` would silently mask less. Both move to the session's set first (phase 1b, before 1c).
- **One learned-secret registry per session.** Today it is keyed by the `resources` object (`src/runtime/session-secrets.ts:84`). Per-executor views must bind to the session's registry, or a value one executor learns stops masking another's evidence.
- **Children:** the subprocess view an executor borrows strips every approved but ungranted secret name from what it passes down. Today a child inherits `process.env` plus every binding (`src/runtime/process-supervisor.ts:435`).
- **Why not scrub `process.env`:** the web executor's model client reads its key there (`src/backends/shuru/guest/stagehand-launch.ts:389`).
- **Threat model:** a package is code the project installed, trusted like the app module. The goal is keeping accidents out of published evidence, the Must tier.

</details>

### D4. Core ships a conformance kit built on real session resources

`@sageox/attest/conformance`, released with core, gives authors three things: a test session with real resources, a suite of contract checks, and a package check that stages and binds the package with no VM.

| Aspect | Detail |
|---|---|
| Why | Authors fake internals today. The `tui` tests' `helpers.ts` mirrors "the duck type the screen capturer reads", and the checklist says to stub `resources`. Twenty fakes drift from one core. |
| Tradeoff | Core owns and maintains the kit. It is part of level 1, so breaking it opens level 2. |
| Cost to reverse | Moderate: package test suites go back to hand-made fakes. |

<details><summary>What the kit contains and checks</summary>

- **Test session:** the real evidence writer into a temp directory, the real masking set and learned-secret registry, the real subprocess resource, and a render browser: real Chromium when installed, else a recorder whose captures say they were not drawn.
- **Contract checks**, each proved red-first in core: the instance id equals the registered id; defaults are JSON and pass the schema; a business failure is `completed`, not a throw; an aborted `ctx.signal` ends the action within budget; `dispose` is idempotent and leaves no child.
- **Masking checks:** a planted secret (approved, granted to another executor, learned, or wrapped across terminal rows) appears in no text evidence and no `raw`; writes stay in the executor's channel.
- **Package check:** runs the real collect, stage and bind path into a temp runtime tree, then calls the factory. It catches a missing `files` entry, a subpath export, a native addon in `dependencies` and a missing level, on any OS. Core's tests already run the real daemon entry as a host child (`tests/backends/shuru/host-process-launcher.ts`).
- **Never a backend:** the kit exports no `SessionProvider`. ADR-004 rejected a `./testing` entry because a fake backend one import away becomes the default backend again.

</details>

### D5. Screen kinds stay a closed set; `native` joins the envelope

A screenshot's kind decides how the published run map groups it: `web` by URL path, `tui` by command line, `email` by template, `native` by a stable screen name. The set stays core-owned. An iPhone or Android package reports `native`.

| Aspect | Detail |
|---|---|
| Why | The envelope accepts only `email` or `tui` (`src/contracts/runtime-envelope.ts:84`) and the daemon parses it strictly (`src/runtime/daemon.ts:754`). The published map already accepts `native` (`src/publication/screens/screens-file.ts:616`). |
| Tradeoff | A genuinely new kind, such as an oscilloscope trace, is a core decision with its own grouping rule. |
| Cost to reverse | Opening the set later is additive. Closing an open set would orphan published screens. |

<details><summary>Why not an open registry</summary>

- A kind no reader knows has no grouping rule, so its screens publish one per capture.
- Every reader of `screens.json`, the publication server included, must understand each kind. Only a new kind needs a server change; `native` does not.
- Adding `native` widens a value set in a strict writer schema. Whether older readers of `run-report.json` accept it is spike S1.

</details>

### D6. Session resources stay the closed pair

Rejected: an open registry of session resources. A package owns its device or terminal privately and releases it in `dispose()`, which the daemon calls in reverse order on success and failure (`unwind` in `src/runtime/daemon.ts`).

| Aspect | Detail |
|---|---|
| Why | ADR-002 deferred the provider interface until a second consumer of a *shared* resource exists. Packages need evidence and secret plumbing (D2, D3), not a shared handle. |
| Tradeoff | A device left behind by a crashed daemon is reclaimed by package code, not core. |
| Cost to reverse | Additive whenever the trigger fires. |

**Trigger to revisit:** two packages need one shared session handle, or a host placement needs core to reclaim a device after its daemon died.

### D7. A session may span placements, routed by surface

Today every session has one placement. A project may add more and map [surfaces](../guides/glossary.md#surface) to them: `app.usePlacement("mac", provider, { surfaces: ["ios"] })`. The orchestrator routes each verb call to the placement of its surface.

Remote placements, such as a macOS VM or a device lab, are ordinary ADR-004 providers. Core ships one host placement, which can never be the session provider. Until phase 2, a device service reached over the declared network works unchanged.

| Aspect | Detail |
|---|---|
| Why | An iPhone Simulator needs macOS with Xcode, and USB hardware sits on a host. Neither runs in a Linux microVM, and one provider hosts every session (`src/app/app.ts:266`). |
| Tradeoff | The largest change here. A host-placed surface has no network allowlist and runs the system under test on the host: simulator apps are host processes. |
| Cost to reverse | High once projects map surfaces, so only the shape is decided now. The build waits for the first package that needs it. |

<details><summary>Routing, atomicity, network, secrets and the stopgap</summary>

- **The unit is the surface, not the executor.** A verb runs in-process with the executors it dispatches to. Sending one dispatch to the host would need the guest to call the host, which the threat model forbids: requests only go one way.
- **Not per persona:** one persona often uses web and phone in one scenario.
- **Routing:** the runner already invokes by call address (`src/runtime/runner/runner.ts:1035`). The orchestrator picks the placement from `call.surface`. Each placement gets its own manifest: its drivers and the executors registered to it.
- **Across placements,** data flows through RunSpec exports, which the runner already carries between steps. A dispatch to an executor in another placement fails, naming both.
- **All or nothing:** a persona's placements provision under one gang admission (ADR-003). Any failure tears down the rest and is a provisioning failure (ADR-002's 2026-08-24 amendment).
- **Evidence** returns over each placement's own daemon connection (ADR-004 decision 9), under a placement folder. The runner stays the only writer (ADR-007); `session-ready` gains the placement.
- **Network posture is per placement,** and the report records each. ADR-004 decision 6 refuses against each placement's own declaration; a host placement declares none and is reported unrestricted (ADR-005).
- **Secrets on the host are real values:** no placeholder substitution exists there. The host placement passes only granted names (D3) and starts the daemon with a curated environment, in its own process group.
- **Amends ADR-004 decision 11,** which forbids publishing a host-process adapter. Its reason was a backend nobody chose. A host placement is chosen per surface, refuses `useSessionProvider`, and is named in the report.
- **Platforms:** a package declares `"attest": { "platforms": ["darwin"] }` and a provider declares its own. A mismatch is refused before any session.
- **Stopgap:** the executor stays in the VM and calls a device service the user runs (an XCUITest server, `adb` over TCP), as it calls the app under test (ADR-004 decision 4). Costs: plain HTTP needs `allowAllHosts`, and nothing resets the device between sessions.

</details>

### D8. Drivers may import registered executor packages at runtime

Deferred to phase 2. A [driver](../guides/glossary.md#driver) may then import a registered package and call its action constructors. The bundle generator allows only registered package names, and the daemon resolves them to the staged, version-checked copy.

| Aspect | Detail |
|---|---|
| Why | Drivers write every action as a typed literal. The bundle sits at `/attest/bundle` and packages at `/attest/runtime/node_modules` (`src/backends/shuru/staging.ts:417`), so a driver's import cannot resolve. |
| Tradeoff | A package's root entry must load in the session. It already must: the daemon imports the factory from it. |
| Cost to reverse | High once drivers rely on it, so it waits for a package that asks. |

### D9. Packages get owners, two tiers and their own releases

**First-party** packages live in `packages/*`, run CI against core's HEAD, and release from this repo. **Community** packages live in their own repos and list in the catalog with their API level and kit result. Stability is each package's own semver.

| Aspect | Detail |
|---|---|
| Why | Release publishes one package (`.github/workflows/release.yml:83` matches only `v<semver>`). CODEOWNERS has one line. PR #24 added CI for `packages/*` but no release path; the revision removed that CI with the package. |
| Tradeoff | Each first-party package needs a named owner and an npm trusted-publisher entry, and maintainers review admissions. |
| Cost to reverse | Low: moving a package out of `packages/*` is a repo move and a catalog row. |

<details><summary>Naming, admission, ownership, releases and setup</summary>

- **Naming:** "executor package" is the canonical term, and npm names follow `@<scope>/attest-exec-<name>`, the guide's own example (revised 2026-12-05 from `attest-executor-`, to match the first device package). "Driver" is reserved for a project's verb module, which is how PR #24's unpublished `@sageox/attest-driver-tui` went wrong. npm names are permanent, so decide before the first publish.
- **Admission to `packages/*`:** a named owner; the kit passes on hosted CI; a named lane for what hosted runners cannot run; a surface many projects need.
- **Ownership:** a CODEOWNERS line per `packages/<name>/`, with maintainers for everything outside it.
- **Releases:** the same human-gated draft-release flow, parameterized by package, with `<name>/v<semver>` tags under an immutable-tag ruleset and one npm trusted publisher per package name.
- **Stability:** below 1.0 a package is experimental; at 1.0 it promises its own payloads. Its fit with core is the API level, never core's version.
- **Author setup:** the kit runs on any OS. Real-VM tests need Apple Silicon macOS or ARM64 Linux with `/dev/kvm` and a current `attest-base`; maintainers run them for first-party packages before release.

</details>

## Phased rollout

Phase 1 settles what gets expensive once a third package depends on it: names, defaults and the test surface. Phase 2 builds what only a non-Linux package needs.

Masking moves (1b) before scoping (1c), so narrowing never narrows a mask.

| Phase | Lands | Done when |
|---|---|---|
| 1a | D1: the level field, both checks, the snapshot section | A package without the field is refused by name |
| 1b | D2: writer, channel, `learn`; capturer and judge mask with the session's set | The kit's planted-secret check passes for capturer, judge and writer |
| 1c | D3: secret grants and the subprocess view | No child of a package executor holds an ungranted secret |
| 1d | D4: the kit | The `tui` tests' `helpers.ts` fakes are replaced by the kit |
| 1e | D5: `native` in the envelope | A native capture publishes in `screens.json` |
| 1f | D9: naming, CODEOWNERS, per-package release | The first first-party package publishes from a `<name>/v*` tag |
| 2 | D7 placements, D8 driver imports, platforms | A macOS-only package runs beside a web surface in one scenario |
| Trigger | D6 registry; video evidence; built-ins moving to grants | Its stated trigger fires |

<details><summary>Spikes: implementation unknowns, each a task before the work it gates</summary>

| Spike | Question | Local proof, no full stack | Gates |
|---|---|---|---|
| S1 | Do older readers of `run-report.json` accept a `native` page kind? | Feed the last release's `parseRunReport` a report carrying one | 1e |
| S2 | What does a daemon resolve hook for driver imports cost at boot? | Boot with the hook in the host-process harness and time it | D8 |
| S3 | Does a host-child daemon tear down cleanly with a curated environment? | Host-process harness, kill the process group, assert no child survives | D7 |
| S4 | Can children drop ungranted names without breaking the model key? | Real subprocess resource, two executors, read each child's environment | 1c |
| S5 | Can a remote macOS VM provider boot a simulator and serve evidence? | One session, one verb, one pulled artifact | D7 |
| S6 | Does the `terminal` format reuse `maskWhitespaceSplitSecrets` cleanly? | Unit test: a token wrapped across rows is masked whole | 1b |

</details>

## Consequences

### Positive
- An author builds against one numbered surface and learns at bundle time, by name, when core drops it.
- No package hand-rolls masking: text evidence is masked where it is written, with the session's whole set.
- A program a package starts no longer holds every session secret.
- Twenty packages test against one kit, not twenty fakes, and the package check runs on any OS.
- iPhone, Android and hardware packages get a contract-shaped path that keeps every other surface in the VM.

### Negative
- Core carries a deprecated level through its window, and every change to a level-1 name needs a review question.
- Host placements run the system under test on the host with no allowlist. The report says so; the boundary is still gone for those surfaces.
- Secret grants contain accidents inside one daemon; they do not isolate.
- A new screen kind or evidence media type still needs a core change.
- One trusted publisher and one tag namespace per first-party package.

### Constraints

| Rule | Enforced by |
|---|---|
| A package MUST declare `attest.executorApi`. Core MUST refuse a missing or unsupported level before any session, naming the package and the supported range. | Bundle generator, then `bindExecutorPackage` |
| Level-1 names MUST change additively only. | The level section of `tests/__snapshots__/public-api.txt` |
| Every redactor core builds MUST use the session's whole masking set, never an executor's granted `env`. | Kit planted-secret check; core tests for capturer, judge and writer |
| Per-executor resource views MUST share one learned-secret registry per session. | Kit check: a value one executor learns is masked in another's evidence |
| A child started through a package executor MUST NOT inherit an ungranted approved secret. | Spike S4's test, kept as a core test |
| The evidence writer MUST NOT hand out a filesystem path; listing MUST resolve only through the channel table. | Daemon listing tests |
| The conformance kit MUST NOT export a `SessionProvider`. | Public-API snapshot of the `conformance` entry |
| A host placement MUST refuse `useSessionProvider`, and the report MUST record each placement's network posture. | Registration check; report schema |
| A persona's placements MUST provision all or nothing. | Orchestrator gang-admission tests |
| Screen kinds MUST stay the core-owned set: `web`, `native`, `tui`, `email`. | Envelope schema |

## Failure modes

Partial failure is the default case: output that exists but is incomplete. Each row names its detector.

| Failure | Detected by | When | What happens next |
|---|---|---|---|
| Grants land before masking moves: evidence exists, partly unmasked | Kit planted-secret check; phase order | CI on the 1c change | The change fails CI |
| A package's level is outside core's range | Bundle generator | `attest exec`, before any session | Refused, naming package, level and range |
| Host install and staged copy differ | Version and level re-check at bind | Daemon boot | Provisioning failure, never a failed scenario |
| One of a persona's placements fails to provision | Orchestrator | Gang admission | The others are torn down; provisioning failure |
| A host placement's daemon dies mid-scenario | Invoke rejection on its surface | The next verb on that surface | Infrastructure failure; unpulled evidence reported as `attest.runner.evidence-pull-failed` |
| A crashed host daemon leaves a simulator booted | Nothing in core (D6) | The next session | The package's factory reclaims devices it tagged (open question 6) |
| A driver dispatches to an executor in another placement | Daemon dispatch | That dispatch | Fails naming both placements |
| A token wraps across terminal rows | The writer's `terminal` format | Write | Masked whole |
| A secret shows in pixels | Nothing | — | Captured as is: the existing screenshot limit |
| A package writes outside its channel | Channel listing | Pull | Never served; the kit flags the write |

## Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Make core 1.0 now | Freezes the compiler, runner and dashboard, which still churn, to stabilize one surface |
| A separate `@sageox/attest-executor-api` package | Duplicates runtime values such as `MissingSessionResourceError`, which must be the daemon's own instances |
| Per-executor placement, dispatching from guest to host | Breaks the threat model's one-way request rule |
| Per-persona placement | One persona often uses two surfaces in one scenario |
| A whole-project macOS backend | Moves every surface out of the VM, and web surfaces lose their isolation |
| Package-defined channels (folder plus extension) | Core cannot pick a redactor for a type it does not know |
| Open registries for resources and screen kinds | No consumer for the first (D6); no grouping rule for the second (D5) |
| Scrub secrets from the daemon's `process.env` | Breaks the web executor's model client |
| Export a fake or host provider as `./testing` | ADR-004 rejected it: a fake backend one import away is the default backend again |
| Every package in its own repo, first-party included | A core change would break first-party packages silently; the workspace catches it in the same PR |

## Open questions for the maintainers

| # | Question | Recommendation |
|---|---|---|
| 1 | How long does core keep a deprecated API level? | Two core minor releases or 90 days, whichever is longer |
| 2 | Should built-in executors also move to secret grants? | Not here: `cli` children receiving every binding is documented behavior |
| 3 | ~~Rename `@sageox/attest-driver-tui` before its first publish?~~ | Resolved 2026-12-04: TUI folded into core as the built-in `tui`, so there is no package to rename |
| 4 | May drivers import the framework root at runtime too (D8)? | Not yet; packages first |
| 5 | Which video formats, if any, join the evidence media types? | None until a package needs one; video is never masked |
| 6 | Should core reclaim devices a crashed host daemon left behind? | Revisit with the first host-placed package |
| 7 | Update the threat model now, for packages as trusted code and the host-placement limit? | Yes, as a docs-only change in phase 1 |
| 8 | Accept D7's amendment to ADR-004 decision 11? | Yes, scoped as D7 states |

<details><summary>How the map behind this ADR was built, and what it did not trace</summary>

- **Factory call sites:** one, `src/runtime/daemon.ts:608`, found by grepping for the factory call and for `bindExecutorPackage` and `runtimeProvidedFactory`.
- **Package path traced end to end:** registration (`src/app/app.ts`), bundle provenance (`src/runtime/bundle.ts`), collection (`src/runtime/executor-packages.ts`), the capability gate (`src/runtime/orchestrator/provider.ts:120`), staging (`src/backends/shuru/staging.ts`) and binding.
- **Evidence path traced:** writer (`src/runtime/resources.ts`), channel table, sink, run directory, `screens.json`.
- **Contract readers:** the executor guide, catalog, glossary, the agent skill's checklist, the public-API snapshot and `tests/pack.test.ts`.
- **ADR number:** no open PR or remote branch touches `docs/adr`.
- **Not traced:** how the HTML report shows an unknown evidence kind (`src/dashboard`); the publication server's reader, outside this repo; the `attest init` scaffold; Windows.

</details>
