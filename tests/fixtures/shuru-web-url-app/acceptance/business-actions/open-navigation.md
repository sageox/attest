---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the navigation fixture"
---

# Open the navigation fixture

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-navigation
operations:
  - call: { surface: web, module: site, verb: open }
    body: { path: /start }
    assert:
      - expr: ".data.settled == true"
        check: the live start document loaded
```
