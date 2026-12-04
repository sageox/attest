---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the storefront"
---

# Business Action: Open the storefront

**Actor:** A shopper
**Goal:** Land on the storefront so later steps have a page to work against.

Shared by three exit classes (success, assertion failure, browser
diagnostics), which is what makes the `web/001-goto.png` screenshot the FIRST
capture of each of those runs.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-storefront
operations:
  - call:
      surface: web
      module: storefront
      verb: open
    body:
      path: /
    assert:
      - expr: ".data.settled == true"
        check: the storefront finished loading
```
