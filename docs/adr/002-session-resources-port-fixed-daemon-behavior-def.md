# ADR-002: Session Resources: Port Fixed Daemon Behavior, Defer Provider Interface

**Status:** Accepted
**Date:** 2026-07-16
**Decision Makers:** Attest maintainers
**Related:** [ADR-001](001-extract-attest-as-a-standalone-framework.md) (executor registration
contract)

## Context

Executors need session-scoped attachments to the outside world — today a
Stagehand browser and a subprocess runner. The framework has claims on these
that are independent of any executor's use: forcible teardown that doesn't
trust user code, policy applied where the bytes flow (the subprocess runner
carries secret redaction; the browser carries cache config and a dry-run
stub), ambient evidence capture (console/network ring buffers, screencast),
and a single interception point for faking. We call attachments with such
claims *supervised resources*.

Design work sketched a full extension point: a `ResourceType` provider
contract mirroring executor types (serializable definition, in-daemon factory,
`SessionPolicy` toolkit, declared leases with lazy provisioning, conformance
tests) — motivated by hypothetical future resources such as a firmware test
rig. But the extraction already refactors registration, dispatch, RunSpec
format, and topology simultaneously, and parity with the existing SageOx BDD
gates is the riskiest deliverable. Every contract redesigned before parity is
another variable when scenarios diverge, and no second resource consumer
exists today to harden a public provider API against.

## Decision

v1 ports today's daemon behavior for resources unchanged, behind the already-
committed executor-facing façade:

- The daemon creates the fixed resource pair — Stagehand browser (with the
  dry-run stub escape hatch) and subprocess runner (with inline redaction,
  artifact routing, and diagnostics kill switch) — eagerly at session start,
  exactly as the original harness daemon does.
  *Amended 2026-08-24: the real browser is the
  default and the dry-run stub the `--dry-run` opt-in — see the Amendment
  (2026-08-24) below.*
- Executor factories receive a thin `resources` object over that fixed pair
  (`resources.require("browser" | "subprocess")`), preserving the public
  `InteractionExecutorFactory = (config, resources) => …` signature ADR-001
  commits to and the custom TUI executor depends on.
- No provider contract, no resource declarations, no lazy provisioning, no
  `SessionPolicy` toolkit, no `defineResource`/`registerResource` exports.

After the package is up, running, and proving parity, extracting the provider
interface becomes a purely internal refactor: custom executors written
against `resources.require()` do not break when the fixed bag is replaced by
a provider registry.

## Consequences

### Positive
- Removes an entire contract-design workstream from the extraction's largest
  serialization point (registration and dispatch).
- Parity debugging compares like with like — resource lifecycle behaves the
  same as the original harness daemon it is measured against.
- The public API surface frozen in v1 (`resources.require()`) is the part the
  later refactor keeps, so deferral does not create a breaking change.

### Negative
- A firmware-rig-class custom resource is blocked until the provider
  interface exists; the interim workaround (executor privately owns its rig)
  loses framework-guaranteed teardown and ambient capture.
- Browser machinery initializes even for projects that never register the web
  executor (today's eager-creation behavior).
  *Amended 2026-08-24: discharged by conditioning
  which launch function daemon-entry supplies, not by lazy provisioning — see
  the Amendment (2026-08-24) below.*
- The goal that an executor "receives only declared session resources" is
  satisfied in weakened form — factories receive only the `resources` object,
  but per-executor resource *declarations* arrive with the deferred
  interface.

### Constraints
- Executor factories MUST reach the browser and subprocess runner only
  through `resources.require()`; raw daemon internals (`ctx.sh`-style
  properties) MUST NOT appear in the public executor contract.
- Redaction, artifact routing, and the diagnostics kill switch MUST be ported
  inside the resource constructors (as in the original harness daemon), not delegated
  to executors.
- The deferred provider-interface work MUST be tracked as an issue, not
  left implicit.

## Alternatives Considered

### Public provider extension point in v1 (`defineResource`/`registerResource`)
Full `ResourceType` contract with policy toolkit and conformance tests.
Rejected for v1: stabilizes an extension API with zero external consumers
(the fake-extensibility trap in mirror image) and adds contract-design and
test scope to the extraction before parity exists.

### Internal provider seam, closed resource set
Built-ins constructed through a provider-shaped internal contract, enforced
by a seam test, exports deferred. The likely *shape of the later refactor*,
but rejected as v1 scope: it still requires designing the provider and policy
contracts now, which is the cost being deferred.

### Raw port with no façade (`ctx.sh` / `ctx.subproc` in the public contract)
Rejected: a custom TUI executor (the reference custom-executor case) needs a public
path to the subprocess runner, and freezing raw daemon internals into the v1
executor contract would force a breaking migration when the interface is
extracted.

## References

- The original harness daemon's `initStagehand` (dry-run stub) and
  `createSubprocRunner` (redaction, artifacts, kill switch) — the behavior
  being ported.

## Amendment (2026-08-24)

Real-browser sessions
([ADR-005](005-real-browser-sessions-widen-the-network-only-by-.md),
[ADR-006](006-chromium-ships-in-the-attest-base-image.md)) sharpen three
points this ADR left silent or implicit.

**Real is the default.** This ADR named the dry-run stub only an "escape
hatch," without stating which mode is the default; the implementation to
date has made simulation the de-facto default. That default flips: a
session with web scenarios runs against the real browser unless `--dry-run`
is passed, and the stub becomes the opt-in.

**Eager creation stays; the launch function is now conditional.** The
Negative consequence recorded above — "browser machinery initializes even
for projects that never register the web executor" — was free when "browser
machinery" meant the dry-run stub. With real Chromium it would become
seconds of launch time charged to every session, browser or not. The fix is
not lazy provisioning, which this ADR's Decision already puts out of v1
scope: the resource is still created eagerly, at session start, exactly as
decided above. What varies is which launch function daemon-entry supplies —
the real Stagehand construction only when the session descriptor asks for a
real browser (`SessionDescriptor.browser.mode === "real"` — the guest-side
contract daemon-entry actually reads; `SessionSpec.browser` is its host-side
orchestrator→provider counterpart) *and* the project's bundle manifest
declares a web executor; a subprocess-only project still eagerly gets the
free stub, unchanged. This discharges the recorded eager-cost negative
without touching the lifecycle model.

**A browser launch failure is a session provisioning failure.** Consistent
with this ADR's framing of supervised resources as framework-owned
attachments created at session start, a Chromium launch failure means the
environment broke before any test ran: it is classified as a session
provisioning (infra) failure, and no scenario is marked failed by it.

### Constraints (added)
- Real mode MUST be the default for a project whose selected plans use the
  web executor; `--dry-run` MUST be the only way to force the dry-run stub.
- daemon-entry MUST supply the real launch function only when both the
  session's real-mode request and the manifest's web-executor declaration
  hold; absent either, the eager stub MUST be used.
- A browser launch failure MUST be reported as a session provisioning
  (infra) failure, never as a failed scenario.
- The same classification MUST cover a real-mode session that reaches its
  handshake WITHOUT a real browser (the guest degraded to the stub — e.g. a
  manifest with no usable web-executor model reached the guest by bypassing
  the host preflight): the guest hello reports what actually launched, the
  host judges it, and the mismatch is refused as a provisioning failure. A
  real request either launches or fails provisioning; it never silently
  simulates under a report that says "real".

## Amendment (2026-09-09): Live CLI dispatch and collection preparation

Live CLI dispatch extends the fixed
subprocess resource to own children across dispatch calls. `cli.start`, `waitFor`,
`write`, `waitForExit`, and `stop` borrow that resource; no driver-local child or
out-of-band daemon API is introduced. `run` shares supervision while preserving
its historical result and log format.

Actions retain the three existing statuses. Nullable `completion` carries final
process facts only after output closure; there is no public process-state enum.
Handles and output cursors are session-scoped. Histories, active children, and
retained terminal results have explicit limits. macOS/Linux process groups use
SIGTERM followed by bounded SIGKILL escalation, including descendants holding pipes.

Each action can reference an immutable, atomically published redacted snapshot.
A separate evidence buffer withholds incomplete lines and redacts before eviction.
The runner calls the required internal daemon `prepareForCollection()` operation
before artifact collection on success and failure. Preparation closes resources,
flushes final snapshots, and rejects new invokes while preserving artifact transport;
backend disposal remains responsible for substrate reaping. Automatic cleanup warns
without changing the business verdict; cleanup failure is an infrastructure failure.
The Shuru host/guest protocol moves from revision 3 to 4 for this required operation.

This amends the unchanged-resource parity decision above while retaining its fixed
resource facade. It aligns with ADR-001's extraction boundary, ADR-004's single
provider/evidence transport contract, and ADR-005's browser/network posture; it
neither introduces another backend nor relaxes network permissions.

Alternatives rejected: background children owned by drivers bypass cleanup and
redaction; returning only a PID loses session ownership; disposing the backend
before collecting evidence destroys the transport. Costs are bounded retained
output, a required provider method/protocol upgrade, and explicit Windows rejection
for live actions. PTYs, restart reconnection, and SageOx consumer migration remain
outside this change. See [the live CLI guide](../guides/live-cli-processes.md).
