---
aliases:
  primary:
    - "{persona} asks Claude Code {prompt}"
---

# Ask Claude Code

```yaml runspec=primary
version: 2
source:
  kind: action
  id: ask-claude-code
operations:
  - call: { surface: terminal, module: claude, verb: ask }
    body: { prompt: $PROMPT }
    assert:
      - expr: '.data.working == true'
        check: Claude Code started working on the prompt
```
