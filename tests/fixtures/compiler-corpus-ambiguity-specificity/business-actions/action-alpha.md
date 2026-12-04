---
# LESS specific: 2 placeholders. Sorts FIRST by filename, so under ambiguity:
# warn the corpus-walk-order pick correctly selects THIS file — warn does not
# re-rank across files by specificity (the matcher refuses that), so the
# more-specific action-beta does NOT win.
aliases:
  primary:
    - "{persona} does {what}"
---

# Business Action Alpha (less specific)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: action-alpha
operations:
  - call:
      surface: web
      module: alpha
      verb: run
```
