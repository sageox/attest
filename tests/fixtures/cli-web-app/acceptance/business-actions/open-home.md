---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the home page"
---

# Business Action: Open Home

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-home
operations:
  - call:
      surface: web
      module: nav
      verb: open
    body:
      path: /
    assert:
      - expr: ".data.opened == true"
        check: the home page opened
```
