# `attest-base` — the Shuru session image Attest ships

> **Maintainer doc, repo-relative throughout.** It is kept out of the published
> tarball (`package.json` `files` negates it) because it links `docs/adr/`, names
> `src/` and `tests/` paths, and gives commands as `scripts/attest-base/…` — none
> of which resolve for someone who installed the package. Consumers run the same
> recipe as `node_modules/@sageox/attest/scripts/attest-base/build.sh`.

`attest-base` is a Shuru checkpoint containing **Debian 13 (trixie) for the
host's CPU (arm64 or amd64), Node 22, and a launchable headless Chromium**. It
is the image an Attest session boots from when the backend is Shuru.

It is **ours**, not yours. [ADR-004 D10](../../docs/adr/004-backend-adapters-are-swappable-behind-one-contract.md)
puts the session runtime on the adapter: the daemon needs a Node to run in, so
the adapter is responsible for getting one into the image. Consequences of that
ownership:

- It is **not a reference example to copy**. Copy nothing; layer on top.
- It is **not what `attest init` scaffolds**. A shipped image has nothing
  to scaffold; `attest init` generates typed configuration and a thin layering recipe.
- It contains **no SageOx content** — ADR-001 forbids SageOx-specific defaults in
  a shipped artifact.

## Why the browser is in here

[ADR-006](../../docs/adr/006-chromium-ships-in-the-attest-base-image.md) reverses
this recipe's original browserless policy. Chromium ships in the one image every
session boots rather than in an optional tier: one image, one provenance story,
no tier machinery, and a real web run needs no image demand beyond the revision
handshake below — a current base has a browser by construction. Every session
pays the size and boot cost, including subprocess-only projects; the [measured
budgets](#measured-cost-apple-silicon-shuru-063-2026-08-24) are what make that
price visible.

It is Debian's `chromium` package because that package resolves its own
dependency closure — no hand-maintained twenty-package list — and it is the
variant that has run browser test sessions under shuru for months on this same trixie
aarch64 rootfs. `chromium-sandbox` is deliberately **not** installed: it is a
privileged setuid helper, and the disposable microVM is already the isolation
boundary. Playwright's bundled browser is never downloaded — Stagehand's LOCAL
mode drives the system binary over CDP — so the image carries exactly one
browser.

**Three launch flags are mandatory in this guest** — `--no-sandbox`,
`--disable-setuid-sandbox`, and `--disable-dev-shm-usage` — and they are
properties of the shuru guest rather than of Chromium, so nothing in the recipe
can remove the need for them. (`--headless=new` in the example below is the
mode this probe wants, not a guest requirement; `--dump-dom` is the probe
itself.)

```bash
chromium --headless=new --no-sandbox --disable-setuid-sandbox \
         --disable-dev-shm-usage --dump-dom about:blank
```

- `--no-sandbox --disable-setuid-sandbox` — without `chromium-sandbox` present,
  Chromium refuses to start.
- `--disable-dev-shm-usage` — the guest has **no `/dev/shm` at all** (its `/dev`
  is a bare devtmpfs), and without this flag Chromium aborts with SIGABRT on
  `Unable to access(W_OK|X_OK) /dev/shm`. The flag redirects shared memory to
  `/tmp`, already tmpfs here, so its usual disk-backed penalty does not apply.
  Mounting a tmpfs on `/dev/shm` works too, but a mount cannot be baked into a
  checkpoint — it would be per-boot work for no gain.

## Build it

```bash
scripts/attest-base/build.sh          # no-op if the checkpoint already exists
scripts/attest-base/build.sh --force  # replace an existing checkpoint
```

Requires `shuru` on PATH (Apple Silicon macOS, or ARM64 or x86-64 Linux with
`/dev/kvm`) and outbound network to `nodejs.org` (Node) plus `deb.debian.org` and
`security.debian.org` (Chromium) — the only hosts the build allowlists. Run it
from anywhere — it moves to the repo root itself, because shuru rejects a
`--mount` source outside the CWD it was invoked from.

**`--force` never leaves you without a base image.** The replacement is built
and booted under a staging name first; the working checkpoint is deleted only
once a verified replacement exists, and a build that fails at any point leaves
nothing half-made behind. That doubles an explicit `--force` to two full builds,
which is the right trade for the machine's only session image. A failed build
under a *fresh* name is likewise removed rather than left for the next run to
inherit — `shuru checkpoint create` saves the guest's disk state even when the
provisioning command exits nonzero.

The recipe is three files, split by where they run:

| File | Runs | Does |
|---|---|---|
| `build.sh` | host | invokes `shuru checkpoint create`, mounts the recipe read-only, verifies the result boots Node **and renders a DOM** |
| `provision.sh` | inside the VM | downloads + checksum-verifies Node, installs to `/usr/local`, apt-installs Chromium, writes `/etc/attest/base-release` |
| `node-version.env` | both | the pinned Node version and its SHA-256 — the single thing you edit to bump Node |

Determinism is bought two ways for Node: an exact patch pin (never a range, so a
failure can be attributed to Attest rather than to whatever Node shipped this
week) and a checksum verified inside the VM before anything is unpacked. Node
comes from the official tarball rather than apt/NodeSource because apt resolves a
moving target at build time.

**Chromium is deliberately not held to that bar.** apt resolves whatever the
archive holds on build day, so two machines building a week apart can carry
different Chromium builds under one identical revision digest. ADR-006 accepts
that and buys visibility instead of reproducibility: `ATTEST_BASE_CHROMIUM_VERSION`
in the release file names the build, so a screenshot can be attributed to one.
Folding the resolved build into the revision hash was considered and rejected —
the host has to be able to compute the expected revision from recipe bytes
*without building*, which is the property that makes the staleness gate work.

## When you change the recipe, bump the revision pin

`provision.sh` stamps `ATTEST_BASE_REVISION` into `/etc/attest/base-release` — a
digest of the recipe's own bytes, so it changes automatically whenever what the
image contains changes. The adapter pins the revision it ships in
`src/backends/shuru/base-image.ts` and **refuses** a session whose image reports
a different one, which is what stops a user layer built on a superseded base
from silently running an outdated runtime.

So editing anything here is a three-step change:

```bash
$EDITOR scripts/attest-base/provision.sh         # 1. change the recipe
scripts/attest-base/build.sh --force             # 2. rebuild the image
# 3. set ATTEST_BASE_REVISION in src/backends/shuru/base-image.ts to the value
#    printed by `shuru run --from attest-base -- cat /etc/attest/base-release`
```

Only `node-version.env` and `provision.sh` feed the digest — `build.sh` runs on
the host and leaves nothing in the image, so editing it changes no revision.

`tests/backends/shuru/base-staleness.test.ts` recomputes the digest from the
recipe on disk and fails if step 3 was skipped, so a forgotten pin is a red test
rather than a stale image in the wild. Users on a layered checkpoint get the
refusal with both rebuild commands in the message.

## Measured cost (Apple Silicon, shuru 0.6.3, 2026-08-24)

Measured on the image this revision builds. The "before" column is the same
machine's Chromium-free base (2026-08-06), so the deltas are what ADR-006's
one-image decision actually costs.

| | Node only | **With Chromium** |
|---|---|---|
| Cold build, from an empty checkpoint | 30.1 s | **226 s** (3 m 46 s) |
| Checkpoint size | 292 MB | **1438 MB** (content-addressed) |
| Guest disk used, of the 4096 MB rootfs | 427 MB | **1099 MB** |
| Boot from checkpoint to command output | 0.44 – 0.65 s | **0.60 – 0.63 s** |
| Building a layer with `--from attest-base` | 0.9 s | **0.75 s** |
| Layer size on top of the base | +2 MB | **+2 MB** (CAS-shared) |
| Cold browser start → rendered DOM, in-guest | — | **748 ms** first, **266 – 279 ms** after |

Read the deltas in that order, because they are not equally expensive:

- **Boot did not move.** It is still sub-second, so the property that made test
  tiering possible survives: a VM per test case is affordable, and tiers need not
  share a session for speed. The image grew 4.9×, but a checkpoint boot maps the
  disk rather than reading it.
- **The build got 7.5× slower**, and `--force` runs it twice (a replacement is
  built and verified before the working image is deleted), so budget ~8 minutes
  for a rebuild instead of one. "Just rebuild it" is no longer a free answer to
  a doubt about the image's state — but it is still a coffee, not an afternoon.
- **Cold browser start is a third of a second** once the guest's page cache is
  warm; the first launch in a fresh VM pays ~750 ms. That is the floor under any
  real web scenario, before the app under test or a model is involved.

Two floors bound the session, and they are set in different places:

- **Disk: 4096 MB, fixed at build time.** `build.sh` passes no `--disk-size`, so
  the rootfs is shuru's 4096 MB default, of which the image occupies 1099 MB.
  This is the only place the number can be chosen: `--disk-size` sizes the rootfs
  on a *fresh* boot only, and a `run --from <checkpoint>` silently ignores it
  (asking for 512 MB still yielded the built 4096 MB). No adapter option can
  raise a session's disk after the fact.
- **Memory: 4096 MB, set by the adapter.** `DEFAULT_MEMORY_MB` in
  `src/backends/shuru/config.ts` raises shuru's own 2048 MB default. It is a
  workload budget, not a measured floor — `--dump-dom about:blank` succeeds here
  at every size probed down to 512 MB, because an empty page exercises process
  startup and nothing else, which is exactly what a real page plus Stagehand's
  Node process and its DOM snapshots do not resemble. The number is a
  browser-session budget proven in prior production use. Erring high is free — the
  ceiling is backed on demand, not reserved: an idle guest holds the VMM at
  ~27 MB of host RSS whether it booted at 2048 MB or 4096 MB, and the boot times
  above are within noise of each other. Erring low is not free: a guest that
  exhausts memory mid-run surfaces as a killed browser, which reports an
  infrastructure failure where a test verdict belongs.

## Layer your own image on top

Whatever your tests additionally need beyond Node and a browser — a database
client, your app's dependencies — goes in *your* checkpoint, built from ours:

```bash
shuru checkpoint create my-app-tests --from attest-base \
  --allow-net --allow-host deb.debian.org \
  -- sh -c 'apt-get update && apt-get install -y --no-install-recommends postgresql-client'
```

Verified working: a layer built with `--from attest-base` inherits Node 22,
Chromium and `/etc/attest/base-release`, and costs about a second plus whatever
your own install does. Do **not** re-stamp the release file in your layer — the
staleness gate reads it to identify the base you built on.

## Substrate facts worth knowing before you write against it

Observed on shuru 0.6.3, and load-bearing for the adapter:

- **Mount sources must live under the CWD** shuru is invoked from. A path
  elsewhere is rejected outright, so resolved session files have to be staged
  repo-locally.
- **A `:ro` mount is still writable from inside the guest** — the writes land in
  the guest overlay and never reach the host. That is exactly the property
  ADR-004 D9 relies on: the host filesystem is not an artifact channel.
- **No network at all without `--allow-net`**, and `--allow-host` narrows it
  further. The default allowlist stays empty (ADR-004 D6). A blocked host
  surfaces as `curl: (6) Could not resolve host` — an ordinary connection
  error, so the allowlist is the first thing to suspect.
- **Port forwarding (`-p HOST:GUEST`) needs no network grant.** The daemon
  connection that carries evidence back (ADR-004 D9) therefore works while the
  session's outbound allowlist is empty; the two are not in tension.
- **`shuru checkpoint create` saves the disk state even when the provisioning
  command fails.** The exit code does propagate, but a checkpoint under that
  name now exists — so a build script must clean up after itself.
- **The guest's `/bin/sh` is dash**, whose `command -v` honours only its FIRST
  argument and silently discards the rest. `command -v a b c` reports nothing
  for `b` and `c` even when they exist.
- **There is no `/dev/shm`.** `/dev` is a bare devtmpfs with no tmpfs under it,
  which is why every Chromium launch needs `--disable-dev-shm-usage`. `/tmp` is
  tmpfs, so redirecting there costs nothing.
- **`--disk-size` is ignored when booting `--from` a checkpoint.** It sizes the
  rootfs on a *fresh* boot only; a checkpoint boot always gets the disk the
  checkpoint was built with (asking for 512 MB still yielded the built 4096 MB,
  and asking for 8192 MB did not grow it). The session disk is therefore decided
  once, in `build.sh`, and no adapter option can change it afterwards.
- **An armed `--allow-host` allowlist does not block plain-HTTP traffic** to a
  listed host: `apt-get update` against `http://deb.debian.org` completes under
  the build's narrowed allowlist.

## Tests

`tests/backends/shuru/vm-lifecycle.tier1.test.ts` is the tier-1 suite against
this checkpoint: boot and Node on PATH, the provenance marker including the
Chromium stamp, a headless Chromium that actually renders a DOM under the three
mandatory flags, a read-only mount, guest writes staying off the host, port
forwarding, the empty-by-default network allowlist and `--allow-host` narrowing,
teardown leaving no residue.

It **skips with a stated reason** when `shuru` or `attest-base` is absent, so
the suite stays green on a machine that has neither. The allowlist cases skip
separately when the host itself cannot reach `nodejs.org` — without one host
that genuinely answers, "blocked" would prove nothing.

`tests/backends/shuru/session.tier1.test.ts` is the ADAPTER's tier-1 suite
against the same checkpoint, driven through `shuruProvider` rather than the CLI:
bundle transfer, daemon boot, verb proxying, plain-env delivery, evidence over
the daemon connection, idempotent teardown, session isolation, and the network
allowlist end to end. It skips on the same terms.
