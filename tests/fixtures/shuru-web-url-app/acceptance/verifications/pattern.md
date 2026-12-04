---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} observes the destination pattern again"
---

# Observe the same destination again

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: pattern
operations:
  - call: { surface: web, module: site, verb: waitForPattern }
    assert:
      - expr: ".data.satisfied == true"
        check: a fresh native observation satisfies the anchored URL pattern
```
