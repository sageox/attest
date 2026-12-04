---
doc-audience: human
status: validated
aliases:
  verification:
    - "{persona} should be signed in"
---

# Verification: Signed In

**Checks:** the persona's session is authenticated after registration.

## Invocation Contract

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: signed-in
operations:
  - call:
      surface: web
      module: welcome
      verb: getSignedInState
    assert:
      - expr: ".data.signedIn == true"
        check: the account is signed in
```
