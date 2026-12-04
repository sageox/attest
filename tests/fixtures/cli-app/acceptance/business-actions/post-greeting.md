---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} posts a greeting"
---

# Business Action: Post Greeting

```yaml runspec=primary
version: 2
source:
  kind: action
  id: post-greeting
operations:
  - call:
      surface: board
      module: greetings
      verb: post
    body:
      channel: general
    assert:
      - expr: ".data.posted == true"
        check: greeting was posted
```
