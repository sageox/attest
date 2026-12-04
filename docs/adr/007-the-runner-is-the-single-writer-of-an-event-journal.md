# ADR-007: The runner is the single writer of an event journal; every view is a fold

**Status:** Accepted
**Date:** 2026-08-24
**Decision Makers:** Attest maintainers
**Related:** [ADR-003](003-runner-semantics-are-contract-not-configuration.md) (caller-asserted verdicts the events carry), [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (D9: the daemon connection is the only evidence transport), [ADR-005](005-real-browser-sessions-widen-the-network-only-by-.md) (the network/browser stamps the terminal events materialize)

## Context

The run dashboard needs a live data plane: a view of the run that updates while
scenarios execute, and a post-mortem view after the process is gone. The
original harness's dashboard grew two truths for this — the runner accumulated a report
while the dashboard server separately rebuilt scenario state from cursor and
timestamp-window attribution over `/_events` + `/_history`, with a
server-rendered `_scenario-body` refetch to paper over drift between them. The
two builders disagreed in exactly the ways attribution heuristics always do,
and every renderer feature paid the dual-truth tax twice.

Attest has none of that plumbing yet: the runner (`src/runtime/runner/runner.ts`)
is the sole first-hand witness of a run and, before this decision, assembled
`run-report.json` imperatively as it walked. Whatever the live plane becomes,
it must not mint a second witness. This is a recorded, deliberate deviation
from porting the original harness unchanged, confined to data plumbing that
does not exist in Attest anyway — the renderer itself stays a faithful port of
the original dashboard.

## Decision

The runner's only output is `emit(event)`. Everything else — the live view,
the journal on disk, and `run-report.json` itself — is a fold over that one
event stream.

1. **Typed event kinds** (`src/contracts/events.ts`), each stamped with a
   monotonic `seq` (1, 2, 3, … per run) and an ISO `ts` from the runner's
   injectable clock:
   `run-started{runId, features, network}`,
   `scenario-started{scenarioInstanceId, feature, scenario, rule, personas}`,
   `session-ready{scenarioInstanceId, persona, sessionId, baseRelease}`,
   `step-started{scenarioInstanceId, stepText, phase, persona, source}`,
   `operation-finished{scenarioInstanceId, operation}`,
   `step-finished{scenarioInstanceId, status, durationMs}`,
   `evidence-pulled{scenarioInstanceId, refs}`,
   `scenario-finished{scenarioInstanceId, outcome, sessionStatus, diagnostics}`,
   `run-finished{finalizeStatus, durationMs, browser?, diagnostics?}`.
   `operation-finished` carries the FULL transport envelope inline: the
   daemon already caps and redacts envelope content at its producer boundary
   (secrets included), so the journal inherits the same evidence posture as the report.
   `run-finished` carries the terminal run annotations — the caller-asserted
   finalize verdict, the run duration, the browser-mode stamp when the run
   had web steps, and any RUN-level diagnostics (faults of the run's own
   recording machinery, such as a mid-run journal death) — because they are
   facts the runner derives only at run end.
2. **Crash-safe journal:** `<runsRoot>/<runId>/events.jsonl`, append-only, one
   event per line, written with plain appends and NO per-event fsync. A
   process crash loses nothing (the bytes are in the kernel at write return);
   only a machine crash can lose the tail — and the durable record of a
   completed run is the report, not the journal.
   A journal WRITE failure mid-run (ENOSPC, a yanked volume) degrades, never
   kills: because the durable record is the report, losing the live stream
   must not cost an otherwise-healthy run its evidence. On the first failed
   append the runner disables further journaling for the run (an identical
   retry hits the same full disk), keeps folding the in-memory event stream,
   surfaces the fault as a named run-level diagnostic
   (`attest.runner.journal-write-failed`) on the report, and still
   materializes `run-report.json` at run end. The on-disk journal is then an
   honest PREFIX of the run — readable by any fold, its missing tail recorded
   by the diagnostic on the report beside it.
   **The prefix invariant:** the journal is always a strict prefix of the
   folded stream. Any amendment born of a failed append — in particular the
   `journal-write-failed` diagnostic when the TERMINAL append itself dies —
   is stitched onto the event BEFORE it reaches the in-memory stream and any
   non-journal consumer: the runner's sink attempts the journal append first
   and, on failure, returns the diagnostic-bearing event as the event of
   record. The report therefore stays `fold(emitted stream)` with no
   post-fold patch, every live consumer folds the same stream the report
   folded, and replaying the journal plus its documented tail semantics (a
   journal shorter than its sibling report is the recorded trace of the
   degradation) can never contradict `run-report.json`.
3. **One pure reducer** (`src/events/reducer.ts`), isomorphic TypeScript — no
   `node:*` imports, so the SAME module is bundled into the SPA later and folds
   events client-side. Live view = fold(events so far); report =
   fold(all events). Time rides ON events: the fold derives `createdAt`,
   `startedAt`, and scenario durations from event `ts`/payload fields and never
   consults a clock, so the same journal always folds to the same view.
4. **Single write path:** `run-report.json` (RunReport v3 wrapping
   ScenarioReport v2) is the terminal fold MATERIALIZED at run end —
   the runner keeps no independent report accumulator. The report stays a
   write-once single JSON document (never jsonl): the contract must be
   consumable without implementing the fold, and the document's presence is the
   run's finality marker — so it is PUBLISHED ATOMICALLY (sibling temp file,
   `fsync`, `rename(2)` over the target, then `fsync` of the directory): a
   truncated report would still read as "this run finished" to every reader,
   which is precisely the distinction the marker exists to make. A parity test
   asserts the terminal fold equals the written report; it is a regression
   guard, not the defense — the defense is that no second write path exists.
5. **Serving (hosted by the dashboard server):** a single SSE endpoint
   `GET /v1/events?since=<seq>` — journal replay from `<seq>` then live;
   `since=0` replays full history. This supersedes the earlier
   `/_events` + `/_history` two-endpoint sketch. Terminal semantics: a connect
   after `run-finished` replays the journal and closes cleanly — no separate
   410 route, because the server dies with `attest exec` shortly after.

## Consequences

### Positive

- The original harness's dual-truth split is structurally impossible: cursor and
  timestamp-window attribution have no code to live in, because the only
  scenario/step identity a view can render is the one the events carry.
- A killed run leaves a journal whose fold IS the partial view — post-mortem
  debugging of a crash needs no server and no heuristics.
- The reducer is the one place view semantics live; runner, live server, SPA,
  and `attest report` cannot drift from each other.
- Deterministic tests: with an injected clock the whole event stream — and
  therefore the report — is byte-stable.

### Negative

- Every report field must be expressible as an event fold; adding a report
  field means threading it onto an event first. That friction is accepted — it
  is what keeps the single-writer property true.
- The journal double-stores what the report also carries (envelopes inline,
  see Decision §1). Accepted: runs are short-lived directories, and inline envelopes are
  what make `since=0` replay self-contained.

### Constraints

- The runner MUST NOT accumulate report state outside the event stream;
  `run-report.json` MUST be produced by the shared reducer's terminal fold.
- The journal MUST be append-only with monotonic `seq` and ISO `ts`, and MUST
  NOT fsync per event.
- A journal append failure MUST NOT abort the run: the runner degrades to
  in-memory folding, records `attest.runner.journal-write-failed` as a
  run-level diagnostic on the report, and still publishes `run-report.json` —
  the journal is the live stream; the report is the durable record.
- The journal MUST remain a strict prefix of the folded stream (the prefix
  invariant, Decision §2): an amendment required by a failed append is made
  to the event of record BEFORE any non-journal consumer sees it — never as
  a post-fold patch on the report — so `run-report.json` is always
  `fold(emitted stream)` and no live consumer can terminally disagree with
  it.
- A run journal MUST be created EXCLUSIVELY — a run writes a fresh
  `<runsRoot>/<runId>/`, and a directory that already holds an `events.jsonl`
  is refused, not appended to. A second stream spliced onto an existing
  journal restarts `seq` at 1 mid-file, which no fold can read, while the
  `run-report.json` published at the end describes only the new stream: the
  journal and its finality marker would stop being about the same run. Run ids
  carry entropy, but `Orchestrator.createRun` is an overridable embedder seam,
  so freshness is enforced by the open, never assumed from the id.
- The reducer module MUST stay isomorphic (no `node:*` in its transitive
  import graph) and MUST NOT read a clock — time rides on events.
- The report MUST remain a write-once single JSON document; its presence is
  the finality marker, so the write MUST be crash-atomic (temp + fsync +
  rename + directory fsync) — the path is only ever absent or a complete
  document. Readers MUST NOT need the fold to consume it.
- This ADR's deviation is confined upstream of the renderer (the data plane).
  *Amended 2026-11-16: the renderer began as a marked port of the original
  dashboard and has since diverged through many reviewed changes; the original
  is no longer kept in this repository and the port-fidelity check is retired.
  The renderer is now ordinary Attest code.*

## Alternatives Considered

- **Port the original data plane as-is** (`/_events` + `/_history`, dual
  view-model builders, `_scenario-body` refetch): rejected — it ports the
  bug-shaped part (attribution heuristics, two truths) of a subsystem that
  does not exist in Attest yet, violating the extraction's "evidence is
  report-native" posture for no port-fidelity gain the renderer needs.
- **Report as accumulated object + events as a side channel:** rejected — two
  writers is the original harness's failure mode again; the parity test would become
  load-bearing instead of a regression guard.
- **Per-event fsync for a durable journal:** rejected — the durability
  the run needs lives in the materialized report; fsync per event buys machine
  crash tail-safety nobody asked for at a per-operation latency cost every run
  pays.
- **A separate 410 route for terminated runs:** rejected — the exec-hosted
  server dies with the run; replay-then-close gives a late client the whole
  story with no extra endpoint.
