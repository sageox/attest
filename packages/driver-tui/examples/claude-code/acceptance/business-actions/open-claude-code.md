---
aliases:
  fast:
    - "{persona} opens Claude Code"
---

# Open Claude Code

```yaml runspec=fast
version: 2
source:
  kind: action
  id: open-claude-code
operations:
  - call: { surface: terminal, module: claude, verb: open }
    assert:
      - expr: '.data.ready == true'
        check: Claude Code is at its prompt
```
