---
doc-audience: human
status: validated
aliases:
  # {section} is filled from a Scenario Outline column: an outline step captures
  # the literal `<section>` token, which the compiler classifies as an
  # outline-row input rather than a compile-time capture.
  primary:
    - "{persona} opens the {section} section"
---

# Business Action: Open Section

**Actor:** A signed-in user
**Goal:** Navigate to a named section of the workspace.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-section
operations:
  - call:
      surface: web
      module: navigation
      verb: open
    body:
      section: $SECTION
    assert:
      - expr: ".data.section == $SECTION"
        check: navigated to the requested section
```
