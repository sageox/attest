---
aliases:
  primary:
    - "{persona} adds a point"
---

# Add point

```yaml runspec=primary
version: 2
source:
  kind: action
  id: add-point
operations:
  - call: { surface: web, module: scorekeeper, verb: add }
    assert:
      - expr: '.data.clicked == true'
        check: The add button was clicked
```
