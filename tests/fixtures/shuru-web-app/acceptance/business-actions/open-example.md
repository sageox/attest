---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the example page"
---

# Business Action: Open Example Page

The URL carries a SYNTHETIC query so the captured `web/network.jsonl` holds at
least one query-bearing span — that is what makes the shape-redaction
check over network URLs a real guard rather than a vacuous one. Before this,
every real capture of this scenario was query-free (`https://example.com/`,
then iana.org redirect legs, none with a `?`), so the redaction assertion in
`tests/backends/shuru/exec-web.tier1.test.ts` never ran against anything and
could not go red. Same technique the crashing-demo action uses for the console
channel; example.com ignores the query, so the page content is unchanged and
the value is an invented fixture string, never a credential.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-example
operations:
  - call:
      surface: web
      module: site
      verb: open
    body:
      url: "https://example.com/?attestFixtureRef=synthetic-example-query-value"
    assert:
      - expr: ".data.settled == true"
        check: the browser navigated and settled
```
