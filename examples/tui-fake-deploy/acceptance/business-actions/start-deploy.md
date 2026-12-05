---
aliases:
  fast:
    - "{persona} starts a deploy to production"
---

# Start a deploy

The tool shows its plan and asks for approval: it reports `blocked`, kind
`permission`, over OSC 7501.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: start-deploy
operations:
  - call: { surface: terminal, module: deploy, verb: start }
    assert:
      - expr: '.data.state == "blocked"'
        check: The tool is waiting for the operator
      - expr: '.data.kind == "permission"'
        check: It is asking for permission, not a typed answer
```
