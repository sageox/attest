---
aliases:
  primary:
    - "{persona} completes the native browser form"
---
# Complete the native browser form
```yaml runspec=primary
version: 2
source:
  kind: action
  id: interaction
operations:
  - call:
      surface: web
      module: journey
      verb: prove
    assert:
      - expr: '.data.verified == true'
        check: controlled input was submitted once and acknowledged by the receiver
```
