---
personas:
  - key: gabe
    name: gabe
    defaults:
      NAME: Gabe Placeholder
      EMAIL: gabe@example.com
      PASSWORD: "Test1234!"
---

# Synthetic persona at a NON-default path (config.personas = "people.md")

This corpus deliberately has NO personas.md, so a compiler that hardcodes
"personas.md" for its persona fingerprint crashes with ENOENT instead of
tracking the configured file.
