# Contributing to Attest

Pull requests are welcome from anyone. So are issues — and if you'd rather describe the problem than build the fix, that's a real contribution, not a lesser one.

A note on how we review: when AI agents can produce large, plausible-looking changes, quality and security come from scrutinizing the inputs to the development process. Expect PRs to be reviewed on that basis. Small, focused changes with tests get merged faster than large ones, and a PR that explains *why* is easier to trust than one that only shows *what*.

## Two Ways In

**File an issue** — [bug reports, feature requests, and agent prompts](https://github.com/sageox/attest/issues) are all welcome. Be as detailed as you like. A maintainer reviews it, generates an implementation plan, and SageOx engineers build it with full test coverage and code review. You get the fix or feature you asked for, maintained over time, without having to keep a fork in sync.

**Open a pull request** — fork, branch, and send it. Best results come from:

- **One change per PR.** Unrelated fixes bundled together are hard to review and harder to revert.
- **Tests that fail without your change.** Break it, watch the test fail, restore it, watch it pass.
- **`pnpm typecheck && pnpm lint && pnpm test` green** before you open it.
- **A linked issue** where one exists, so the discussion and the diff live together.
- **A description written for a reviewer who skims** — what broke, what this ships, how you verified it. The full standard is [`.claude/rules/pr-descriptions.md`](.claude/rules/pr-descriptions.md).

If the change is large or architectural, open an issue first and agree on the approach. That's not a gate; it just saves you from building something we'd ask you to rebuild.

## What We Welcome

- **Bug reports** — clear description, steps to reproduce, expected vs actual behavior, environment details
- **Feature requests** — the problem being solved, why existing behavior is insufficient, tradeoffs considered
- **Agent prompts and implementation plans** — well-crafted prompts, detailed plans, and design proposals are valuable contributions. If you've worked out how something should be built, share it.
- **Pull requests** — see above
- **New executors** — see [below](#new-executors-are-especially-welcome)

## Attribution

When your issue leads to a PR we open, we're happy to include you as a co-author. Just let us know your preferred name and email in the issue.

## Source Code in Issues

By including any source code in a bug report or feature request, you grant a full copyright license to SageOx Inc.

## Copyright

The resulting software is the exclusive copyright of SageOx Inc. By submitting a pull request, you grant SageOx Inc. a full copyright license to your contribution.

## Development

The rest of this guide is for working in the repository.

[`AGENTS.md`](AGENTS.md) holds the same rules in the form coding agents read,
plus the ones on code comments and tests. It asks for the three checks before
every commit; before you open the pull request is the minimum.

### Setting up

Development needs Node.js 22.12+, 24, or 26+ (the lines Vitest 5 supports). This is
separate from `engines.node` in `package.json`, which is the runtime requirement for
anyone installing the published package.

```bash
pnpm install     # install dependencies
pnpm typecheck   # tsc --noEmit
pnpm lint        # Biome
pnpm test        # Vitest
pnpm build       # emit ESM + .d.ts to dist/
```

### What CI checks, and what it can't

Every pull request runs on GitHub-hosted Linux ARM64 runners, with Node 22 and 26,
plus one x86-64 job that boots real microVMs:

| Checked on every pull request | Not checked in CI |
|---|---|
| Typecheck, lint, the default Vitest suite, build, `npm pack` contents | Real Shuru microVM runs on ARM64: hosted ARM64 runners have no `/dev/kvm`, so the suites that boot a real microVM (`*.tier1.test.ts`) skip there |
| Browser suites (`tests/browser`) against Playwright's Linux ARM64 Chromium; the report-page suite also against its Firefox and WebKit | macOS, and Debian's Chromium in an ARM64 guest VM |
| Decision-record lint | Model-backed web flows, which need a model key |
| Real-VM suites (`*.tier1.test.ts`) on x86-64 Linux, with Shuru and a fresh `attest-base`; `ATTEST_REQUIRE_TIER1=1` fails the job instead of letting the suites skip | |

Run `pnpm test` on Apple Silicon macOS with Shuru installed to cover the
microVM suites on ARM64; maintainers do this before each release. Set
`ATTEST_REQUIRE_TIER1=1` when a run must boot VMs, so a missing Shuru, image or
`dist/` fails it rather than skipping. To run the browser suites
yourself, set `ATTEST_TEST_CHROMIUM=1` after `pnpm exec playwright install
chromium`. On macOS, keep the display awake: with it asleep, Chromium never
fires animation frames and click tests time out. `caffeinate -u` on its own
holds the display for only about 30 seconds, after which suites time out one
test at a time (`email render timed out after 10000ms`); run
`caffeinate -d -u -t <seconds>` alongside the suites, for as long as they take.

The report-page suite (`tests/browser/report-images.test.ts`) also runs in
Firefox and WebKit, each behind its own switch: `ATTEST_TEST_FIREFOX=1` and
`ATTEST_TEST_WEBKIT=1`, after `pnpm exec playwright install firefox webkit`.

The renderer-crash case of `waitForURL` skips itself where `Page.crash` does not
crash the renderer, as on CI's hosted runner. The suites that boot a real Shuru
VM are qualified locally on Apple Silicon macOS, and in CI on x86-64 Linux.

### New executors are especially welcome

An [executor](docs/guides/glossary.md#executor) is the plug-in a driver
dispatches to: the built-ins are web, CLI, REST, rendered screens and semantic
judgment, and you can write your own with `defineExecutor`. (Older text calls
these "runners". In Attest's own source and decision records, "the runner" is
the part that walks a compiled plan; the
[glossary](docs/guides/glossary.md#runner) keeps the two apart.)

If you've built an executor for something we don't cover yet, we'd love to have it:

- Read [docs/guides/writing-runners.md](docs/guides/writing-runners.md) — the
  end-to-end guide to writing a custom executor.
- Add yours to the [executor catalog](docs/guides/runner-catalog.md) so others can
  find it.

#### Proposing a new executor package

Generic surfaces (web, CLI, terminal, REST, screen) live in core; specific
platforms, devices and vendors ship as executor packages.

Planning a package for a new kind of system, such as a simulator or a device?
Read [ADR-008](docs/adr/008-executor-package-platform.md) first. It is still a
proposal: it covers API levels, the conformance kit, secrets and running
outside the session VM. Open an issue before building one that needs the host.

### Working on Attest itself

Where things live: `src/executor/` is the executor contract (`defineExecutor`
and its types), `src/executors/` holds the built-in executors, `src/backends/`
the backends, `src/compiler/` the compiler and `src/runtime/` everything that
runs a plan. `src/index.ts` is the whole public API.

- **Rebuild `dist/` after changing runtime code.** A session loads the built
  package, so a change under `src/` reaches a run only after `pnpm build`
  (`pnpm test` builds first). A project that depends on your checkout through a
  `link:` dependency loads that checkout's `dist/`: rebuild it there, not in
  another worktree.
- **Run a fixture app end to end** with the built CLI, for example the semantic
  judgment one (it needs `ANTHROPIC_API_KEY` in the environment):

  ```sh
  pnpm build
  cd tests/fixtures/judge-app
  node ../../../dist/cli.js compile
  node ../../../dist/cli.js exec acceptance/features/summary.feature --no-serve --report
  ```

  A change to a model-backed executor counts as verified only with the
  finalized `run-report.json` from a real run. A mocked model, a partial
  journal or an exit status alone is not that.
- **The microVM suites** need the `attest-base` Shuru checkpoint and, for the
  ones that start local receivers, a reachable LAN IPv4 address. Some keep
  their run directory for inspection when a `*_KEEP_RUN` variable names a
  directory:

  ```sh
  pnpm build
  ATTEST_BROWSER_REST_KEEP_RUN="$(mktemp -d)" \
    pnpm exec vitest run tests/backends/shuru/browser-rest.tier1.test.ts
  ```
- **A change to how a backend stages session fixtures** needs tests that check
  the bytes arrive intact, that the files are read-only in the session, and that
  a failure stops the run before any driver executes. Checking that metadata
  was received is not enough.
