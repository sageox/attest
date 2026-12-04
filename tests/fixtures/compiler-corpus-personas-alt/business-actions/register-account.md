---
aliases:
  primary:
    - "{persona} registers for an account"
---

# Business Action: Register For An Account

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
```
