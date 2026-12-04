---
# Machine-readable persona defaults (synthetic personas only — no real people).
# The prose body below is human documentation; this block is the structured
# source the compiler's persona binder reads (ADR-003: personas live in the
# project corpus, never a framework table).
personas:
  - key: gabe
    name: gabe
    defaults:
      NAME: Gabe Placeholder
      EMAIL: gabe@example.com
      PASSWORD: "Test1234!"
  - key: riley
    name: riley
    defaults:
      NAME: Riley Placeholder
      EMAIL: riley@example.com
      PASSWORD: "Test1234!"
  - key: nova
    name: nova
    defaults:
      NAME: Nova Placeholder
      EMAIL: nova@example.com
      PASSWORD: "Test1234!"
  - key: quinn
    name: quinn
    defaults:
      NAME: Quinn Placeholder
      EMAIL: quinn@example.com
      PASSWORD: "Test1234!"
---

# Synthetic Test Personas

These are invented personas for the compiler fixture corpus. Every value is
placeholder data — no real customer names, emails, or credentials.

- **Gabe** — a first-time user who registers and creates a workspace.
- **Riley** — a returning user, and the invitee in the invitation flow.
- **Nova** / **Quinn** — spare personas so the corpus has more than two keys.
