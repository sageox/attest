---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} waits for an absent destination"
---

# Wait for a destination that never appears

This scenario deliberately fails to prove that native URL timeouts survive
guest transport, CLI exit status, and journal/report finalization.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: absent
operations:
  - call: { surface: web, module: site, verb: waitForAbsentDestination }
    assert:
      - expr: ".data.satisfied == true"
        check: the absent destination was observed
```
