---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the stationary fixture"
---

# Open the stationary fixture

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-stationary
operations:
  - call: { surface: web, module: site, verb: open }
    body: { path: /stationary }
    assert:
      - expr: ".data.settled == true"
        check: the stationary document loaded
```
