---
aliases:
  primary:
    - "{persona} does the broken thing"
---

# Business Action: Broken (its matched fence violates RunSpec v2)

The `verb` is a literal call address, so a `$INJECTED` placeholder there
is rejected by parseRunSpecV2 — the matched fence will not parse, which the
compiler wraps into a CompileError naming the offending step (§4.3).

```yaml runspec=primary
version: 2
source:
  kind: action
  id: broken
operations:
  - call:
      surface: web
      module: registration
      verb: $INJECTED
```
