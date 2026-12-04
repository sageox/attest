# Reading results

Every `attest exec` run writes a `run-report.json` — the structured evidence
document to read instead of scrollback. This file covers its shape and how to
triage a failure without re-running anything.

## `attest report` — the headline, and the page

```bash
npx --no-install attest report            # the newest run
npx --no-install attest report <runId>    # …or a specific one, by id or directory
```

A bare run id, or no operand, loads `attest.server.ts` from the current
directory to find the runs root, and loading it runs that code. Use those forms
only inside a project you trust. For a run someone sent you, pass the path of
the existing run directory (or `--runs-root <dir>`): then no project code runs.
A mistyped path is read as a run id and loads the app, unless `--runs-root` is
given.

Prints the run's headline without rerunning scenarios — the report path,
`run <runId>: <finalizeStatus>`, and a `scenarios <passed>/<total> passed`
count — and **builds a static HTML report** for that run, printing the run page
as `html <path>` and the per-scenario pages' directory as `pages <dir>` (the
`pages` line is absent for a run with no scenarios). With no operand it reads
whatever run is newest under `evidence.runsRoot` (or `--runs-root`), preferring
one that finished.

The report is written *inside* the run directory, deliberately:

```text
<runsRoot>/<runId>/report/index.html                            the run page
<runsRoot>/<runId>/report/scenarios/<scenarioInstanceId>.html   one per scenario instance
```

**The run page is an index**: per feature and rule, one row per scenario —
its badge, its name linked to its scenario page, duration, cost, its
diagnostics count when it has any, and the first line of its failure (capped at 240
characters). It embeds no steps and no evidence, so it stays small at any run
size; open a scenario's page for the detail.

Screenshots on a scenario page are always linked by a **relative** path into
the run's own evidence tree, computed from where that page sits; log tails are
embedded, at most 32 MB per page, past which further captures are linked with
a note saying so. Copying, zipping, or uploading the whole run directory
therefore carries a working report with it, and `report/` on its own shows no
screenshots: review the run, then share the run directory as a whole. There is no
script in either page. Screenshots load from the run directory, so the report
also works offline.

**The scenario page.** Each row on the run page links (by its scenario name) to
`report/scenarios/<scenarioInstanceId>.html` — the id is the one
`run-report.json` and `corpus-snapshot.json` spell, so a publisher can compute
the URL from the record alone (the one exception: an id past 250 bytes, too
long for `<id>.html` to be a file name, lands as its head plus
`~<12-hex fingerprint>.html` — the row's link is the reliable address).
The page headlines the scenario name with the
same badge its row carries, then states: the feature (the authored `Feature:`
title from `corpus-snapshot.json` when the run has one, and the acceptance
path either way), the Gherkin rule when there is one, **Outcome** and
**Session** as two rows — the caller-asserted outcome (ADR-003) and the
session's terminal status (`completed` / `failed` / `timeout`, or "no terminal
event in the journal" on a crashed run) — and the run's Browser / Network /
Engine posture in the run page's exact words. Below that is the scenario's
body: its diagnostics strip, steps, sub-actions, checks, and evidence panels,
addressed from the page's own directory. A
journal-only (crashed) run gets scenario pages too, each led by the same
partial banner; a `run page` link goes back up.

**What a verb call's row shows.** The row headlines the driver's
`verbsMeta[verb].title` when one is declared (else the `module/verb` path),
and expands into a **Sub-actions timeline** — one row per dispatched action,
with its authored label, status, duration, and (for LLM-driven acts/extracts)
a "Stagehand LLM" badge, the prompt sent, the resolved concrete operation
(`fill("%email%")` → which element, with its selector), the plan-cache
HIT/MISS, and that action's screenshot, loaded from its on-disk file and linked
beneath. Browser-driving operations also get a **Network** section — the
session's capture sliced to that operation's time window (the complete log
stays in the "session capture" bundle at the bottom of the scenario). The
scenario header prices LLM spend from a built-in rate table; **"unpriced"
means the configured model is not in the table** (`src/events/pricing.ts` in
the package — extend it), never "free", and token counts are always the
recorded fact either way.

In a terminal `attest report` also opens the page in your browser. With stdout
piped — CI, a script, an agent — it prints the path and opens nothing; pass
`--open` to force it. `attest exec --report` does the same build the moment a
run ends, so you never have to type a second command.

**The headline never depends on the page.** `--no-html` prints the summary and
writes nothing into the run directory, for a run you unpacked read-only or a
script that only wants the three lines. And if the page renders but cannot be
written — a `:ro` mount, a full disk — the summary is printed anyway and the
write failure goes to stderr; you lose the HTML and nothing else.

**A run that crashed still renders.** If `run-report.json` was never written,
the page is folded from the run's event journal instead and says so at the top:
which step the run stopped after, and that everything below is a prefix of a run
that never finished. That is the run most worth looking at, so it gets a page
rather than a refusal.

For anything past the page, open the JSON directly — `exec`'s own stdout
already gave you the exact path (`report <path>`).

## `run-report.json` shape

```jsonc
{
  "version": 4,
  "runId": "…",
  "engine": {
    "name": "@sageox/attest",     // which engine package produced this record
    "version": "0.1.0",           // the package version that ran
    "corpusHash": "sha256:…",     // sha256 of the committed selection.manifest.json bytes; null when none was committed
    "corpusRoot": "acceptance"    // acceptance root relative to the dir holding attest.server.ts; null for a run with no project
  },
  "createdAt": "2026-…T…Z",
  "durationMs": 1234,
  "finalizeStatus": "passed", // | "failed" | "mixed" | "aborted"
  "scenarios": [
    {
      "scenarioInstanceId": "…",     // unique across the whole run
      "feature": "features/checkout.feature", // acceptance-relative
      "report": { /* ScenarioReport — see below */ }
    }
  ],
  "network": { "allowHosts": [], "enforced": false, "unrestricted": false },
  "browser": { "mode": "real" },  // | "simulated"; absent when no web steps ran
  "diagnostics": [],              // run-machinery faults that charge no scenario
  "llmTotals": { /* token sums + costUsd; zeros when nothing was spent */ }
}
```

`finalizeStatus` is the run's **caller-asserted** headline — read it first.
`engine` says what produced the record: the package and version, plus the
identity of the compiled corpus it ran (`corpusHash` is verifiable with
`shasum -a 256 <corpusRoot>/<compiledRoot>/selection.manifest.json`, where
`compiledRoot` is whatever `attest.server.ts` configures — `compiled` in the
scaffold — and `corpusRoot` is `.` when the app directory is itself the
root). A null
`corpusHash` is a stated fact — no manifest was committed (gate off, never
compiled) or the run named no project — never a field a reader should infer.
`network` records what restriction the run *actually had*: `enforced: true`
only when the backend that ran the suite declared it enforces
`allowHosts` on the sessions it provides. A declared allowlist with `enforced:
false` means nothing was actually restricted — don't read the declaration
alone as a guarantee.

## `corpus-snapshot.json` — the corpus the run was about to execute

Beside every `run-report.json` sits `corpus-snapshot.json` (written BEFORE
dispatch, so a crashed run has it; a refused run never does — no run id, no
run directory). It lists **every** feature and scenario in the corpus — not
just the ones this run dispatched — with what the compiler made of each:

```jsonc
{
  "version": 1,
  "runId": "…",                 // == the report's runId
  "corpusHash": "sha256:…",     // == the report's engine.corpusHash
  "selection": { "features": [], "tags": ["@smoke"], "scenarios": [] },
  "features": [{
    "path": "features/checkout.feature", "capability": "", "title": "Checkout",
    "scenarios": [{
      "index": 0, "name": "…", "kind": "scenario",
      "status": { "kind": "compiled" },   // | excluded-tag | unmatched-step | no-compiled-plan
      "scenarioInstanceId": "…",          // the join key to report.scenarios[].scenarioInstanceId
      "rows": []                          // one per Examples row for an outline
    }]
  }],
  "diagnostics": []
}
```

Read it to answer "what did NOT run and why": `compiled` + absent from the
report ⇒ not selected (scope / `--tag` / `--scenario`); the other three kinds
⇒ pending, before any selector. Its presence is not a finality marker — keep
reading the report for that. Full shape and the status derivation:
`docs/guides/corpus-snapshot.md`.

## `ScenarioReport` — one scenario's result

```jsonc
{
  "version": 2,
  "scenario": "Morgan places an order",
  "outcome": "passed",        // | "failed" | "skipped" | "unknown"
  "sessionStatus": "completed", // | "failed" | "timeout" — infrastructure lifecycle, see below
  "steps": [                  // GHERKIN steps, each grouping its operations
    {
      "stepText": "Morgan places an order",
      "phase": "when",        // | "given" | "then"
      "persona": "morgan",
      "source": { "l2File": "business-actions/place-order.md", "kind": "action" }, // l2File: the step definition that matched
      "status": "passed",     // | "failed" | "skipped"
      "operations": [         // the RunSpec calls this step executed, in order
        {
          "call": { "surface": "orders", "module": "checkout", "verb": "placeOrder" },
          "status": "passed",
          "durationMs": 42,
          "diagnostics": [ /* Diagnostic[] */ ],
          "evidence": [ /* EvidenceRef[] */ ],
          "checks": [ /* per-assertion verdicts; `actual` recorded on failure only */ ],
          "envelope": { /* the invocation's transport envelope; its `subActions[]`
                           is the per-dispatch timeline the HTML page draws, and
                           `verbTitle` the human headline */ }
        }
      ]
    }
  ],
  "pulledEvidence": [ /* which recorded refs' bytes actually landed on disk */ ],
  "diagnostics": [ /* scenario-level Diagnostic[] */ ],
  "llm": { /* this scenario's token/cost rollup */ }
}
```

**`outcome` vs `sessionStatus` — read these as two separate questions.**
`outcome` is the caller-asserted *business* verdict (did the assertions
pass); `sessionStatus` is *infrastructure* lifecycle (`completed`, `failed`,
or `timeout` — how the session that ran this scenario ended). They're kept
apart on purpose: a session can end `sessionStatus: "completed"` — a clean
teardown, no infrastructure complaint — while `outcome` is `"failed"` because
a step's own assertion didn't hold. Read `outcome` for "was the system under
test right"; read `sessionStatus` for "did the harness run cleanly." A green
`sessionStatus` next to a red `outcome` is normal and expected on a failing
test, not a contradiction to chase down.

## Diagnostics and evidence

```jsonc
// Diagnostic
{ "severity": "error", "code": "attest.dispatch.unknown-executor", "message": "…", "detail": { /* optional */ } }

// EvidenceRef
{ "kind": "screenshot", "path": "relative/to/the/run's/evidence/root", "label": "optional" }
```

`code` is a dotted/kebab machine identifier (`attest.<area>.<problem>`) —
grep-able, and stable enough to branch on in a wrapper. `kind` on an evidence
ref is an open vocabulary (executors can declare their own capture kinds:
`screenshot`, `terminal-screen`, a custom one), and `path` is always relative
to the run's evidence root — never an absolute host path, and never able to
escape it.

**Known secrets are masked before you get here, but not everywhere.** A value
bound through `session.secretNames` is masked in text evidence as the session
captures it, before the envelope or any evidence leaves the session. Masking
is a safety net, not a guarantee: web page screenshots are never masked, some
spellings of a secret are not, and a credential Attest was never told about is
masked only when it has a recognised shape. Treat a run as sensitive until you
have checked it. [What Attest masks in
evidence](https://github.com/sageox/attest/blob/main/docs/guides/redaction.md)
lists what is and is not masked.

## Triage: assertion vs infrastructure vs staleness

Three different kinds of "not passed," and the fix differs completely between
them:

1. **A genuine scenario/assertion failure** — a step's `assert` expression
   evaluated false against the operation's result, or a business action's own
   result signaled failure. `exec` exits 4 (RUN_FAILED). Look at that step's
   `diagnostics` (the failing `check` text tells you what was expected) and
   `evidence` (screenshots/logs/transcripts around the failure). This means
   the system under test is wrong — or the assertion is — and re-running
   without a change won't help.

2. **An infrastructure fault** — `exec` exits 2. This covers several distinct
   situations that all mean "the harness couldn't do its job," not "the
   system under test is broken": no session backend configured, a session
   failed to boot/provision, a teardown fault on an otherwise-all-passing run,
   or an allowlist declared against a backend that can't enforce one. None of
   these tell you anything about correctness — fix the harness/config issue
   named in stderr and re-run.

3. **A staleness refusal** — `exec` exits 3 *before running anything*: the
   compiled artifacts don't match the current corpus. The remedy is always
   `attest compile`, then re-run; there is nothing to triage in the report
   because no scenario executed.

The fastest way to tell which one happened: check the exit code (or
`finalizeStatus` plus whether `scenarios` is even populated) before reading
into any individual step — it tells you which of the three investigations to
run.
