---
aliases:
  primary:
    - "{persona} uses both authenticated origins"
---
# Use both authenticated origins
```yaml runspec=primary
version: 2
source:
  kind: action
  id: both-origins
operations:
  - call:
      surface: rest-api
      module: journey
      verb: upload
    assert:
      - expr: '.data.verified == true'
        check: every receiver verified authentication and payloads
```
