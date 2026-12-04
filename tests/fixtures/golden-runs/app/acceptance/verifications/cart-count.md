---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} should see two items in the cart"
---

# Verification: Cart holds two items

**Checks:** the cart badge counts two items.

The fixture storefront holds ONE — deterministically, with no env seam — so
this verification is the repo's authored-assertion failure: a clean envelope
whose recorded `actual` (1) is the whole story.

## Invocation Contract

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: cart-count
operations:
  - call:
      surface: web
      module: storefront
      verb: readCart
    assert:
      - expr: ".data.itemCount == 2"
        check: the cart badge shows two items
```
