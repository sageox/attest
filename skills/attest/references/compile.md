# Compiling the acceptance corpus

`attest compile` turns the acceptance corpus into two kinds of artifact: one
versioned RunSpec-bearing plan per feature, and a selection manifest that
records exactly which corpus files produced them. Nothing about this step
touches a system under test — it is pure text-to-structure translation, and it
is where authoring mistakes (a typo'd verb, an ambiguous phrase, malformed
front-matter) get caught before anything runs.

```bash
npx --no-install attest compile
```

Exit 0 on success (prints `compiled <path>` per artifact, then
`manifest <path>`); exit 2 (INFRA) on any corpus defect, with the message
naming the file and the problem.

## Layout

Every path below is declared in `attest.server.ts` (`project.acceptanceRoot`
plus the `features` / `businessActions` / `verifications` globs) — confirm the
actual directory names there rather than assuming this exact tree, though this
is the conventional shape:

```text
acceptance/
├── personas.md
├── features/
│   └── *.feature
├── business-actions/
│   └── *.md
├── verifications/
│   └── *.md
├── drivers/
│   └── <surface>/*.ts
└── compiled/            # generated — do not hand-edit
```

`features`, `businessActions`, and `verifications` must each be a glob of the
literal shape `<dir>/**/*.<ext>` (or the non-recursive `<dir>/*.<ext>`, which
the walk treats the same since it always recurses) with `.feature`/`.md`/`.md`
respectively — any other shape (a brace list, a partial pattern, a mismatched
extension) is rejected at load time rather than silently compiling nothing. A
missing scenario directory is tolerated (an empty corpus for that class is a
legitimate state for a new project); anything else unreadable is a hard
failure, not a soft empty result.

## `personas.md` — the actor table

Mandatory, and enforced, not conventional. It must open with a `---`
front-matter fence, close on the *first* subsequent `---` (the prose body
below is free to use `---` as a horizontal rule), and the frontmatter must
parse as YAML with a `personas` list:

```markdown
---
personas:
  - key: morgan
    name: morgan
    defaults:
      NAME: Morgan Placeholder
      EMAIL: morgan@example.com
---

# Personas
```

Each entry's `key` is what a business-action/verification alias's `{persona}`
capture binds to, lowercased. Use only synthetic personas — invented names,
`@example.com` addresses — never real people or real customer data.

## Feature files — plain Gherkin

No custom syntax: `Feature:` / `Scenario:` / `Given`/`When`/`Then` steps, tags
allowed (a project typically excludes at least `@wip` via
`compiler.excludedTags`). A step's *phase* (Given/When/Then) determines which
alias bucket it can match against (see below) — `compiler.phaseBuckets` in
`attest.server.ts` names that mapping (commonly Given→fast, When→primary,
Then→verification).

```gherkin
Feature: Checkout

  Scenario: Morgan places an order
    When Morgan places an order
    Then Morgan should see an order confirmation
```

## Step definitions (business actions & verifications) — Markdown → RunSpec

A **step definition** is a `.md` file under `business-actions/` or
`verifications/`. (Source identifiers and report fields call it "L2", as in
`l2File`; it is the same thing.) Each one declares one or
more **aliases** (step phrasings it answers to) and exactly one fenced
`runspec` block that says what actually happens when that phrasing matches.

````markdown
---
aliases:
  primary:
    - "{persona} places an order"
---

# Business Action: Place Order

```yaml runspec=primary
version: 2
source:
  kind: action
  id: place-order
operations:
  - call:
      surface: orders
      module: checkout
      verb: placeOrder
    body:
      item: widget
    assert:
      - expr: ".data.placed == true"
        check: order was placed
```
````

A verification file is the same shape with `aliases.verification` and
`source.kind: verification`.

**The alias.** An alias is a template: literal text plus any number of
`{name}` **capture placeholders**. Text a step supplies in a placeholder slot
is bound at compile time and reaches the `runspec` fence as `$NAME`
(UPPERCASED), so one step definition serves every value of that slot — you do NOT need
a separate file per literal phrasing, and you do not need an `export` to carry
a value the feature file already states.

```yaml
aliases:
  primary:
    - "{persona} adds the task \"{task_text}\""
```

```yaml
    body:
      text: $TASK_TEXT      # "Buy oat milk" from: When Robin adds the task "Buy oat milk"
```

Two placeholder kinds:

- **`{persona}`** — the actor slot. Matches exactly one word token (a name or a
  pronoun) and binds to whichever persona the matching Gherkin step names (or,
  in a multi-persona scenario, the last-named actor per the standard
  last-named-actor rule). It is the actor, not a data value: it becomes the
  step's persona (matched against `personas.md` case-insensitively), never a
  compile-time substitution param. `PERSONA` is reserved and bound by the
  runner at dispatch.
- **Every other `{name}`** — a data capture. Matches a lazy run of any
  non-quote text, with optional surrounding double quotes. Literal text in the
  alias — including quotes — must still be present in the step, so an alias
  written `adds the task "{task_text}"` requires the step to quote the value,
  while `adds the task {task_text}` accepts it either way. Each capture becomes
  a scenario input with `source: "capture"`, and the compiler rejects a capture
  whose name collides with a Scenario-Outline Examples column (the
  capture-vs-row winner would be ambiguous).

A literal alias with no placeholders matches verbatim.

**When several aliases match one step,** the matcher first keeps the candidates
in the step's own phase bucket (falling back to the corpus directory for the
phase), then applies one rule per scope:

- **Different files still claiming the step → `ambiguous`**, never a ranking
  contest. Under `compiler.ambiguity: "fail"` that stops the compile with an
  error listing every claimant; under `"warn"` it takes the first claimant in
  corpus-walk order and emits a diagnostic. Neither mode re-ranks across files
  — see [Ambiguity](#ambiguity) — so a human disambiguates the aliases.
- **Within one file → ranked by MOST placeholders first,** then longest
  template. That order stops a shorter alias from absorbing a longer step
  (`"{persona} reports {state}"` losing to `"{persona} reports {state} with
  {count} chunks"`), but note the consequence: a greedier alias can beat a more
  literal one. If a file declares both `"{persona} opens the app"` and
  `"{persona} opens the {thing}"`, the step `Morgan opens the app` selects the
  two-placeholder alias and captures `thing: "app"`. Don't put a general
  catch-all phrasing and the specific phrasing it subsumes in the same file.

`exports` is for values the **driver** produces (a generated slug, an id) —
values only the run knows. A value the feature file states is a capture.

**The `runspec` fence.** RunSpec v2, and the `version: 2` field is checked
literally — a project's compiler config pins the one RunSpec version it
compiles to, so a mismatched version is rejected rather than silently
reinterpreted.

- `source.kind` is `action` or `verification`; `source.id` is the file's own
  kebab-case slug.
- Each `operations[]` entry has a `call` address (`surface`, `module`, `verb`
  — all **literal identifiers**, never a placeholder: `$VAR`/`{{var}}`/`${...}`
  syntax is structurally rejected in a call address, because which code runs
  must never depend on runtime substitution). `surface`/`module` are
  kebab-case, `verb` is camelCase, matching the exported driver function name.
- `body` is an optional JSON object; string leaves may be literal or a whole
  `$UPPER_NAME` placeholder — never partial-string interpolation. Values bind by
  precedence, low to high: alias captures < Scenario-Outline Examples column <
  caller/runtime `vars` (`--var`). Persona defaults and scenario `exports` bind
  later still, at dispatch.
- `assert` is a list of `{expr, check}`. `expr` is a bounded grammar over the
  normalized result — `<.selector> (==|!=) <literal>`, e.g.
  `.data.items[0].id == "widget"` — deliberately not a general expression
  language. `check` is the human-readable description of what a failure means,
  and it's required: every assertion failure names what it was checking.
- `exports` (optional) binds an `UPPER_SNAKE` name to a selector over the
  result, for a later operation or step to read back. `RUN_ID`, `SCENARIO_ID`,
  `SESSION_ID`, and `PERSONA` are reserved and cannot be overwritten.

**The `call` address must resolve.** `surface`/`module`/`verb` are checked at
compile time against the driver registry — an address with no matching driver
verb is a compile error naming the step definition and the unresolved address, not a
runtime surprise. A driver's `moduleId` comes from its file path relative to
the `root` passed to `registerDrivers` (extension stripped, `/`-joined for a
nested path), and its verbs come from that file's exported `verbs` object
(function signature `(ctx, body?) => result`). Writing the driver itself —
the verb contract, `ctx.dispatch`, the cli/web/rest-api executors' actions
and when to use each, report labels/titles — is
[references/drivers.md](drivers.md)'s subject; compile only needs the address
to resolve.

**Keep the layers honest.** A business action is a task at the level the USER
thinks about; each `call` it makes should be one *system interaction* (a
UX-level task like "fill in the sign-up form"), not a UI micro-step. A step definition
whose operations read like click-by-click choreography is describing UI the
driver layer owns — move those steps into one verb, or a UI redesign will fan
out across every step definition that repeated them (drivers.md explains the split).

The same rule for **deployment facts**: a step definition's `body` (or a persona default)
must never carry the app's URL or other environment configuration. That lives
in `session` config and reaches drivers as `ctx.session.baseUrl` — one choke
point, so pointing the suite at a different deployment changes zero corpus
files (drivers.md, "Environment configuration").

## Ambiguity

If a step phrase matches aliases declared in *more than one* business-action
or verification file, that's ambiguous — one phrasing, two claimed behaviors —
and `compiler.ambiguity` decides what happens:

- `"fail"` (recommended — required, there is no schema default): compile stops
  with an error naming the step, the scenario, and every claimant file. Fix it
  by narrowing or renaming one of the conflicting aliases.
- `"warn"`: compile picks the *first* claimant in corpus-walk order and
  continues, emitting a diagnostic that names the same detail. Useful as a
  temporary unblock, not a steady state — the pick never re-ranks across files,
  so it's a coin flip you don't control, not real disambiguation.

An unmatched step (no alias claims it at all) is a *soft* exclusion: that one
scenario is dropped from the compiled output with a reason, but the rest of
the feature still compiles.

**`attest compile` prints nothing about this.** Exit 0 and the same two lines —
`compiled …` and `manifest …` — are what a corpus with every scenario dropped
prints too. The exclusions live in the ARTIFACT, so read it when a scenario you
expected to run didn't:

```bash
cat <compiledRoot>/<feature>.plan.json | jq '.excluded'
```

Each entry names the scenario (`name`, `index`, `tags`) and a `reason` from a
closed vocabulary — `"tag"` (an `excludedTags` tag matched) or
`"unmatched-step"`, which also carries the offending `stepText`. An empty
`scenarios` array beside a populated `excluded` array is the shape of a corpus
that compiled cleanly and will run nothing.

## Compile artifacts & the freshness contract

Compiling writes one plan artifact per feature under `<compiledRoot>/`, plus a
selection manifest listing every input file (every discovered feature and step
definition — not just the ones that matched something, since one that matches
nothing today can start matching, or start ambiguating, tomorrow) with its
content fingerprint. `attest verify` (and `exec`'s own freshness gate) recompute
those same fingerprints and refuse to proceed on any mismatch — a changed
feature, a changed step definition, a changed persona table, a changed driver registry,
or a changed compiler/config setting all count. Never hand-edit anything under
`<compiledRoot>/`: it's a build output, and a hand edit will simply be
detected as tampering by the next freshness check.
