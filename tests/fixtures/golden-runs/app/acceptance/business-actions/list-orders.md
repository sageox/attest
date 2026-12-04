---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} lists the orders through the API"
---

# Business Action: List orders through the API

**Actor:** A shopper
**Goal:** Read the orders collection over HTTP, following the API's redirect to
its canonical path.

The redirect is the point: a two-hop ladder is what the report's REST evidence
has to show, and a single-hop call could not tell a rendered ladder from a
rendered final response.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: list-orders
operations:
  - call:
      surface: rest-api
      module: orders
      verb: list
    assert:
      - expr: ".data.status == 200"
        check: the orders endpoint answered 200
      - expr: ".data.redirects == 1"
        check: the call followed exactly one redirect
```
