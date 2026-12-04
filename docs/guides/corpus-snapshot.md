# The corpus snapshot — `corpus-snapshot.json`

Every `attest exec` run writes two documents into its run directory. `run-report.json`
says what the run **did**: the scenarios it dispatched and how each one ended.
`corpus-snapshot.json` says what the [corpus](glossary.md#corpus) **was** at that moment: every feature
file, every scenario in it, and what the compiler made of each one — including the
ones this run never touched. A publisher joins the two on `scenarioInstanceId` to
render "12 of 40 scenarios ran, 3 are pending, 2 have no matching step" without
re-reading the checkout at some later commit.

## When it is written

- **Before dispatch**, the moment the [runner](glossary.md#runner) mints the run id — before the journal
  opens and before the first session starts. A run that crashes mid-walk still has
  its snapshot, so the crashed run's corpus view is never lost.
- **Never for a refused run.** A stale-artifact refusal (exit 3), a scope or filter
  that names nothing, an empty selection, a blocked warm-up, or a network/browser
  gate all exit before a run id exists: no run directory, no snapshot.
- Its presence is **not** a finality marker. Whether a run finished is still
  answered by `run-report.json` alone.

```bash
npx --no-install attest exec
```

```
run run_mwjrd7nu-daf73789f3dd5ec1: passed
report .attest/runs/run_mwjrd7nu-daf73789f3dd5ec1/run-report.json
```

The snapshot sits beside that report as
`.attest/runs/run_mwjrd7nu-daf73789f3dd5ec1/corpus-snapshot.json`.

## Shape

```jsonc
{
  "version": 1,
  "runId": "run_mwjrd7nu-daf73789f3dd5ec1",   // == run-report.json runId
  "corpusHash": "sha256:…",                    // == run-report.json engine.corpusHash; null when nothing is committed
  "compiler": {
    "compilerVersion": "1",
    "artifactSchemaVersion": 1,
    "excludedTags": ["@pending", "@speculative", "@wip"],  // config.compiler.excludedTags, sorted
    "featuresDir": "features",
    "compiledRoot": "compiled"
  },
  "selection": {                               // what THIS run was asked to dispatch
    "features": [],                            // resolved positional scope, sorted; [] ⇒ whole corpus
    "tags": ["@smoke"],                        // --tag, normalized with the leading @
    "scenarios": []                            // --scenario names, verbatim
  },
  "features": [
    {
      "path": "features/billing/invoices.feature",  // acceptance-relative, POSIX
      "capability": "billing",                 // first directory under featuresDir; "" at the root
      "title": "Invoices",                     // the authored Feature: title
      "titleSource": "authored",               // | "basename" when the title is missing
      "tags": ["@billing"],
      "rules": [{ "index": 0, "name": "Invoice sections are auditable", "tags": ["@audit"] }],
      "plan": { "status": "present", "path": "compiled/billing/invoices.plan.json" },
      //        | "missing" | "unreadable" (+ "detail") — gate-off states
      "scenarios": [
        {
          "index": 3,                          // document order; (index, name) is the key
          "name": "Riley audits the <section> section",
          "kind": "outline",                   // | "scenario"
          "rule": "Invoice sections are auditable",
          "ruleIndex": 0,
          "tags": { "own": [], "merged": ["@billing", "@audit"] },
          "stepCount": 3,                      // Background steps included
          "status": { "kind": "compiled" },
          "scenarioInstanceId": null,          // an outline's ids live on its rows
          "examples": [
            { "index": 0, "name": "Core sections", "tags": [], "header": ["section"], "rowCount": 2 },
            { "index": 1, "name": "Parked", "tags": ["@pending"], "header": ["section"], "rowCount": 1 }
          ],
          "rows": [
            { "rowIndex": 0, "examplesIndex": 0, "scenarioInstanceId": "…-i3-r0-…",
              "name": "Riley audits the overview section", "values": { "section": "overview" } }
          ]
        }
      ]
    }
  ],
  "diagnostics": []                            // attest.corpus-snapshot.* — see below
}
```

`status.kind` is one of:

| kind | meaning | extra field |
|---|---|---|
| `compiled` | the scenario is in the compiled plan | — |
| `excluded-tag` | a configured excluded tag is on it | `excludedTags`: **every** configured tag that hit (recomputed as `tags.merged ∩ compiler.excludedTags`) |
| `unmatched-step` | a step matched no [alias](glossary.md#alias) in any [step definition](glossary.md#step-definition) | `stepText`: the first such step |
| `no-compiled-plan` | there is no artifact to consult | `reason`: `artifact-missing`, `artifact-unreadable`, or `not-in-artifact` (the artifact predates the scenario) |

## Deriving status — the fact-to-status mapping

The snapshot records facts, not verdicts. A consumer joins it to
`run-report.json` on `scenarioInstanceId` (a plain scenario's own id, or each
row's for an outline):

| snapshot `status.kind` | report entry for the id | derived status |
|---|---|---|
| `compiled` | present | `passed` / `failed` — read the report's outcome |
| `compiled` | absent | **not run** — outside the scope, or filtered out by `--tag` / `--scenario` |
| `excluded-tag`, `unmatched-step`, `no-compiled-plan` | (never present) | **pending** |

A pending outline still lists its rows, so "how many parked rows" is countable.

## Cross-checking with the run report

`corpusHash` is the same value as `run-report.json`'s `engine.corpusHash`: the
sha256 of the committed `selection.manifest.json` bytes. Both are stamped from one
read, so a publisher can refuse a report/snapshot pair whose hashes disagree, and
can verify either against the checkout with
`shasum -a 256 <acceptanceRoot>/<compiledRoot>/selection.manifest.json`.

## Guarantees

- **Deterministic.** A pure function of the corpus bytes, the compiler config, the
  selection, and the run id. No timestamp (the report carries `createdAt`); two
  snapshots of one corpus for one run id are byte-identical.
- **No machine-local value.** Every path is acceptance-relative POSIX; the
  hostname, user, and temp root never enter — not even in a diagnostic message.
- **No runtime value.** Every string comes from committed source or an engine id.
  `--var` values, base URLs, and env have no slot: the schema is strict at every
  level, so they cannot be smuggled in either.
- **Never a half-document.** Published through the same crash-atomic writer as the
  run report: the path is only ever absent or complete.

## Diagnostics

All under `attest.corpus-snapshot.*`. `info`: `duplicate-scenario-name` (key on
the id, never the name), `examples-tags-ignored`. `warning`: `feature-title-missing`,
`scenario-not-in-artifact`, `rows-drift`, `orphan-artifact`,
`excluded-tag-not-configured`, `examples-column-unrepresentable`. Of these,
`scenario-not-in-artifact`, `rows-drift`, `orphan-artifact`, and
`excluded-tag-not-configured` are reachable only with the freshness gate off,
because the gate refuses a compiled tree that has drifted from its sources.
`examples-column-unrepresentable` is different: tag exclusion runs before the
compiler validates an outline's Examples header, so a `@pending` Scenario Outline
with an empty or `__proto__` column compiles, passes the gate, and still yields
the diagnostic — it flags a parked outline that will not compile once un-parked,
not a stale tree. `error`: `feature-parse-failed` — the
feature is still a node (empty, named by its file), so one broken file never blanks
the census.

## Known engine gap: Examples-block tags

Gherkin lets you tag an `Examples:` block. Attest's compiler judges a scenario's
**merged** tags only (feature ∪ rule ∪ scenario), so a `@pending` on an Examples
block excludes nothing — every row of that block compiles and runs. The snapshot
records the block's tags as authored facts (`examples[].tags`) and emits
`examples-tags-ignored` so the gap is visible; it does not fold them into any row's
status.
