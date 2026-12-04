---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} approves the CLI in the browser"
---

# Approve approval

```yaml runspec=primary
version: 2
source:
  kind: action
  id: approve
operations:
  - call:
      surface: web
      module: approval
      verb: approve
    body:
      url: "$APPROVAL_URL"
    assert:
      - expr: ".data.approved == true"
        check: approval approve result
```
