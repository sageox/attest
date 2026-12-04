---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} registers for an account"
    - "she registers for an account"
    - "he registers for an account"
---

# Business Action: Register Account

**Actor:** A prospective user
**Goal:** Create an account with the persona's identity defaults and land signed
in.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: register-account
operations:
  - call:
      surface: web
      module: registration
      verb: submit
    body:
      name: $NAME
      email: $EMAIL
      password: $PASSWORD
    assert:
      - expr: ".data.submitted == true"
        check: registration form was submitted
    exports:
      ACCOUNT_ID: .data.accountId
```
