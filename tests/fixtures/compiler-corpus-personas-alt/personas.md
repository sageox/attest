---
# A SECOND persona corpus whose names deliberately share NOTHING with the
# primary compiler-corpus fixture (gabe/riley/nova/quinn) or any persona names
# a framework might plausibly hardcode (gabe/tina/marcus/priya). If any persona were baked
# into framework source, these invented names could not bind — the corpus is
# the single source of truth (ADR-003). Synthetic personas only (PII floor).
personas:
  - key: soren
    name: soren
    defaults:
      NAME: Soren Placeholder
      EMAIL: soren@example.com
      PASSWORD: "Test1234!"
  - key: imani
    name: imani
    defaults:
      NAME: Imani Placeholder
      EMAIL: imani@example.com
      PASSWORD: "Test1234!"
---

# Synthetic Test Personas (alternate name set)

Invented personas for the anti-hardcode proof. Every value is placeholder data.

- **Soren** — a first-time user who registers.
- **Imani** — a spare persona so the corpus carries more than one key.
