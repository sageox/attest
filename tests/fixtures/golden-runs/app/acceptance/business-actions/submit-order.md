---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} submits an order"
---

# Business Action: Submit an order

**Actor:** A shopper
**Goal:** Send an order to fulfilment.

Carries NO assertion, deliberately. The dispatched executor throws, so the
operation fails on the implicit completion gate and the report's failure
headline quotes the EXECUTOR's own message. An authored assertion here would
headline "the order reached fulfilment … but got undefined" instead — blaming a
business expectation for a machinery fault, which is the confusion this exit
class exists to keep out of the report.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: submit-order
operations:
  - call:
      surface: ops
      module: orders
      verb: submit
    body:
      sku: sku-1001
```
