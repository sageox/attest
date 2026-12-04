---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} extracts the main heading"
---

# Verification: Extract The Main Heading

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: extract-heading
operations:
  - call:
      surface: web
      module: site
      verb: extract
    body:
      query: the page's main heading text
    assert:
      - expr: ".data.query == \"the page's main heading text\""
        check: the extract query ran
```
