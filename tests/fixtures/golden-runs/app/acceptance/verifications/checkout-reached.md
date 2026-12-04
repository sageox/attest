---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} should reach the checkout page"
---

# Verification: Checkout reached

**Checks:** the checkout action actually performed.

The fixture drives the web executor's reserved failure instruction, so the
action comes back `failed` with its full capture set (screenshot + DOM +
console) — the browser-diagnostics exit class.

## Invocation Contract

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: checkout-reached
operations:
  - call:
      surface: web
      module: storefront
      verb: clickCheckout
    assert:
      - expr: ".data.acted == true"
        check: the checkout button was clicked
```
