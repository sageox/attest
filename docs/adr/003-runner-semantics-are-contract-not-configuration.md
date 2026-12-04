# ADR-003: Runner Semantics Are Contract, Not Configuration

**Status:** Accepted
**Date:** 2026-07-16
**Decision Makers:** Attest maintainers
**Related:** [ADR-001](001-extract-attest-as-a-standalone-framework.md) (host app file)

## Context

An early `createAttestApp` sketch showed three boolean runner
flags — `multiPersona`, `gangScheduling`, `callerAssertedOutcome` — that
appeared once and were never explained. Research into the original harness
established that each names real, load-bearing behavior:

- **Multi-persona execution:** the compiler's bind-persona pass binds every
  Gherkin step to a named actor (with "Claude"-subject steps binding to the
  last-named human actor); the runner fires one session per distinct persona
  and shares captured exports across all personas' steps. The original runner
  carried a hardcoded mirror of the product's persona table, guarded by a
  drift test.
- **Gang scheduling:** the orchestrator pool's admission algorithm. N
  concurrent session creates carry a shared gang id (`scenarioInstanceId`)
  and `gangSize = N`; the pool admits the gang all-or-nothing once all N
  members have arrived and capacity fits N, preventing partial start and
  cross-scenario deadlock. Strict FIFO prevents starvation; a single-persona
  scenario is a gang of one on the same code path. Assembly (2 min) and
  capacity-wait (60 min) timers bound a gang's life.
- **Caller-asserted outcome:** the runner stamps a per-scenario business
  verdict (`passed|failed|skipped|unknown`) on session delete, and a
  caller-asserted run verdict (`passed|failed|mixed|aborted`) on finalize —
  kept separate from session lifecycle status so reports can distinguish
  "session ended cleanly" (infrastructure) from "scenario assertions passed"
  (business). A session can end cleanly while the scenario failed.

None of these has a coherent "off" position: disabling gang scheduling
permits deadlock, disabling caller-asserted outcome collapses business
verdicts into infrastructure status, and disabling multi-persona silently
breaks compiled scenarios that bind multiple actors.

## Decision

Drop all three flags from the Attest app configuration. The behaviors ship
always-on as part of the framework's contracts:

- Multi-persona binding is compiler semantics (RunSpec/RunPlan contracts);
  per-persona sessions and cross-persona export sharing are runner
  semantics.
- All-or-nothing gang admission is the orchestrator's session-admission
  contract, including attach-before-wait record visibility.
- Caller-asserted scenario and run outcomes are part of the session-delete
  and run-finalize protocol and the report schema, with `unknown` as
  the default when a caller asserts nothing.

The honest configuration surface hiding behind the fake flags:

- **Persona corpus location** — project config points at the personas
  document (e.g. `personas.md`); the framework parses its frontmatter.
  The original runner's hardcoded persona table mirror MUST NOT be ported.
- **Gang timers** — assembly and capacity-wait timeouts become orchestrator
  configuration (today `BDD_GANG_ASSEMBLY_TIMEOUT_MS` /
  `BDD_SESSION_QUEUE_TIMEOUT_MS` env vars).

## Consequences

### Positive
- The app file cannot express incoherent runner states; the "app
  registration is declarative" claim gets stronger.
- Persona definitions return to project corpus where they belong, removing
  a framework↔corpus drift hazard (today mitigated only by a sync test).
- The app-registration contract surface shrinks by three unexplained options.

### Negative
- Projects cannot opt out of behaviors they never need (a strictly
  single-persona project still carries gang-of-one admission — harmless,
  same code path).
- The early app-file sketch is now stale and must not be copied verbatim.

### Constraints
- Persona definitions MUST be loaded from project corpus; the framework
  MUST NOT embed a persona table.
- Persona binding rules and the persona corpus MUST remain selectionManifest
  inputs (stale-plan protection when personas change).
- Reports MUST display the caller-asserted verdict as the headline and
  session lifecycle counts separately (the "read order" rule).

## Alternatives Considered

### Keep the flags as documented no-ops or validation-only switches
Rejected: a flag that cannot be turned off is API noise, and one that can be
turned off invites incoherent configurations the framework then has to
define behavior for.

### Make gang scheduling opt-in per scenario
Rejected: admission atomicity is a pool-level correctness property; opt-out
scenarios could still fragment capacity and deadlock opted-in ones.

