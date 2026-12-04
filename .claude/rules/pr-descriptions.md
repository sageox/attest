# PR Descriptions — Respect The Reviewer's Attention

Default AI-authored PR bodies — a paragraph blob, a generic checklist, a Mermaid
diagram tacked on at the bottom — are **rejected on sight**. Human attention is
the scarce resource: a 30-second body that
lands the review is worth 10× a 5-minute body that loses the reviewer.

## Lead with customer value — the FIRST line, always

**The opening sentence states what a customer or user can now do, or what got
better for them** — never the mechanism. A reviewer (and later, anyone reading
the merged history) should learn *why this change matters to a human* before a
single implementation detail. This is the top requirement; a body that opens
with "renames the X table" or "refactors the Y service" is **rejected on sight**
even if everything below it is perfect.

- **Feature / refactor / infra:** lead with the capability it unlocks or the
  user-facing outcome — the concrete thing a consumer of Attest gets, or the
  next feature it makes possible. If a big change also ships a user-visible fix
  or improvement in the same diff, name it in the lead — that's the most
  tangible value.
- **Bug fix:** lead with the *user's* experience of the bug (what they saw /
  couldn't do), depicted viscerally — exact error text, the failing command —
  then the one-line root cause + fix.
- **Purely internal enabler with no user story yet?** Say so honestly and lead
  with the *engineering* value it delivers (durability, removes a class of bug,
  unblocks epic Z). Don't manufacture a customer benefit — overselling loses
  trust as fast as burying the lead. Honest > hype.

## TL;DR (the bar)

Within **10 seconds** of hitting the body the reviewer knows: **the customer /
user value** (the lead), what's new or was broken, the approach in **one bolded
line**, and who's affected. Within **30 seconds**: whether the change is shaped
right and where to look in the diff. Everything else lives below the fold in
`<details>`. If the approach won't compress to one bold line, the change is
probably bigger than one PR.

## Required structure (condensed)

```markdown
## Summary
<!-- FIRST line = customer/user value (or honest engineering value). -->
<!-- Then, for a fix: 1–2 sentence symptom, depicted viscerally (error text, repro command). -->
**Approach:** <one bold line — root cause + fix for a bug, or the design for a feature.>
<!-- Mermaid HERE only if it reduces cognitive load; never as decoration. -->

## What changed
| File | Change |
|---|---|

## Test Plan
- [x] Exact commands + counts ("5 new cases pass") — never adjectives.

<details><summary>Depth: alternates, dead ends, ADR links</summary>…</details>
```

## Anti-patterns (instant rejection)

| Pattern | Fix |
|---|---|
| Opens with the mechanism ("renames X", "refactors Y") | Open with the customer/user value; mechanism comes after |
| Manufactured customer benefit on an internal change | Lead with honest engineering value (durability, removes a bug class, unblocks Z) |
| Three-paragraph Summary | Value lead + visceral symptom + one-line **Approach** |
| Mermaid with heredoc-escaped `\"` — renders blank | `gh pr create --body-file`; drop the backslashes |
| Generic checklist, all boxes ticked | Tick only what's true; else `N/A: <reason>` |
| Prose file list / sentence test plan | File table; bullets with exact commands + counts |

## Mermaid + verification gate

GitHub's PR-body Mermaid is stricter than repo markdown. Top failures:
heredoc-escaped `\"` (author with `gh pr create --body-file`, never an inline
heredoc), quoted `sequenceDiagram` participants, blank lines inside the fence.
**Verification gate:** after `gh pr create`, open the rendered body in GitHub —
a blank rectangle is a broken diagram; fix or remove it BEFORE requesting
review. Confirm the body reads in 30 seconds and every checklist box is ticked
or `N/A`'d.

## See also


