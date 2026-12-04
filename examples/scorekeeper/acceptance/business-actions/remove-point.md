---
aliases:
  primary:
    - "{persona} removes a point"
---

# Remove point

```yaml runspec=primary
version: 2
source:
  kind: action
  id: remove-point
operations:
  - call: { surface: web, module: scorekeeper, verb: remove }
    assert:
      - expr: '.data.clicked == true'
        check: The remove button was clicked
```
