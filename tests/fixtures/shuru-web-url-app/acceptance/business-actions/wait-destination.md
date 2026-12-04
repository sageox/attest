---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} waits for the exact destination"
---

# Wait for the exact destination

```yaml runspec=primary
version: 2
source:
  kind: action
  id: wait-destination
operations:
  - call: { surface: web, module: site, verb: waitForDestination }
    assert:
      - expr: ".data.satisfied == true"
        check: the live URL matched including query and fragment
```
