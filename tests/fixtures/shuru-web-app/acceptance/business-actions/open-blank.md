---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens a blank page"
---

# Business Action: Open A Blank Page

A follow-up navigation to `about:blank` (no network, no throw). Its role in
the crashing-demo scenario is timing insurance: the demo page's exception is
delivered on the CDP session asynchronously, and the console ring HOLDS it
until eviction — so even if the throwing step's own evidence pass raced the
event, this step's pass is guaranteed to find the held exception and write
the green-step `exception-console` channel.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-blank
operations:
  - call:
      surface: web
      module: site
      verb: open
    body:
      url: about:blank
    assert:
      - expr: ".data.settled == true"
        check: the browser navigated and settled
```
