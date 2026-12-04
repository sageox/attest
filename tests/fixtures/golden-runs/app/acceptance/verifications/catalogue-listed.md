---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} should see the catalogue"
---

# Verification: Catalogue listed

**Checks:** the storefront rendered its catalogue after the page settled.

## Invocation Contract

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: catalogue-listed
operations:
  - call:
      surface: web
      module: storefront
      verb: readCatalogue
    assert:
      - expr: ".data.catalogueVisible == true"
        check: the catalogue is visible
```
