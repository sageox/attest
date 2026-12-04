---
aliases:
  primary:
    - "{persona} registers for an account"
---

# Business Action: Register Account

```yaml runspec=primary
version: 2
source:
  kind: action
  id: register-account
operations:
  - call:
      surface: web
      module: registration
      verb: submit
    body:
      name: $NAME
```
