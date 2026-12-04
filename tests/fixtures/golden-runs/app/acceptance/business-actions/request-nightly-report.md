---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} requests the nightly report"
---

# Business Action: Request the nightly report

**Actor:** A shopper
**Goal:** Ask for a report the fixture backend never finishes producing.

Deliberately carries NO assertion: the timeout exit class must fail on the
implicit completion gate (`status == "completed"`), which is the only check a
timed-out envelope can fail.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: request-nightly-report
operations:
  - call:
      surface: ops
      module: reports
      verb: fetch
```
