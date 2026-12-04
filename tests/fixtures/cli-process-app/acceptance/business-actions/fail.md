---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} encounters a browser failure"
---

# Fail approval

```yaml runspec=primary
version: 2
source:
  kind: action
  id: fail
operations:
  - call:
      surface: web
      module: approval
      verb: approve
    body:
      fail: true
    assert:
      - expr: ".data.approved == true"
        check: approval fail result
```
