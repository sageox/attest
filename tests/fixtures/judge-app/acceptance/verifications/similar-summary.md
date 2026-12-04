---
aliases:
  verification:
    - "{persona} should find the paraphrase semantically similar"
---

# Synthetic comparison

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: similar-summary
operations:
  - call:
      surface: text
      module: summary
      verb: compare
    body:
      actual: Someone shut the blue door.
      canonical: The blue door was closed by someone.
      criterion: semantic similarity of the stated event
      threshold: 7
    assert:
      - expr: ".data.passed == true"
        check: semantic similarity score is at least 7 out of 10
```
