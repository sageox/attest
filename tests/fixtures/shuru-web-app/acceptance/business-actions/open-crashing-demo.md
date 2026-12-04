---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the crashing demo page"
---

# Business Action: Open The Crashing Demo Page

A self-contained `data:` page (no network egress, so the session's armed
allowlist is untouched) that throws a distinctive, SYNTHETIC uncaught
exception from its `load` handler — after the page content loaded, while the
`goto` step nonetheless PASSES. This is the real-browser proof that
`Runtime.exceptionThrown` on the shared Stagehand
session must fold the throw into the console ring, and the green-step
exception gate must write the console channel for
it. The message embeds a query-bearing URL so the pulled bytes also pin the
evidence writer's shape redaction (`?<redacted>`); the "token" is an invented
fixture string, never a credential.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-crashing-demo
operations:
  - call:
      surface: web
      module: site
      verb: open
    body:
      url: "data:text/html,<title>Crash Demo</title><p id=cart-total>NaN</p><script>addEventListener('load',function(){throw new Error('AttestFixtureCrash: the cart total is not a number; see https://cart.example/checkout?cartToken=synthetic-cart-token-value');});</script>"
    assert:
      - expr: ".data.settled == true"
        check: the browser navigated and settled despite the page's uncaught throw
```
