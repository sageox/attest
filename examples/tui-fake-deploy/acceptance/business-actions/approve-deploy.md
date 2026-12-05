---
aliases:
  primary:
    - "{persona} approves the deploy"
---

# Approve the deploy

```yaml runspec=primary
version: 2
source:
  kind: action
  id: approve-deploy
operations:
  - call: { surface: terminal, module: deploy, verb: approve }
    assert:
      - expr: '.data.typed == true'
        check: The approval key reached the tool
```
