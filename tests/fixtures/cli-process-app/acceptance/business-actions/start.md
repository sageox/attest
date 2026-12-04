---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} starts the approval CLI"
---

# Start approval

```yaml runspec=primary
version: 2
source:
  kind: action
  id: start
operations:
  - call:
      surface: web
      module: approval
      verb: start
    assert:
      - expr: ".data.url != null"
        check: approval start result
    exports:
      APPROVAL_URL: .data.url
```
