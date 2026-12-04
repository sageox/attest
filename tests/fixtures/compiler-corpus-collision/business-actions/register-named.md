---
aliases:
  primary:
    - "{persona} registers as {name}"
---

# Business Action: Register As (captures a literal NAME)

```yaml runspec=primary
version: 2
source:
  kind: action
  id: register-named
operations:
  - call:
      surface: web
      module: registration
      verb: submit
    body:
      name: $NAME
```
