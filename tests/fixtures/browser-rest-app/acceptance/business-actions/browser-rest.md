---
aliases:
  primary:
    - "{persona} uses browser authentication in native REST"
---
# Use browser authentication in native REST
```yaml runspec=primary
version: 2
source:
  kind: action
  id: browser-rest
operations:
  - call:
      surface: web
      module: journey
      verb: prove
    assert:
      - expr: '.data.verified == true'
        check: browser login authenticates native requests and remains isolated
```
