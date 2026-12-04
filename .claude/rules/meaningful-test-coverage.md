---
paths:
  - "**/*.test.ts"
  - "tests/**"
  - "fixtures/**"
---

# Meaningful Test Coverage — Layer Ladder, Failure-Half, Anti-Theater

**Scope:** loaded when reading/writing test files. Read BEFORE writing any
test, reviewing a test PR, or auditing coverage. The sections distinguish
coverage that catches real bugs from coverage that looks green and misses them.

---

## MUST: Place the test at the lowest layer that can falsify the claim

Ask: **what claim is this test supposed to prove?** Then place it at the LOWEST
layer that can actually falsify it.

| Claim to prove | Layer | Tooling |
|---|---|---|
| Pure logic (compiler matching, RunSpec parsing, module-id derivation, assertion evaluation, config merging) | Unit | Vitest; mock every external dep |
| Registration/finalization wiring (duplicate ids, unknown surfaces, invalid overrides, structured errors) | Contract | Vitest against the public SDK API only |
| Runtime behavior (dispatch routing, envelope transport, disposal order, timeout/teardown) | Integration | Fake session provider + in-process daemon client |
| Package boundary (no imports outside the package, CLI exit codes, npm pack contents) | Fixture E2E | Clean fixture project installing the packed tarball |
| Backend behavior (bundle transfer, env/network allowlists, artifact collection) | Backend E2E | Real Shuru-backed session; reserved for what fakes can't falsify |

Two placement smells:

- **Too high:** a fixture-project E2E asserting pure parsing logic — slow,
  flaky-prone, and a unit test could do it in 1ms.
- **Too low:** a unit test "covering" an interaction bug by mocking away the
  interacting layer. Each unit can be individually correct while the loop
  between them is the bug. A unit test with the wrong double cannot see a
  cross-layer bug.

---

## MUST: Cover the failure half, not just the happy column

For any feature touching dispatch, sessions, subprocesses, HTTP, or the
compiler freshness gate, enumerate the matrix before writing tests:

```
{input: valid | stale | malformed} × {executor: ok | error | timeout}
× {session: fresh | mid-invocation | invalid} × {resource: available | disposed}
```

A test PR that adds only the `valid × ok × fresh × available` column for a new
feature is **incomplete**. The review question is: **which failure cells does
this cover, and which are consciously deferred?**

The marquee cells for Attest:

- Precondition fails **after** initial success — executor action succeeds but
  the driver throws; invocation times out and cannot drain (session must be
  marked invalid and torn down, never reused)
- Completed-but-failed at the boundary — an HTTP 404 is executor-level `ok`;
  the RunSpec assertion decides pass/fail. Tests must not conflate the two.
- Stale compiled artifacts — any selectionManifest input change must make
  verify refuse to run, with the mismatch identified
- Disposal ordering — executors disposed in reverse registration order before
  shared session resources close, including on failure paths

---

## MUST: Extend shared doubles — never fork a private stub

The repo owns shared fakes (fake session provider, fake daemon client, fixture
projects). A fault a shared fake cannot represent is a class of bug the suite
cannot see. If the double you need doesn't exist, **extend the shared one** —
do not fork a private copy. That's a shared-fixture contribution.

**Never** assert on JSON payloads via string `includes`/`toContain`. Always
parse into the typed shape with a strict Zod schema (`.strict()`), then assert
on field values. String-matching wire JSON is exactly how shape bugs pass green
for months.

---

## MUST: Anti-theater — every new test must actually be red without the fix

Before trusting a green test:

1. **Mutate the code under test** (or seed the historical bug) and confirm the
   test goes red. A fault-injection test that passes whether or not the fault
   fired is theater.
2. **Name the failure class, not the ticket.** `dispatchUnregisteredExecutorFails`,
   not `testFix1234`. A class-named test generalizes the trigger and survives
   renaming.
3. **Assert observable outcomes**: envelopes, structured diagnostics, exit
   codes, emitted artifacts, report JSON — NOT internal counters or private
   state that can be right while the behavior is broken.
4. **Deterministic time**: inject the clock / use fake timers; never
   `setTimeout`-sleep or wall-clock-dependent assertions. A test that is
   slow-but-correct under load is a fragile test.
5. **Skip honesty**: if a test requires infrastructure that isn't present
   (Shuru, Docker, a browser), use `test.skip`/`describe.skipIf` with a reason.
   Never silent-pass or assert `true` to make it green in CI.

---

## Coverage gaps: land them in a task, not in a chat

Any "audit the tests / find coverage gaps" session MUST land its findings as
issues (with file paths, the failure class, and acceptance criteria). A gap
that lives only in a conversation does not exist — the next session doesn't
know about it. When a gap is real but consciously deferred, say so in the
issue and name the unblocking condition.

---

## PR checklist when adding or changing tests

- [ ] Claim identified; test placed at the lowest layer that can falsify it
- [ ] Failure-half cells enumerated; covered or deferred to an issue
- [ ] Shared fake/fixture used or extended — no bespoke private stub
- [ ] No sleeps, no wall-clock assertions — deterministic time only
- [ ] Skip-honest: infra-gated tests use `test.skip` with a reason
- [ ] Named after the failure class; asserts observable outcomes, not internals
- [ ] JSON payloads parsed strictly (Zod `.strict()`) — no string-match on wire JSON

