---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} should see a welcome note"
---

# Verification: Welcome Note

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: welcome-note
operations:
  - call:
      surface: board
      module: greetings
      verb: check
    assert:
      - expr: ".data.welcomed == true"
        check: the welcome note is visible
```
