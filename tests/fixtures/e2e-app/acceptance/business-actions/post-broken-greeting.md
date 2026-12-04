---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} posts a broken greeting"
---

# Business Action: Post Broken Greeting

The board is expected to REJECT a post to the broken channel. The fixture
driver always accepts, so this assertion fails deterministically — the e2e
suite's proof that a genuine business failure is recorded as `failed`.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: post-broken-greeting
operations:
  - call:
      surface: board
      module: greetings
      verb: post
    body:
      channel: broken
    assert:
      - expr: ".data.posted == false"
        check: the broken channel must reject the post
```
