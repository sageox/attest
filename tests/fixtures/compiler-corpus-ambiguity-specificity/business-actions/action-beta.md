---
# MORE specific: 3 placeholders, but sorts LAST by filename. Under ambiguity:
# warn it LOSES to action-alpha despite being more specific — warn breaks the
# cross-file tie by corpus-walk order, never by re-ranking specificity.
aliases:
  primary:
    - "{persona} does the ambiguous {thing} for {count} times"
---

# Business Action Beta (more specific)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: action-beta
operations:
  - call:
      surface: web
      module: beta
      verb: run
    body:
      thing: $THING
      count: $COUNT
```
