---
# Only one persona is declared. The feature below names "Xavier" in the
# {persona} actor slot — a persona that is NOT in this corpus — so the binder
# must reject it with an actionable diagnostic naming the step and the valid
# keys. Synthetic personas only (PII floor).
personas:
  - key: gabe
    name: gabe
    defaults:
      NAME: Gabe Placeholder
      EMAIL: gabe@example.com
      PASSWORD: "Test1234!"
---

# Synthetic Test Persona

Invented persona for the unknown-persona diagnostic proof.
