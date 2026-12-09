# Running scenarios

`attest exec` compiles nothing itself, but re-checks freshness, expands the
compiled plans into concrete runs, stands up a session per persona through a
configured backend, dispatches every step, and writes a run report. Read
[review.md](review.md) once you have a report to interpret; this file covers
getting a run to happen at all.

```bash
npx --no-install attest exec [<feature>|<glob>|<dir> ...] [--tag <tag> ...] [--scenario <name> ...]
                [--app <path>] [--base-url <url>] [--runs-root <dir>]
                [--var KEY=VALUE ...] [--dry-run] [--sessions <n>]
                [--serve | --no-serve]
                [--serve-port <n>] [--open] [--report]
```

## Prerequisite: a configured session backend

Attest ships **no default backend**. A project must call
`app.useSessionProvider(...)` in `attest.server.ts` with a constructed
backend, or `exec` (and `prune`) fail immediately — before the freshness gate,
before building a session bundle, before anything else — with a diagnostic
that names the exact call to add:

```text
attest exec: no session backend is configured, and Attest ships no default one.
  remedy: construct a backend adapter in attest.server.ts and register it, e.g.
    import { shuruProvider } from "@sageox/attest/backends/shuru";
    app.useSessionProvider(shuruProvider({}));
  ...
```

This is deliberate, not a gap to work around: a fallback that ran scenarios
in-process would isolate nothing and enforce no network boundary, silently, on
a project that never chose that. If you see this message, the fix is always to
register a real backend — never to look for a way to make `exec` proceed
without one.

The value passed to `useSessionProvider` must implement the `SessionProvider`
contract (an object with a `provision` method — `import type { SessionProvider
} from "@sageox/attest"`); a plain object that looks like config but isn't a
constructed backend fails the same way, with a message telling you to move
portable settings (`session.baseUrl`, `session.env`, `session.secretNames`,
`session.allowHosts` in `createAttestApp`'s config) out of it.

## The Shuru backend

The backend this package ships today is Shuru
(`@sageox/attest/backends/shuru`), which runs each session inside an isolated
microVM:

```ts
import { shuruProvider } from "@sageox/attest/backends/shuru";

app.useSessionProvider(shuruProvider({}));
```

`shuruProvider({})` is genuinely minimal — every field is optional. The ones
worth knowing:

- `checkpoint` — which VM image a session boots from. Defaults to
  `attest-base`, the base image this package owns and ships. Your own tests
  needing more than Node get their own layer built **on top of** that base
  (Shuru supports `checkpoint create --from <existing>`) — never copy the base
  image's own provisioning; layer on it.
- `memoryMb` / `cpus` / `diskSizeMb` — VM sizing.
- `fakeAudioCaptureFile` — absolute host path of a WAV file fed to Chromium's
  fake microphone in real-browser sessions. Without it the fake mic plays a
  440 Hz tone, which transcribes to nothing; the file is staged read-only into
  the guest, and refused on the host if it is unreadable, not a regular file,
  or has no RIFF/WAVE header.
- `secrets` — approved secret NAME → `{ env, hosts }`, binding a host
  environment variable to specific reachable hosts. Attest never puts the
  credential value into the VM: Shuru places a placeholder in the guest
  environment and substitutes the real value only in its own network proxy for
  the named hosts. That keeps the value out of the logs, reports and other text
  a run writes, within the masking limits the redaction guide lists. It does
  not keep it out of screenshots, which are never masked,
  or out of reach of code in the VM, which can obtain the real value of a
  secret bound to a host it can reach. Bind only test-only keys with spending
  limits, and rotate them after exposure.
- `bootTimeoutMs` (default 120000) / `perInvocationTimeoutMs` — timeouts.
- `requireCurrentBaseImage` (default **true**) — refuse to run when the booted
  image's provenance doesn't match the base this Attest build ships. See
  *Base-image staleness* below before turning this off.

**Platform limit, and where it applies.** Shuru supports Apple Silicon macOS
14+ and (experimentally) ARM64 or x86-64 Linux with `/dev/kvm`; there is no
build for Intel Macs or Windows.
That limit is scoped to *this backend*, not to the package: `@sageox/attest`
itself installs, imports, and compiles on any platform — it's only *provisioning
a session* that needs a supported machine, and the failure arrives lazily, at
the first session's provisioning, not at import time. On an unsupported
platform (or when Shuru is simply the wrong shape for a project), implement
the `SessionProvider` contract yourself — it is intentionally backend-agnostic
(core never references Shuru or any other specific backend by name).

**If the `shuru` binary is missing**, the backend fails with an install
remedy (a `brew tap`/`brew install` command, and a non-Homebrew fallback
script) rather than trying to install anything itself — installing software
on someone's machine isn't this framework's job to do silently.

## Testing static local HTML/JS apps (`session.fixtures`)

Sessions run inside an isolated microVM that cannot read the host filesystem or
reach a host-only `localhost` server. When the system under test is static local
files (HTML, JS, CSS) with no server, stage them read-only into each session via
`session.fixtures` and point `session.baseUrl` at the staged entry page:

```ts
session: {
  baseUrl: "file:///fixtures/my-app/index.html",
  fixtures: [
    { source: new URL("./app/index.html", import.meta.url), location: "/fixtures/my-app/index.html" },
    { source: new URL("./app/app.js", import.meta.url), location: "/fixtures/my-app/app.js" },
  ],
},
```

Relative `<script src="app.js">` and `<link>` tags resolve against the staged
directory, no network allowlist is required, and deterministic `web` actions
(`goto`, `click`, `fill`, `inspect`) run with `app.registerExecutor(webExecutor)`
and no `model`.

To open a fixture app, pass `ctx.session.baseUrl` itself as the `goto` `path`,
after checking it is set (its type is `string | undefined`).
`new URL("/", ctx.session.baseUrl)`, the pattern for an app behind a server,
resolves to `file:///` here: the filesystem root, not the entry page.

## The gates `exec` runs through, in order

Useful for guessing which remedy applies from an exit code alone:

1. **Resolve the configured backend.** Missing or invalid → exit 2 (INFRA),
   before anything else runs.
2. **Freshness gate**, when `compiler.requireFreshBeforeExpand` is on
   (required config, no schema default — enable it): re-verifies the compiled
   artifacts against the current corpus. Stale → exit 3 (STALE), remedy
   `attest compile`.
3. **Expand** the compiled plans into concrete scenario runs (applying
   `--var` substitutions). A staleness-flagged expand failure is still exit 3;
   any other expand failure is exit 2 — as is an empty selection, whether a
   `--tag`/`--scenario` that matched nothing or, with no selector, a corpus
   or scope whose every scenario the compiler excluded (see *Selecting what
   runs*): nothing is dispatched and no run directory is created.
4. **Browser preflight**, only when some selected scenario dispatches through
   the built-in `web` executor and `--dry-run` was NOT passed. Real is the
   default: web scenarios drive a real Chromium that ships inside the
   `attest-base` session image, so no browser install is needed on the host
   or in CI. `--dry-run` is the one opt-out — it runs web scenarios against
   the deterministic simulator instead (fixed outcomes, no model, no
   network).
5. **Build the session bundle** — every driver/executor module the finalized
   registry needs, generated fresh for this run under
   `<appDir>/<evidence.cacheRoot>/bundle`. This is why a session never runs
   material that lags the code under test: the bundle is not something you
   configure or point a backend at, it's generated every time.
6. **Network-allowlist capability check.** If `session.allowHosts` is
   non-empty but the configured backend doesn't declare
   `enforcesNetworkAllowlist: true`, `exec` refuses (exit 2) rather than
   silently running with a restriction nothing actually enforces. The
   allowlist covers HTTPS only: a plain `http://` target needs
   `session.allowAllHosts: true` with the `allowHosts` entries removed (the
   two cannot be combined), which is unrestricted. An allowlist limits
   where well-behaved code and pages connect; it is containment, not isolation
   from code deliberately trying to reach other sites on the same shared
   infrastructure as an allowed host.
7. **Warm-up**, only when the app declares one (`warmup` in
   `createAttestApp`'s config): one disposable scenario through the real
   session path, before the visible run exists. A failure blocks the round
   (exit 2); a web-shaped warm-up is skipped, with a line on stdout, when no
   selected scenario is — see *Warming the path before fan-out*.
8. **Run.** One session per distinct persona, dispatching every step,
   collecting evidence, writing the report.

## Selecting what runs

With no arguments `exec` runs the whole compiled corpus. Three selectors
narrow it, all over the **already-compiled** artifacts — none of them
compiles, and the freshness gate still checks the whole corpus first:

| Selector | Selects | Zero match |
|---|---|---|
| positional `<feature>` / `<glob>` / `<dir>` (repeatable) | the features named: a `*.feature` path, a glob over the feature tree (`features/auth/*.feature`, `auth/**/*.feature`), or a directory (`features/auth`, `auth`). Paths resolve against the current directory first, then the acceptance root, then the feature directory, so `login.feature` and a tab-completed path both work. | **per argument**: a missing file, an unmatched glob, a directory holding no feature, or a path outside the feature directory ⇒ exit 2 naming the argument |
| `--tag <tag>` (repeatable, OR; leading `@` optional) | scenarios carrying the tag, matched against the merged feature ∪ rule ∪ scenario tag set | run-wide zero match ⇒ exit 2, listing the tags in scope |
| `--scenario <name>` (repeatable, OR; exact name — no trim, no prefix, no case-folding) | scenarios with that name | **per name**: ANY name matching nothing ⇒ exit 2, listing the scenario names in scope |

```bash
npx --no-install attest exec features/auth/login.feature          # one feature
npx --no-install attest exec auth --tag smoke --tag @critical      # a directory, @smoke OR @critical
npx --no-install attest exec --scenario "A returning member signs in" # one scenario, by exact name
```

Each selector that admits something says how much before anything is
dispatched, on stdout ahead of the `run` line: one
`selected --tag @smoke, @critical: N scenario(s)` line for the whole tag list
(tags OR together), and one `selected --scenario "<name>": N scenario(s)`
line per name, counted under the `--tag` it ANDs with. The count is in
scenario instances — the unit the run report lists (rule 4), so a Scenario
Outline counts once per Examples row — and it is what a red-fix round
(below) reads to confirm it dispatched exactly the names it asked for.
Positional scopes print no such line; the run report's feature list is their
record.

### The rules that keep a filtered run honest

These travel with the flags because a narrowed run is where a test suite
quietly stops testing. Each is enforced by `exec` itself except the last,
which is on you.

1. **A selector narrows; it never widens.** The three compose as AND: the
   positional scope decides which features are read, `--tag` keeps only the
   tagged scenarios among them, `--scenario` keeps only the named ones among
   *those*. Adding a selector can only remove scenarios. A `--scenario` name
   cannot pull in a scenario the `--tag` filter excluded, nor one in a feature
   outside the positional scope — either is refused as unmatched (rule 3),
   never run.
2. **Nothing resurrects a compile-time exclusion.** A scenario carrying a tag
   in `compiler.excludedTags` (`@wip` in the scaffolded config; the compiler's
   own default policy is `@pending`, `@speculative`, `@wip`) is recorded in
   the artifact's `excluded` list, not its `scenarios`, and `scenarios` is the
   only list the expander projects and the only list the "in scope" refusal
   is built from. So `--tag wip` or `--scenario "<its name>"` matches nothing
   and is refused, and the excluded scenario will not even appear in the
   refusal's in-scope list. Running it means removing the tag and
   `attest compile` — a visible edit, never a flag.
3. **A zero match is an error, never an empty green.** Every selector that
   selects nothing returns exit 2 before a session bundle is built or any
   session exists: nothing is dispatched, no run directory is created, and
   stderr lists what *is* in scope so the typo is fixable from one line.
   `--tag` judges run-wide (some tag in the list matched something);
   `--scenario` judges **per name** on purpose: "three of my four matched" is
   a silently narrowed run, and the one that vanished — renamed, mistyped, or
   excluded by the `--tag` it ANDs with — is exactly the one being chased.
   The same refusal covers no selector at all: a corpus, or a positional
   scope, whose every scenario the compiler excluded (or that holds no
   scenario) is `no runnable scenario selected — nothing to run`, exit 2
   before any session, with the remedy pointing at `compiler.excludedTags`
   and the feature files rather than at a flag.
4. **The selection unit is the scenario instance.** A multi-persona scenario
   is selected or excluded whole, and the run report lists only the instances
   that were selected — a filtered report is not the corpus's report.
5. **A green filtered round certifies nothing by itself.** A fix made for one
   scenario can regress another the filter hid, and the filter is exactly what
   would hide it. No set is green until every member passed in the **same,
   unfiltered** run, and only that run's id is the one to cite.

### The red-fix loop

`--scenario` exists for one workflow: drive a set of red scenarios to green
without re-running the ones already proven. Each round re-dispatches only what
is still red, by exact name, so a round costs the slowest *red* scenario
rather than the slowest of the set, and a scenario already green cannot
re-fail on a flake and send you chasing a bug that is not there. The set is
made whole again for one final confirming round, which is what actually
certifies it.

```bash
# Round 1 — the set: one feature, 5 scenarios, 2 red.
npx --no-install attest exec features/auth/session.feature

# Round 2 — fix, then re-dispatch ONLY the two still red, by exact name.
npx --no-install attest exec features/auth/session.feature \
  --scenario "A returning member signs in" \
  --scenario "An expired sign-in link is refused"

# Round 3 — one still red: fix, re-dispatch just that one.
npx --no-install attest exec features/auth/session.feature \
  --scenario "An expired sign-in link is refused"

# Confirming round — nothing red: the WHOLE set, no --scenario, one run id.
npx --no-install attest exec features/auth/session.feature
```

A name that stops matching mid-loop (a rename, a tag added, a typo) stops the
loop with exit 2 and the in-scope names rather than shrinking the round. The
one move the loop never makes is tagging a stubborn red `@wip` to get to green:
that converts a visible failure into an invisible absence (rule 2), and the
confirming round — which runs everything the compiler kept — will not notice
the scenario is gone.

## Warming the path before fan-out

On a cold system under test the first route can answer with complete
server-rendered markup while its client bundle is still compiling — and the
first scenario to click in that window native-submits the form and fails as a
*timing* probe, not a business verdict. A project absorbs that with one
declared warm-up: a disposable, RunPlan-shaped scenario `exec` runs through
the real session path — the same backend, bundle, network posture, and browser
mode the visible run will use — before that run is allocated.

```ts
const app = createAttestApp({
  // …project, compiler, personas, evidence, session…
  warmup: {
    scenario: "Warm the sign-in route",
    persona: "probe",
    steps: [
      {
        phase: "given",
        stepText: "the sign-in form is interactive",
        operations: [
          {
            call: { surface: "web", module: "session", verb: "openSignIn" },
            assert: [
              {
                expr: ".data.interactive == true",
                check: "the sign-in form handles its own submit before scenarios begin",
              },
            ],
          },
        ],
      },
    ],
  },
});
```

- **It is a plan, not a scenario.** `exec` resolves every call address against
  your driver registry before any session exists — an address that names no
  registered verb is refused (exit 2, naming the address) the way `compile`
  refuses one in a compiled step, since the warm-up is never compiled and this
  is its only address check — and every operation must carry at least one
  `assert` with a `check`: the implicit "verb completed" gate is exactly what
  a stalled route also satisfies, so the warm-up has to name the readiness
  condition it proves. It is never compiled, never in the corpus, and never in
  the run report; editing it does not make the artifacts stale.
- **It runs after every refusal gate and before the dashboard**, so a blocked
  round never printed a URL and never allocated a run. A pass prints one line
  — `warm-up "<scenario>": passed` — and fan-out proceeds. A failure prints
  `attest exec: blocked: warm-up "<scenario>" failed — <reason>` on stderr,
  where the reason is the failed check — with the session's own account of
  the failed operation in parentheses when it gave one, such as a verb that
  threw or an invocation that timed out — or the session-bootstrap fault, and
  exits 2 with nothing dispatched: no journal, no `run-report.json`, no
  `corpus-snapshot.json`, no scenario charged.
- **It takes the visible run's path, in the visible run's mode.** The real
  browser when the run is real, the deterministic simulator under `--dry-run`,
  and the same session config either way — it exists to warm the path the run
  is about to take, not another one. The gates that judge the run's web steps
  judge the warm-up's too: a warm-up body that targets plain `http://` under
  an armed `session.allowHosts` earns the same TLS-SNI refusal a compiled step
  would, before any session boots. That mode comes from the **selected**
  scenarios, so when the warm-up dispatches through the web executor and a
  scope, `--tag`, or `--scenario` left every web scenario out, `exec` skips it
  — `warm-up "<scenario>": skipped — it warms the web path, and no selected
  scenario takes it` on stdout — rather than run it through the simulator for
  a route the round never visits. The unfiltered run a filtered set ends on
  still warms it.
- **Attest writes nothing for it.** No journal, no `run-report.json`, no
  `corpus-snapshot.json`, no pulled evidence. A backend that files its own captured output per run id may keep
  the warm-up session's under a run id that has no report; `attest report`
  never picks that up, since it selects among runs that finished.

## Reading the report line

On success or failure alike, `exec` closes its stdout with these two lines
(with `--report`, `html` follows them, and `pages` when the run had scenarios —
see below):

```text
run <runId>: <finalizeStatus>
report <path/to/run-report.json>
```

`finalizeStatus` is the caller-asserted headline: `passed`, `failed`,
`mixed`, or `aborted`.

With `--report`, `html <path/to/report/index.html>` (the run page) always
follows those two, and `pages <path/to/report/scenarios>` (the directory
holding one page per scenario instance) follows it ONLY when the run had at
least one scenario — a run that dispatched none prints no `pages` line. So the
tail of stdout is three or four lines rather than two, and a wrapper that reads
it must match on the line **prefix** — `run`, `report`, `html`, or `pages`,
each followed by one space — never on a line count. See [review.md](review.md)
for the full report shape.

## Exit codes once a run completes

`exec` returns 0 only when `finalizeStatus === "passed"`. Otherwise it
inspects *why* to choose between an infrastructure code and a genuine failure
code — a wrapper script should trust the exit code over trying to re-derive
this itself:

- **No scenario at all** is never among them: an empty selection — a filter
  that matched nothing, or a corpus/scope whose every scenario the compiler
  excluded — is refused before any session exists (exit 2, no run directory;
  see *Selecting what runs*), so a run that reaches this point dispatched at
  least one scenario.
- **Every scenario that ran passed, but the run still isn't `passed`** → exit
  2. This means a session's lifecycle went bad after its business steps
  succeeded (a teardown threw) — an infrastructure fault, not a scenario
  result.
- **Every failure is a session-bootstrap failure** (the backend couldn't
  stand a session up at all, so the system under test was never exercised) →
  exit 2.
- **Otherwise** → exit 4 (RUN_FAILED): at least one scenario's own assertions
  failed. The system under test is what's wrong here, and re-running won't
  help until something changes.

## Other flags

- `--base-url <url>` — the system-under-test address, passed to the backend
  verbatim (Attest never parses or rewrites it — making it reachable from
  inside a session is entirely the backend's concern). Precedence:
  `--base-url` flag > `session.baseUrl` in config > `http://localhost` default.
- `--runs-root <dir>` — where the run report is written for *this* invocation,
  overriding `evidence.runsRoot`. Does not relocate captured session evidence
  (screenshots, logs, etc.) — where a backend writes those is that backend's
  own configuration.
- `--var KEY=VALUE` (repeatable) — seeds a substitution variable scenarios can
  reference as `$KEY` in an operation body.
- `--sessions <n>` — how many persona sessions may run at once (default 4). A
  slot is one persona session, so a two-persona scenario waits for two free
  slots. Falls back to the `ATTEST_SESSIONS` environment variable; the flag wins
  when both are set. Anything but a positive integer is a usage error, exit 1.
  When set, exec prints `sessions <n>` before the run starts.
- `--serve` / `--no-serve` / `--open` / `--serve-port <n>` — the live
  dashboard, below.
- `--report` — when the run ends, build its static HTML report and open it. The
  run page is printed as `html <path>` and, when the run had scenarios, the
  per-scenario pages' directory as `pages <dir>` — both *after* the
  `report <path>` line, so a rendering fault is never mistakable for a failed
  run (and never changes the exit code). Same
  pages, same builder as `attest report`; same no-TTY rule — piped stdout
  prints the paths and opens nothing. See
  [review.md](review.md#attest-report--the-headline-and-the-page).

## The live dashboard

`exec` hosts the run's live view itself; there is no separate server to start.
When it serves, it binds an ephemeral port on `127.0.0.1` and prints one extra
stdout line *before* the run starts:

```text
dashboard http://127.0.0.1:<port>
```

The listener lives exactly as long as the run. `--open` also launches a
browser (and implies serving). The default is on when stdout is a terminal and
**off when it is piped** — so an agent or CI job shell-ing out to `exec` gets
no listener and no extra line unless it asks for one with `--serve`.
`--no-serve` forces it off in a terminal; combining `--no-serve` with `--open`
(or with `--serve`, or with `--serve-port`) is a usage error, exit 1.

`--serve-port <n>` binds that port instead of an ephemeral one — for a URL that
stays the same across runs (a bookmark, or a port forwarded out of a container
or a remote host). It implies serving, and it must be a real port in 1-65535
(`0` — "pick one for me" — is refused, because unpredictable is the thing the
flag exists to avoid). If the port is already held — a previous `exec` that has
not exited, a devserver on the same number — exec prints
`live dashboard unavailable (…) — running without it` on **stderr** and the run
proceeds normally: the view is an observer, and losing it never costs a run.

Two things worth knowing when reading a run this way:

- The page reads one endpoint, `GET /v1/events?since=<seq>` — journal replay
  from `<seq>`, then the live tail, then a clean close once the run finishes.
  `since=0` is the whole run, so opening the URL late or reloading shows
  everything, not just the remainder.
- The dashboard is an observer with no path back into the run. Killing it
  mid-run, or never opening it, produces exactly the same run report — so the
  report, not the page, is still the thing to assert on.

## Common refusals & remedies

**Stale artifacts.** `attest exec: refusing to run — compiled artifacts are
stale`, followed by each stale input class and detail. Remedy: `attest
compile`, then re-run.

**Base-image staleness (Shuru).** With `requireCurrentBaseImage` on (the
default), a session whose checkpoint doesn't trace back to the base image this
Attest build ships is refused rather than silently run on an outdated
runtime. The remedy is to rebuild the base image and rebuild any layered
checkpoint on top of it — `shuru checkpoint create <name> --from attest-base
-- <your provisioning command>` — using the base-image recipe the installed
package ships. This gate exists because a silent warning on an outdated
runtime is a warning nobody reads; disabling it (`requireCurrentBaseImage:
false`) is available but is meant to be a deliberate, visible act, not a
default.

**A web act fails "Failed to perform act: No action found" right after
navigation.** Stagehand looked at the page before the app finished rendering
— common against a cold dev server or a client-side fetch. `goto` already
retries network-changed navigations and settles on network idle, so the fix
for the residual gap is a deterministic wait, not a sleep or a retry loop:
dispatch `{ executor: "web", kind: "waitFor", payload: { selector: "#the-input",
textContains: null, hydrated: null, gone: null, timeoutMs: null, label: "Wait
for the form" } }` before the act that needs the element (see drivers.md;
`hydrated` is the right condition when the element is there but React has not
bound its handlers yet). The run
report's Sub-actions timeline shows the failed act's screenshot — a blank or
half-rendered page there is this failure mode's signature.

**Reclaiming leftover sandboxes.** If a run is interrupted (killed,
crashed) a backend can leave state behind — a stopped-but-not-deleted VM, for
example. `attest prune` reclaims it explicitly. It is never run
automatically and should never be run while another `attest exec` might be in
flight: the backend can't distinguish this run's leftovers from a concurrent
run's live session, so an automatic or careless prune can kill a session that
is still doing work.
