---
paths:
  - "docs/adr/**"
---

# Decision records: every change updates the index, in the same change

**Scope:** loaded when touching anything under `docs/adr/`. The index is
[`docs/adr/README.md`](../../../docs/adr/README.md) — the discovery surface
humans and agents trust. An index that lags the directory is how ADRs go
unindexed and numbers get duplicated; this repo keeps them in step from day one.

## The rule

**Any ADR mutation lands with its index update in the same commit.** No
"index later" — later never comes.

| You did | Index update required |
|---|---|
| Add an ADR | New row in "All Decisions" (number, filename link, title, status, date) |
| Rename / renumber a file | Fix the row's link + every cross-reference (`grep -r "NNN-old-slug\|ADR-NNN"`) |
| Change Status (Proposed → Accepted, etc.) | Update the row's Status cell |
| Supersede | Strike the old row's status (`~~Proposed~~ Superseded by [ADR-NNN](…)`) AND note it in the row |
| Add a companion doc (`NNN-*.html`) | Link it from the owning ADR's row |

## Minting a number

**Take the next free number from the index — never "highest file + 1" on your
branch.** Parallel branches minting from their local file listing is exactly
how duplicate numbers happen. If your branch is long-lived,
re-check the index against `origin/main` before merging — someone may have
taken your number.

## Verify before commit

```bash
python3 scripts/check-decision-records.py --dir docs/adr --prefix ADR \
    --rule-file .claude/rules/adr/decision-records.md
```

Sub-second, stdlib-only. Fails on duplicate numbers, missing index rows,
broken index links, and H1↔filename number mismatches.

## Cross-repo citations

Bare "ADR-NNN" is only unique within one repo. When citing a decision from
another repo, qualify it in prose with that repo's name. Never duplicate an ADR
per repo; cite the home repo's record instead.

## See also

- `docs/adr/README.md` § "ADR Template" — required header shape
  (`# ADR-NNN:`, Status, Date).
- `scripts/check-decision-records.py` — the gate.
