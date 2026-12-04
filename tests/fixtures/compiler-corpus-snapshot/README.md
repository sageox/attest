# compiler-corpus-snapshot fixture

A sibling of `compiler-corpus` (whose emit/expand snapshots and artifact counts
are pinned) built for the corpus snapshot (`corpus-snapshot.json`,
`src/compiler/corpus-snapshot.ts`). Same L2 docs and personas; the features
cover every fact the snapshot records: a root-level feature (capability `""`),
own tags on the feature / Rule / scenario / Examples block, a scenario excluded
by two configured tags at once, an unmatched step, a Rule-scoped Scenario
Outline with two Examples blocks (the second tagged `@pending`, which the
compiler ignores), two scenarios sharing a name, and a feature with no
scenarios. Invented personas only.
