---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the invite link"
---

# Business Action: Open Invite Link

**Actor:** The invitee
**Goal:** Follow an invitation link to join the workspace.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-invite
operations:
  - call:
      surface: web
      module: invite
      verb: open
    assert:
      - expr: ".data.joined == true"
        check: invitee joined the workspace
```
