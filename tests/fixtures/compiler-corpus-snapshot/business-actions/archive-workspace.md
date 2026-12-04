---
doc-audience: human
status: validated
aliases:
  # DELIBERATELY UNMATCHED: no feature step in this corpus uses this phrasing.
  # Its purpose is to keep the whole-corpus fingerprint guard (index.ts inputPaths
  # walks the WHOLE discovered corpus, not just matched files) non-theater — a
  # matched-only regression would drop this file from manifest.inputs, and the
  # "fingerprints an L2 doc no feature step matched" test would catch it. An alias
  # that matched nothing today can match — or ambiguate — tomorrow's step, so its
  # edit must still flip `verify` stale.
  primary:
    - "{persona} archives the workspace"
---

# Business Action: Archive Workspace

**Actor:** The workspace owner
**Goal:** Archive the current workspace so it no longer appears in the active list.

## Invocation Contract

```yaml runspec=primary
version: 2
source:
  kind: action
  id: archive-workspace
operations:
  - call:
      surface: web
      module: workspace
      verb: archive
    body:
      workspace: $WORKSPACE_SLUG
    assert:
      - expr: ".data.archived == true"
        check: workspace was archived
```
