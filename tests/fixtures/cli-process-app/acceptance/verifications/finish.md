---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} sees the CLI finish"
---

# Finish approval

```yaml runspec=primary
version: 2
source:
  kind: verification
  id: finish
operations:
  - call:
      surface: web
      module: approval
      verb: finish
    assert:
      - expr: ".data.exitCode == 0"
        check: approval finish result
```
