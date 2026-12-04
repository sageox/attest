---
aliases:
  verification:
    - "{persona} sees a score of {points}"
---

# Displayed score

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: displayed-score
operations:
  - call: { surface: web, module: scorekeeper, verb: readScore }
    body: { expected: $POINTS }
    assert:
      - expr: '.data.matches == true'
        check: The displayed score equals the number in the scenario
```
