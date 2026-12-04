---
aliases:
  primary:
    - "{persona} greets the crowd"
---

# Greet action (relocated dir + nested subdirectory)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: greet
operations:
  - call:
      surface: web
      module: greet
      verb: run
```
