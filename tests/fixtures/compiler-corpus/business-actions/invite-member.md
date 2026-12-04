---
doc-audience: human
status: validated
aliases:
  # Two-persona action: {persona} is the INVITER (the actor); {persona2} is the
  # invitee, captured as a plain parameter — never the actor, even though it is
  # the last name in the sentence.
  primary:
    - "{persona} invites {persona2} to the workspace"
---

# Business Action: Invite Member

**Actor:** The workspace owner (the inviter)
**Goal:** Send an invitation to another user for the current workspace.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: invite-member
operations:
  - call:
      surface: web
      module: workspace
      verb: invite
    body:
      invitee: $PERSONA2
      workspace: $WORKSPACE_SLUG
    assert:
      - expr: ".data.invited == true"
        check: invitation was sent
```
