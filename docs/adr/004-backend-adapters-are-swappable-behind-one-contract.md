# ADR-004: Backend Adapters Are Swappable Behind One Contract

**Status:** Accepted
**Date:** 2026-08-06
**Decision Makers:** Attest maintainers
**Related:** [ADR-001](001-extract-attest-as-a-standalone-framework.md) (host/VM
topology, no-SageOx-defaults, explicit allowlists);
[ADR-002](002-session-resources-port-fixed-daemon-behavior-def.md) (deferred
provider interface, now defined)

## Context

The orchestrator work defined `SessionProvider` as the one seam between the
orchestrator and whatever actually stands up a session, and shipped a fake
in-process implementation of it. This ADR adds the first real one: Shuru, a microVM sandbox.

Shuru is not meant to be the only backend. Cloud sandboxes (E2B and
equivalents) target the same job, and third parties should eventually be able
to write a backend for their own infrastructure without changing Attest. That
ambition is not funded yet — the interface has to prove itself against a real
implementation first — but it governs the decisions now, because an interface
that only Shuru can satisfy cannot be opened later without breaking everyone.

The decisions below were reached by walking every open question in the
backend design notes one at a time. Several were recorded there as settled and
are overturned here; those are called out explicitly.

The load-bearing distinction this ADR introduces is **core** versus
**adapter**. The design notes framed ownership as "framework versus user", which
conflates two different things: the framework core, which must know nothing
about any specific backend, and the Shuru adapter, which is code we ship and
maintain but which is backend-specific by definition. Enforcement, proxying,
networking, and command construction are adapter concerns, not core ones.

Shuru capabilities cited below were verified against the installed CLI
(`shuru 0.6.3`), not inferred from documentation.

## Decision

### 1. A backend is a swappable implementation, packaged inside Attest for now

Backend adapters ship inside `@sageox/attest` behind their own entry point and
their own files, with no reference from core. They are not separate packages —
splitting now would freeze an unproven interface across a package boundary for
the benefit of one consumer.

The interface is nonetheless designed as if it were already public: every
decision below must be expressible without knowing that Shuru exists.

### 2. The session receives data, never the project's code

Unchanged from ADR-001 and restated only for orientation: the session daemon
loads the JSON-only `ProjectBundleManifest`, never `attest.server.ts`. This is
what makes a swappable backend possible at all — a backend that had to execute
the project's registration file would need the project's source tree and
toolchain inside the session.

The guarantee is about LOADING, not about presence. Configuration reaches a
session as DATA — the JSON manifest plus the generated bundle modules — which is
precisely why nothing in a session has to execute the host's registration file.
A file merely sitting in a directory is not the violation; a loader importing it
is. So the guarantee is made mechanical at the one place it can be: the reader
that turns a manifest specifier into an `import()`.

A manifest is a **declared** trust boundary (decision 10): its schema accepts any
specifier string, because resolution is the loader's job. Every reader that then
turns a specifier into a filesystem or import operation — the core resolver, the
host loader, and the guest loader inside the session — therefore resolves it
through ONE shared containment rule before touching the file it names, rather
than three hand-written copies. Three copies is how one ends up missing: the
guest loader `import()`ed `runtimeEntry` unchecked, so a stale or hand-edited
manifest naming anything at all was simply executed inside the session, which is
the one place where nothing downstream can notice.

The rule is deliberately small — a specifier must be bundle-relative and must
stay inside the bundle root — and its job is proportionate: a bundle is
self-contained by construction, so a specifier that leaves it is a generation or
authoring mistake, and refusing it names the document instead of failing later as
an ENOENT or as a module loaded from somewhere nobody intended.

*Amended 2026-08-21, removing three layers
this decision had accumulated: a substring check refusing any basename
containing `attest.server`, the re-application of that check and of containment
to the `realpath`, and a byte-provenance record carried into every session. All
three were built to defeat ALIASING — a symlink, then a hard link, then an
overwrite, each round finding the next name-shaped hole because each round was
asked to look for one. The threat they answered does not exist in this system's
model: Attest does not defend against the PROJECT AUTHOR, who already controls
what runs in their own tests, and a name check is in any case both unsound (it
refuses a legitimate `attest.server-helpers.js`) and useless (it permits the same
bytes under any other name). What is kept is what closes a real, observed hole:
the guest loader validating its entry before importing it.*

### 3. The core resolves what the session needs; the adapter decides how

The core resolves the session's required files from the bundle manifest and
hands the adapter an abstract list: content, the location it is needed at, and
whether it is writable. Never host paths. The adapter chooses the mechanism —
bind mount, copy, or upload — so a backend not running on the same machine can
still satisfy the list.

This replaces the hardcoded host-mirror mounts in today's SageOx harness.

Two things the original wording left open, settled when the decision was
actually built:

- **"Content" means literal content**, carried on the entry — not a reference
  the adapter dereferences. A reference is a host path wearing a different
  name: an adapter that had to dereference one could only ever be a local one.
  Bundle material is a JSON manifest plus transpiled ESM modules, so carrying
  bytes costs little and is what keeps the list satisfiable by upload.
- **The core also states the LOCATION**, and an adapter reads the bundle root
  back off the list rather than assuming a constant. The alternative — each
  adapter choosing where project material lands — puts a decision the session
  daemon depends on in N places.

The core resolves the list from the bundle `attest exec` generates for the
registry it has just finalized, so the material a session runs cannot lag the
code under test. A backend adapter therefore accepts NO project configuration
of its own.

*Implemented after the original Accepted date, after a review found the decision unbuilt: `SessionSpec` carried no file list, the Shuru
adapter took a `bundleDir` in its OWN configuration, and the CLI generated no
bundle at all — so a configured backend ran whatever a user had staged by hand,
and `attest exec` against a real backend was not a working flow.*

*Amended again by an adversarial review (2026-08-07), which found the constraint still had one live exception:
a `runtimeDir` option on the Shuru adapter's configuration took an arbitrary host
path, copied it into staging, and EXECUTED its daemon entry — the `bundleDir`
hole through a third field. The exception behind it is real, not sloppiness: by
decision 10 the adapter must supply the session runtime, so ONE tree of
executable content legitimately does not come from `spec.files`. The resolution:
the runtime is **derived** from the adapter's own module location, and nothing in
configuration can redirect it. What this protects is PORTABILITY, not a boundary
against the project's author — an adapter option naming a tree of session content
is a way to run material that never went through bundle generation, which makes
the core-resolved list stop being the definition of what a session runs, and a
second backend receiving different inputs is exactly what decision 3 exists to
prevent. The runtime's session location is also kept **disjoint** from project
material in both directions, for a mechanical reason: the adapter has already
committed to mounting that location, so a resolved entry covering it shadows the
daemon's own code and one nested inside it puts a mount inside a mount — both
produce a session that fails to boot with nothing on the host to explain why.*

*Amended a third time by a follow-up review (2026-08-07),
which found the same shape in its THIRD incarnation. Adapter config's `bundleDir`
was closed, then a `files` option of the same type, then a `runtimeDir` option —
and it reappeared as a second positional parameter on the adapter's published
factory: a launcher object with a `runtimeDir()`, usable by any consumer because
TypeScript is structurally typed, so withholding the TYPE hides the parameter
without removing it. Each earlier fix closed one INSTANCE; the shape closes only
when the published entry point exports nothing that names a tree of executable
session content at all. The adapter factory therefore takes configuration and
nothing else (ordinary API hygiene: a published function with an undocumented
second parameter is a maintenance liability regardless of what one does with it),
the internal test seam lives in a module the package's `exports` map does not
publish, and the runtime is derived inside the staging code. The published
surface is only checkable against the BUILT package — an in-repo test imports
source paths and never sees `exports` — so a consumer is compiled against the
dist typings and the deep path resolved the way Node does, which is also the
independent proof that the export map itself works (the packed-tarball fixture
check).*

*Amended 2026-08-21: the adapter-owned-runtime
CHECK — asserting the derived tree is one of the locations derived from the
adapter's own module URL and carries a build-emitted marker — is removed. Since
nothing outside the module can name that tree, the check re-verified a value the
same file had just computed, and what it defended against (a caller pointing the
adapter at some other tree) is the project author configuring their own machine,
not an attack. The derivation itself is the mechanism; staging still fails fast
with "run `pnpm build`" when the derived tree carries no daemon entry.*

*A third amendment from the same review concerns
adapters that CACHE what they load: caching one bundle for a provider's lifetime
serves a later session the earlier session's modules, whatever the core resolved
for it — the staleness this decision exists to remove, reappearing behind an
adapter's own optimization. Reuse is legitimate (a backend really does mount one
image per run); keying it by anything other than the list's CONTENT is not.*

*Tightened by an earlier adversarial review, which found the first implementation
replacing `bundleDir` with a `files` option of the same abstract `SessionFile`
type — reopening the hole through a differently-named field. Nothing in that
type distinguishes a user's fixture tree from the project's own driver/executor
modules, so it remained a way to run material that never went through bundle
generation. The constraint is therefore read literally: **adapter configuration
contributes NO session content at all**, and the adapter's file list is exactly
`spec.files`. Adapter-owned fixture content, if it is ever wanted, needs an
enforced invariant keeping it disjoint from the bundle root — a reserved
read-only location validated against `SESSION_BUNDLE_DIR` — which is a separate
decision, not a doc comment on an unguarded field.*

### 4. The address of the system under test is passed through untranslated

The user declares where the application under test lives. The core passes that
value through verbatim. Making it reachable from inside a session is the
user's problem, solved however they choose.

The address is **informational to the adapter**: it is on the spec because a
backend that must punch a route, program a proxy, or map a port cannot get it
any other way, and an adapter whose sessions already sit on the host's network
legitimately reads nothing from it. It is not the address a step calls —
executors take theirs from their own configuration — because deriving an
executor address from it is precisely the translation this decision forbids.

**Overturns the earlier design notes,** which had the framework deriving the SUT host per session.
Address translation depends entirely on a backend's networking model, and any
policy the core imposed would be wrong for some backend.

### 5. Environment values and secrets are different channels

- **Plain environment values** — ordinary non-sensitive configuration. The core
  resolves them and passes name and value.
- **Secrets** — the core passes **approved names only**. The adapter resolves
  and applies each one through its substrate's own secret mechanism.

Conflating these forces one policy on both. Today's `SessionSpec.envBindings`
does conflate them, carrying resolved secret values through the core.

How a secret is stored, whether it is proxied or injected, and which hosts it
applies to are adapter concerns configured by the user in adapter config. The
core holds no credential value and knows no binding. Shuru's
`--secret NAME=ENV@HOSTS` reads the value from a host environment variable and
scopes it to named hosts; that shape is adapter config, invisible to core.

Redaction of both channels from emitted artifacts is unchanged.

Because the core no longer holds a secret VALUE, it cannot exact-match one an
adapter quoted back in an error. Only the party that RESOLVED a value can mask
it, so masking what it resolved is an adapter duty, discharged by
`redactAdapterError` over every throw the core can surface — `provision`, the
teardown hook, and the daemon client rejecting an `invoke`. All three are the
same adapter code, against the same substrate, with the same resolved
credentials in scope, and all three reach the run report through a session
`failureReason` or a persisted step reason. On top of that the core exact-masks
the PLAIN env values it resolved itself and applies the generic credential-shape
scrubber. The core also does not re-raise an adapter's raw invoke rejection to
its callers: it raises the redacted reason, so a caller that formats the failure
into evidence (the runner does) cannot republish an unmasked copy.

*The invoke channel was added after the original Accepted date by an
adversarial review, which found it copying a raw adapter message into
`failureReason` and into the step diagnostic while provision and teardown were
already redacted.*

*Amended 2026-08-21: the same review's amendment also
made a message the adapter had not explicitly ATTESTED as scrubbed be WITHHELD
whenever a session declared any secret name, and that gate is now removed. Its
origin was a hypothetical — an adapter that resolves a secret and quotes it in a
startup error — which no shipped adapter does; its cost was immediate, because
the in-process provider did not attest, so every provisioning failure in a
session that merely declared a secret had its diagnostic replaced by advice about
adapter code the user had not written (a typo in an executor export name printed
as "the adapter must attest"). Masking costs nothing when there is nothing to
mask; withholding costs the diagnostic on every failure. Secret redaction is
unchanged and is met by masking: values the core resolved, plus values the adapter resolved,
plus the shape scrubber.*

### 6. Network allowlists are declared by the user, and the adapter declares whether it enforces them

The user declares permitted hosts; the core passes the list through; the
adapter enforces it using its substrate. The default is **empty** — a direct
consequence of ADR-001's prohibition on SageOx-specific defaults, and the
reason today's `shuru.json` (which bakes in Anthropic and Claude hosts) must
not port.

**Not every substrate can enforce a host boundary at all.** An adapter whose
sessions run in the host process has no boundary to hang an allowlist on: an
executor's `fetch` is the host's. Enforcement is therefore a **declared
capability of the adapter**, not an assumption the core makes about every
backend, and the core acts on the declaration:

- **Declared hosts, non-enforcing adapter** → provisioning **fails** with a
  diagnostic naming the gap. The user asked for something this backend cannot
  do; running anyway would produce a green run whose report lists hosts nothing
  restricted.
- **Nothing declared, non-enforcing adapter** → the run proceeds, and the run
  report **records that no network restriction was enforced**. Nothing was
  asked for, so nothing is refused — but the evidence must not imply a boundary
  the run never had.
- **An adapter that declares nothing** is treated as non-enforcing. Silence is
  never credited as a guarantee.

This is the allowlist analogue of decision 5: make the capability explicit
rather than assume every backend has it. Empty-default-with-no-enforcement is
worse than having no allowlist, because it reads as deny-all and behaves as
allow-all, under a report that says the hosts were declared.

Blocked requests are **not** reported back through the interface. No general
mechanism exists to detect them across substrates, so they surface as ordinary
test failures.

*Amended after the original Accepted date by an adversarial review, which found the shipped in-process provider
copying `allowHosts` into a manifest nothing enforces.*

### 7. User configuration is typed code, split by portability

Configuration is TypeScript, not a JSON file, and divides along one line:

- **Portable** (`SessionConfig`, core): the SUT address, plain environment
  values, approved secret names, permitted hosts. Meaningful to any backend.
- **Backend-specific**: passed to the adapter factory the user constructs.
  For Shuru: checkpoint name, memory, CPUs, secret bindings. Closed over by
  the returned provider; it never appears in `SessionSpec`, so core never
  learns that checkpoints exist.

Mixing them into one object silently makes a suite non-portable — switching
backends would mean rewriting configuration that looked generic.

JSON appears only where something crosses a boundary: the bundle manifest and
resolved files into the session, and a redacted copy of resolved configuration
into the run report for reproducibility. Adapter configuration stays a live
host-side object. This extends the principle already stated for `AttestConfig`,
which is documented as an in-process object that never crosses the VM boundary.

### 8. The adapter constructs the invocation; there is no raw escape hatch

The user never writes a backend command line. The adapter builds it from
`SessionSpec` plus its own configuration. Raw flag passthrough is **not**
offered: it would let a user contradict decisions made deliberately here —
re-enabling network access outside the allowlist, or mounting outside the
resolved file list — turning guarantees into suggestions, and making failures
harder to support because the failing run may use a command Attest never
generated.

Named, typed options are added as real needs appear.

### 9. Evidence returns through the daemon connection

Artifacts come back over the daemon client. The interface makes no
shared-filesystem assumption, because a cloud sandbox cannot mount the host's
disk. An adapter that does have a shared filesystem may use a writable mount as
an optimization behind that contract, but a writable host mount is rejected as
the contract itself: it grants the session write access to the host filesystem,
the exact property a sandbox exists to prevent.

`SessionSpec.artifactsDir` currently hands the adapter a host path, which
assumes the shared-filesystem model.

### 10. The adapter provides the session runtime; the user layers on top

The adapter owns getting the daemon's runtime into the session image and ships
a base checkpoint (`attest-base`) to do it. Users build their own checkpoint on
top of ours for whatever their tests additionally require.

**Overturns the earlier design notes,** which assigned the recipe to the user with the framework
merely documenting expected contents. `attest-base` therefore changes hands: it
is an artifact we own and maintain, not a reference example users copy. It is
also not the template `attest init` scaffolds — a shipped image has
nothing to copy. `attest init` generates the typed configuration and a thin layering
recipe instead.

Shuru supports `checkpoint create --from <existing>`, so layering is a real
capability rather than an invented one.

A consequence made explicit by an adversarial review: because the runtime
is adapter-supplied, an executor factory has **two possible provenances**, and
the bundle records which. A project's own factory is transpiled into the bundle
and imported by its runtime entry. A factory the runtime already ships — the
built-in `web` / `cli` / `rest-api` executors, whose definitions declare
`module: "@sageox/attest"` — is carried as a DECLARATION only, and the daemon
binds it to the factory it already holds. Neither vendoring the framework's own
source into every bundle (a second runtime in the session, at the generating
version rather than the serving one) nor importing the bare specifier from the
bundle directory (nothing installs the package beside a bundle, on any backend)
is workable. Only names the runtime actually publishes resolve: a manifest is a
declared trust boundary, so the daemon binds from a fixed table rather than
`import()`ing whatever specifier the manifest names.

*Recorded after the original Accepted date: making bundle generation mandatory
for every backend had made a project that registers ANY built-in executor
unrunnable on every backend, including the previously-working local one, because
the generator had no provenance for a bare specifier and refused it.*

*Amended 2026-12-03: a third provenance, the executor package, declared and
version-checked; see [the amendment](#amendment-2026-12-03-executor-packages).*

### 11. There is no default backend; a session runs on a configured one or the command fails

*Added after the original Accepted date (2026-08-21), after a review found `attest exec` silently falling back to an
in-process backend nobody configured.*

A session-creating command resolves the backend the project configured. If the
project configured none, the command **fails** with a diagnostic naming the
remedy — the `useSessionProvider` call to add, in `attest.server.ts`, and the
adapter to construct. It does not fall back to anything.

Until this decision the CLI did fall back. `attest exec` with no configured
provider silently constructed an in-process adapter and ran the project's
scenarios **inside the host process**: real sessions, real drivers, real
subprocesses, on a substrate that isolates nothing and — by decision 6's own
capability declaration — enforces no network allowlist. That was never agreed:
the extraction sanctioned a fake provider as a TEST DOUBLE for the contract
suite, and a test double reachable by default is a shipped local backend under
another name. Three things made the fallback worse than a missing feature:

- It was **silent**. A user's first run succeeded, so nothing prompted them to
  think about isolation at all; the run report's `network.enforced: false` is
  the only trace, in a field nobody reads on a green run.
- It was **the path of least resistance**. Configuring a real backend is work;
  the fallback rewarded skipping it, so the substrate a project ends up on gets
  decided by inertia rather than by anyone's judgment.
- It made the local path **special**. Decision 3 exists so that every backend
  receives the same core-resolved list; a default backend that only exists
  because nothing else was configured is the one path a project never chose.

So the three ways to have a local backend are all closed at once: the CLI's
implicit fallback is gone, `src/cli/in-process-provider.ts` is deleted, and the
fake provider is neither exported from the package root nor included in the
published build. Its test seams (fail one persona's standup, throw from
teardown) move to the fixture projects that use them, where they belong: a
fixture is a project, and a project now declares its own backend.

This is not a defence against a hostile project author — a project author may
configure whatever backend they like, including a host-process one they wrote
themselves, and one of this repo's fixtures does exactly that. What the decision
removes is the backend nobody chose.

`attest prune` resolves the backend the same way and fails the same way. With no
default backend there is no honest "the local one had nothing to reclaim" answer
to give: an unconfigured project gets the same remedy, not a `0`.

## Consequences

### Positive
- A second backend can be written against this contract without core changes,
  and a cloud backend is not excluded by a shared-filesystem or
  host-networking assumption.
- The core never holds a credential value.
- Empty-by-default networking and no-SageOx-defaults are enforced by the shape
  of the contract, not by remembering to configure them.
- A run report never implies a network boundary the run did not have: the
  declared list and the backend's enforcement capability are recorded together,
  and the combination that would be a lie is refused before the run starts.
- Typed configuration removes the `shuru.json` file that is where SageOx-specific
  hosts were embedded.

### Negative
- A hard session death loses artifacts buffered but not yet retrieved. Mitigated
  by retrieving evidence as it is produced rather than at teardown.
- Blocked network requests surface as ordinary connection errors, so a missing
  allowlist entry reads as an application failure. Documentation must point at
  the allowlist as a first suspect.
- No escape hatch means an unanticipated backend flag requires a change to
  Attest rather than user configuration.
- A non-enforcing backend cannot run a suite that declares an allowlist at all:
  a user who declares hosts must either drop the declaration or move to an
  enforcing backend. That friction is the point — the alternative is a suite
  that appears to have been network-restricted and was not.
- **Running Attest at all now requires a VM backend** (decision 11). With no
  local backend and the fake unexported, the only backend this package ships is
  Shuru — so actually running a scenario requires Apple Silicon macOS or ARM64
  Linux, or an adapter the user writes themselves. Decision 1 kept the PACKAGE
  off that constraint by making Shuru opt-in behind its own entry point, and
  that is still true of installing and importing it; but the constraint arrives
  anyway for anyone who wants to RUN something, and it stays until a second
  backend exists. This is stated rather than mitigated: the honest cost of
  removing the default is that the remaining default is "none".
- **The packed-tarball check is directly affected.** That check is a clean fixture
  project that installs the packed tarball and runs a sample scenario; "runs a
  sample" now needs a real backend. The fixture E2E still runs green because the
  fixture project WRITES one, against the package's public exports — which is a
  real proof (the exports suffice to author a backend, decision 1's ambition)
  but no longer a proof about the tarball's out-of-box story. On a machine
  without Shuru, out of the box, a fresh install cannot run a sample. Closing
  that gap properly means a second, platform-neutral backend, not restoring the
  fallback.
- **`--runs-root` narrowed to the run report** (decision 11). The CLI used to
  construct the fallback adapter itself, and it passed the resolved runs root
  into it as `artifactsRoot` — so the flag happened to relocate captured session
  evidence too. With no CLI-constructed adapter there is nothing left to tell:
  `SessionSpec` carries no artifacts root by design (decision 9), and an adapter
  is constructed at import time in `attest.server.ts`, before any flag exists to
  read. So the flag now moves the run report, and where a backend writes captured
  output is that adapter's own configuration (decision 7) — which is where it
  belonged, but the narrowing is real and it is documented in `--help` and the
  README rather than papered over. This is NOT a case for a core→adapter
  artifacts channel: the honest fix is the runner-side artifact sink named as a
  negative consequence above (the core draining evidence through the daemon
  connection and persisting it under the runs root), which relocates evidence
  for EVERY backend instead of for the ones that opted in.
  **RESOLVED**: that sink shipped, so `--runs-root` again
  decides where captured evidence lands — `runtime/runner/evidence-sink.ts`
  pulls each session's artifacts into
  `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/` before
  teardown, without any adapter learning the path. An adapter's own
  `artifactsRoot` still governs where IT writes, as this repo's fixtures show.
- A new user's first `attest exec` fails. That is the intended trade — the
  failure is loud, names the remedy, and happens before any evidence exists to
  misread — but it does move a setup step from "later, if you care about
  isolation" to "now".
- The user is fully responsible for making the SUT address reachable from
  inside a session.

### Constraints
- Core MUST NOT reference any adapter; adapters are reachable only through
  their own entry point.
- The core MUST resolve the session's required files and pass them as abstract
  entries (content + session location + ro/rw). An adapter MUST NOT accept
  project material — or any other session content — through its own
  configuration: the list it satisfies is exactly `spec.files`.
- Every reader that turns a manifest module specifier into a filesystem or
  import operation — the core resolver, the host loader, the guest loader
  inside the session — MUST resolve it through the SHARED bundle-containment
  rule before touching the file it names, and a specifier that escapes the
  bundle root MUST be refused rather than loaded. The guest loader is the one
  that MUST NOT be skipped: inside a session nothing downstream can notice.
  Containment MUST NOT be extended into name heuristics (refusing a basename
  because of what it contains): such a rule refuses legitimate names and admits
  the same bytes under any other name, and the thing it purports to defend
  against — the project's own author choosing what their tests run — is not a
  boundary this system enforces.
- The published entry point of an adapter MUST NOT export anything that names a
  tree of executable session content — no launcher, no staging helper, no
  runtime path, and no parameter of any published function that accepts one —
  so that PROJECT material has exactly one route into a session (the
  core-resolved list) and backends stay interchangeable. Withholding a TYPE does
  not remove such a parameter: structural typing makes it usable anyway. The
  published surface MUST be verified against the BUILT package (typings plus
  `exports` map), because an in-repo test never applies it.
- A digest used as a cache key over structured data MUST be an injective
  encoding of it (length-prefixed or otherwise decodable). Separator-joined
  fields are injective only while no field can contain the separator, which
  file content and locations can.
- PROJECT material MUST reach a session through the core-resolved list and no
  other channel: an adapter MUST NOT accept a path to session content in its own
  configuration, because a backend is only interchangeable while the list is the
  definition of what a session runs. ADAPTER PLUMBING — where it stages, which
  binary it invokes, memory, cpus — is the adapter's own configuration and
  always was. The session runtime an adapter supplies (decision 10) is the one
  tree of executable content outside `spec.files`; it MUST be derived from the
  adapter's own location, and its session location MUST stay disjoint from
  project material in both directions so no mount shadows or nests inside
  another.
- An adapter that caches a loaded bundle MUST key the cache by the CONTENT of
  the resolved file list, so a session never runs an earlier session's modules.
- A bundle MUST NOT vendor the framework's own executor factories. An executor
  whose factory the session runtime provides is carried as a declaration, and
  the daemon MUST bind it from a fixed table of published exports, never by
  importing the specifier a manifest names.
- Every element of the interface MUST be expressible without reference to a
  specific backend.
- The core MUST pass secret names only; it MUST NOT resolve or hold secret
  values.
- Every message thrown by adapter code — `provision`, teardown, or a daemon
  client `invoke` — MUST be masked of the secret values the ADAPTER resolved
  before it leaves the adapter, and of the env values the CORE resolved before
  the core persists or prints it; it MUST NOT be re-raised raw to a caller that
  would reformat it. The core MUST NOT withhold an adapter's message: a
  diagnostic replaced by advice costs every failing run its explanation.
- The default network allowlist MUST be empty.
- An adapter MUST declare whether it enforces the network allowlist, and MUST
  declare it truthfully: carrying the list into a manifest, a log, or any code
  that does not gate egress is NOT enforcement. An adapter that declares
  nothing MUST be treated as non-enforcing.
- The core MUST NOT hand a non-empty allowlist to a non-enforcing adapter; it
  MUST fail provisioning instead.
- The run report MUST state whether network restriction was actually enforced,
  never only what was declared.
- The interface MUST NOT assume a filesystem shared between host and session.
- Adapters MUST NOT accept raw flag passthrough from user configuration.
- The core MUST NOT supply a default backend. A command that needs a session
  MUST resolve the project's configured adapter, and MUST FAIL with a remedy
  when there is none — never fall back to a local or in-process one. The package
  MUST NOT publish an adapter whose substrate is the host process, from the
  package root or any subpath; a test double MUST stay out of the built package.
- The missing-backend diagnostic MUST name the remedy in the user's own terms:
  the API to call, the file to call it in, and the platform limit of the adapter
  it suggests. It is the first thing a new user hits.

## Alternatives Considered

- **Separate package per backend** (`@sageox/attest-shuru`): rejected for now —
  real isolation, but it freezes an unproven interface across a package
  boundary and imposes lockstep releases for one known consumer. Revisit when
  third-party backends are actually funded.
- **Backend selected by a configuration string:** rejected — for the core to
  resolve a name to an implementation it must reference that implementation,
  which puts platform-limited code in every consumer's build.
- **Core computes the reachable SUT address:** rejected — see decision 4.
- **Core carries secret values with per-host binding metadata:** rejected —
  it puts credentials and backend-specific routing in the core to serve a
  mechanism the adapter already owns.
- **Requiring adapters to report blocked hosts:** rejected — no general
  detection mechanism exists, and mandating it raises the cost of writing a
  backend for uneven benefit.
- **Letting a non-enforcing adapter accept a declared allowlist and only warn:**
  rejected (decision 6 amendment) — a warning on stderr is not carried by the
  run report, so the artifact a reader trusts still implies a restriction that
  never existed. Refusing is the only outcome the evidence can be honest about.
- **Writable host mount as the artifact contract:** rejected — see decision 9.
- **Keeping a local backend as the default, with a warning:** rejected
  (decision 11) — a warning on a green run is not read, and the run report's
  `network.enforced: false` was already there and did not stop anyone. The
  substrate a suite runs on is a decision, and a default makes it by inertia.
- **Exporting the fake provider as a supported `./testing` entry point:**
  rejected — a fake backend one import away is the default backend again, chosen
  by whoever wants to skip setup rather than by whoever wants a test double. The
  contract suite reaches it by source path instead.
- **JSON configuration files:** rejected — untyped, requires a maintained
  schema, and ships a defaults file for consumers to inherit. `attest init`
  generates the typed equivalent.

## Not Covered Here

Deliberately excluded as implementation posture rather than architecture —
these change without breaking consumers, and freezing them here would make
them awkward to revisit. They are tracked as implementation issues:

- Fail-fast when the backend binary is missing, rather than installing it.
- No version gate until a real incompatibility establishes a floor.
- Interrupt-driven teardown plus an explicit cleanup command; no automatic
  prune at startup (it would destroy concurrently running sessions).
- Test tiering and local-first testing strategy.
- The platform limit (Apple Silicon macOS, ARM64 Linux) is scoped to the
  adapter and its tests, never to the package — the package installs, imports
  and compiles anywhere. Decision 11 is what makes that narrower than it sounds:
  RUNNING a session requires a configured backend, and today the only one this
  package ships is the platform-limited one. See the Consequences.

## Amendment (2026-12-03): executor packages

An executor can now ship as an npm package that a project installs and
registers by name. **Why: adoption.** A community executor must cost one install
and one `registerExecutor` line, not a custom VM image.

Decision 10 gains a third provenance:

| Provenance | `runtime.module` | Where the factory comes from |
|---|---|---|
| Project factory | `./executors/x.js` | Transpiled into the bundle |
| Built-in | `@sageox/attest` | The runtime's fixed table |
| Executor package | the package name | The project's install, staged into the session runtime |

**The trust boundary holds: declared, staged, version-checked.**

- **Declared:** the bundle generator resolves the package from the project's
  own `node_modules` and records `package: { name, version }` on the entry.
- **Staged:** the backend copies the package and its `dependencies` closure
  into the session runtime, beside an `@sageox/attest` that is the runtime.
- **Version-checked:** the daemon imports it only from that staged copy, and
  only at the manifest's version.

**Still refused:** a bare specifier without that provenance, a package subpath,
`optionalDependencies`, a package's credential and VCS files, and a second copy
of the framework.

**A render-only browser.** An executor declaring `browser: "render"` makes each
session start Chromium only to draw screens: nothing navigates, no model, no new
network channel, so ADR-005 holds.

<details><summary>Mechanics, alternatives, costs and constraints</summary>

**Content, never a host path.** The core reads the package closure from the
project's install and hands it to the backend on `SessionSpec.executorPackages`
as literal bytes, so decision 3 holds and a remote backend could upload it. A
backend that cannot stage packages leaves `capabilities.supportsExecutorPackages`
unset, and `attest exec` refuses before any session, naming the packages.

**Resolved from the project, not the framework.** In a pnpm workspace or a
linked checkout the framework's own `node_modules` never sees the project's
other packages. An uninstalled package is a bundle error naming the install
command.

**The closure.** `dependencies` and required peers, in npm's nested layout,
self-contained under the package's own `node_modules` so they never contend
with the runtime's packages for a root slot. A dependency is nested under its
dependent unless the copy Node would resolve from there (the nearest
`node_modules/<name>` walking up the staged tree) is already the one the host
resolved: a root copy of the right version does not count when a nearer copy
of another version hides it. A cycle across two versions that would need its
copies nested without end is refused, naming a dedupe. Types, source maps and
Markdown are stripped. `optionalDependencies` are never staged, even when
`dependencies` or `peerDependencies` names the same package (npm lets the
optional entry win): they are usually native addons built for the host, which
cannot load in a Linux guest, so a package must work without them. The
framework peer is never followed.

**Which files.** A linked or workspace package is a working tree, not a
published tarball, and every session receives what is collected. So each
package in the closure contributes what npm would publish from it. With a
`files` list, its entries are read in order (a file, a directory, or a glob);
a `!` entry removes what earlier ones added, and the last entry matching a path
decides it. `package.json`, `README*`, `LICENSE*`/`LICENCE*` and the `main`
target always ship, as npm forces them; the `exports` targets ship unless a `!`
entry removes them. Without a list, everything outside its own `node_modules`
is a candidate. Never collected, at any depth or through a link: `.git`, `.hg`,
`.svn`, `.env`, `.env.*`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.netrc`,
`.pypirc`, `.aws` and `.ssh`. Selection is decided from an entry's path before
it is resolved, so a link the package would not publish is never followed.
A selected entry's real path is resolved; a symlink whose target is outside its
package, or missing, is left out and counted in an
`attest.executor-package.link-outside-package` warning, which `attest exec`
prints. A directory reached through two paths is copied under each; only a
link back into its own ancestry is cut.

**The framework peer.** `@sageox/attest` inside a session is a two-file alias
that re-exports the runtime's own root entry, so a package and the daemon share
one instance of every module. A runtime carrying a package also stages what
that entry imports (`@cucumber/gherkin`, `@cucumber/messages`, `yaml`); a guard
test fails when the entry's static graph grows.

**Binding.** The daemon reads the staged `package.json`, refuses a name or
version other than the manifest's, resolves the specifier from inside the
runtime, and refuses a result whose real path is outside the staged package. An
entry with package provenance binds only this way, never through a bundle
module of the same id.

**Shared runtime.** The Shuru adapter keys its shared runtime by the packages'
content digest as well as the browser variant, so two installs never share one.
The host/guest protocol moves to revision 8: the descriptor's browser gains
`"render"` and manifest entries gain `package`, both of which an older daemon
would misread.

**The render-only browser.** `screenExecutor` declares it. `cli` does not: most
CLI runs draw nothing, and Chromium on every session is seconds each. A project
that wants `cli`'s `screen: true` registers `screenExecutor`. The descriptor
asks for `{ mode: "render" }`; the guest launches with no model and no
`baseUrl` (so no insecure-origin flag), skips the warm-up navigation, and
offers no live view. The renderer's tab was already script-free and offline.
The browser resource is marked render-only, and `web` fails every action
against it (`attest.web.render-only-browser`) before touching the page: a
driver that dispatches `web.goto` in a session that asked only to draw would
otherwise navigate without the real-browser checks below.
The Shuru adapter skips its web-only refusals (loopback or secret-bound
`baseUrl`, unset model key, fake microphone) for it. On a backend that cannot
stand up a browser, a render request is not made, and captures complete with
`captured: false`, as under `--dry-run`. This extends ADR-002's 2026-08-24
launch condition: a render request launches without a web executor.

**Alternatives rejected.**

- *Adopters bake packages into their checkpoint:* every adopter builds and
  maintains an image, and version drift between host and image is invisible.
- *An adapter option naming the project directory:* the shape decision 3's
  amendments closed three times; adapter configuration contributes no session
  content.
- *Resolve from the framework's install:* misses pnpm workspaces and linked
  checkouts.
- *Follow the framework peer from the project's install:* a second runtime in
  the session at another version, and split module identity.

**Costs.** Every session of a project registering a drawing executor pays a
Chromium launch. The package closure is read into memory once per `attest
exec`. A package whose required `dependencies` include a host-built native
addon still fails to load in the guest; that is the package's to fix.

**Constraints.**

- The daemon MUST NOT import a bare specifier unless its manifest entry carries
  `package` provenance, the specifier resolves inside the staged package, and
  the staged version equals the manifest's.
- A backend MUST NOT stage `optionalDependencies` or a second copy of the
  framework for an executor package.
- Executor package content MUST NOT include a file whose real path is outside
  its installed package, or a VCS or credential file.
- Executor package content MUST reach a backend as content, never a host path.
- `web` MUST fail every action against a render-only browser.
- A render-only browser MUST NOT navigate, call a model, or widen the session's
  network.

</details>

## Amendment (2027-01-01): a backend for real machines

Core now ships `hostSessionProvider` (`@sageox/attest/backends/host`), which runs
a session in the host process. **Why: some things no microVM can hold.** A
Windows desktop, an iOS simulator and a phone on a cable each needed their own
backend, and each wrote the same hundred lines: staging, queueing, masking,
teardown.

**Decision 11 holds: it is never a default.**

- **Chosen by name:** a project imports it and registers it. `attest init` does
  not write it, and no error falls back to it.
- **Honest about itself:** it declares no network allowlist and no browser, so
  the core refuses a project that needs either.
- **Not a test double:** real executors run against a real device. The fake
  provider stays unexported.
