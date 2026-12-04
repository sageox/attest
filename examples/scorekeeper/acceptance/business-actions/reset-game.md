---
aliases:
  primary:
    - "{persona} resets the game"
---

# Reset game

```yaml runspec=primary
version: 2
source:
  kind: action
  id: reset-game
operations:
  - call: { surface: web, module: scorekeeper, verb: reset }
    assert:
      - expr: '.data.clicked == true'
        check: The reset button was clicked
```
