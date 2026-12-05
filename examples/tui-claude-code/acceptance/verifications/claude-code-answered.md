---
aliases:
  verification:
    - "{persona} sees Claude Code finish answering"
---

# Claude Code answered

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: claude-code-answered
operations:
  - call: { surface: terminal, module: claude, verb: answered }
    assert:
      - expr: '.data.idle == true'
        check: Claude Code is back at its prompt after working
```
