---
# Synthetic persona only — invented for this fixture (PII hard rule). Nothing
# here comes from a real user, a real account, or a real SageOx session.
personas:
  - key: tina
    name: tina
    defaults:
      NAME: Tina Placeholder
      EMAIL: tina@example.com
---

# Golden-run fixture persona

One persona, so every golden run is a gang of one and each run directory holds
exactly one session — which is what keeps the generator's id normalization a
one-line mapping instead of an ordering puzzle.
