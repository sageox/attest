---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} follows the more information link"
---

# Verification: Follow The More Information Link

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: follow-link
operations:
  - call:
      surface: web
      module: site
      verb: act
    body:
      instruction: click the 'More information...' link
    assert:
      - expr: ".data.success == true"
        check: the model performed the click
```
