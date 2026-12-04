---
aliases:
  primary:
    - "{persona} does the ambiguous thing"
---

# Business Action Two (also claims the ambiguous phrasing)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: action-two
operations:
  - call:
      surface: web
      module: two
      verb: run
```
