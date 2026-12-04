---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} creates a workspace called \"{workspace_name}\""
    - "she creates a workspace called \"{workspace_name}\""
---

# Business Action: Create Workspace

**Actor:** A signed-in user
**Goal:** Create a workspace and capture its slug for later steps.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: create-workspace
operations:
  - call:
      surface: web
      module: workspace
      verb: create
    body:
      name: $WORKSPACE_NAME
    assert:
      - expr: ".data.created == true"
        check: workspace was created
    exports:
      WORKSPACE_SLUG: .data.slug
```
