---
aliases:
  fast:
    - "{persona} opens the scorekeeper"
---

# Open scorekeeper

```yaml runspec=fast
version: 2
source:
  kind: action
  id: open-scorekeeper
operations:
  - call: { surface: web, module: scorekeeper, verb: open }
    assert:
      - expr: '.data.opened == true'
        check: The scorekeeper opens
```
