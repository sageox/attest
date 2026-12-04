---
aliases:
  primary:
    - "{persona} does the ambiguous thing"
---

# Business Action One (claims the ambiguous phrasing)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: action-one
operations:
  - call:
      surface: web
      module: one
      verb: run
```
