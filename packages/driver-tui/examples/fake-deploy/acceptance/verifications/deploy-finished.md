---
aliases:
  verification:
    - "{persona} sees the deploy finish"
---

# Deploy finished

The tool reports `done` after the approval, and its screen says so.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: deploy-finished
operations:
  - call: { surface: terminal, module: deploy, verb: finish }
    assert:
      - expr: '.data.state == "done"'
        check: The tool reported done after the approval
      - expr: '.data.deployed == true'
        check: The screen says the deploy finished
```
