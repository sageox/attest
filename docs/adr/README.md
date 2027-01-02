# Architecture Decision Records (ADR)

Architecture decisions for the Attest framework (`@sageox/attest`) are
documented here using the format proposed by Michael Nygard.

**Governance:** any ADR change updates this index in the same commit — see
`.claude/rules/adr/decision-records.md`. Verify with:

```bash
python3 scripts/check-decision-records.py --dir docs/adr --prefix ADR \
    --rule-file .claude/rules/adr/decision-records.md
```

Bare `ADR-NNN` refers to this repo only; a decision from another repo is
cited with that repo's name.

## All Decisions

| ADR | Title | Status | Date |
|-----|-------|--------|------|
| [001](001-extract-attest-as-a-standalone-framework.md) | Extract Attest as a Standalone BDD Framework (@sageox/attest) | Accepted | 2026-07-15 |
| [002](002-session-resources-port-fixed-daemon-behavior-def.md) | Session Resources: Port Fixed Daemon Behavior, Defer Provider Interface | Accepted (amended 2026-09-09: live CLI dispatch and collection preparation) | 2026-07-16 |
| [003](003-runner-semantics-are-contract-not-configuration.md) | Runner Semantics Are Contract, Not Configuration | Accepted | 2026-07-16 |
| [004](004-backend-adapters-are-swappable-behind-one-contract.md) | Backend Adapters Are Swappable Behind One Contract | Accepted (amended 2026-12-03: executor packages) | 2026-08-06 |
| [005](005-real-browser-sessions-widen-the-network-only-by-.md) | Real-browser sessions widen the network only by declared, reported channels | Accepted | 2026-08-24 |
| [006](006-chromium-ships-in-the-attest-base-image.md) | Chromium ships in the attest-base image | Accepted | 2026-08-24 |
| [007](007-the-runner-is-the-single-writer-of-an-event-journal.md) | The runner is the single writer of an event journal; every view is a fold | Accepted | 2026-08-24 |
| [008](008-executor-package-platform.md) | Executor packages get a versioned API, a conformance kit, masked evidence and placements beyond the VM | Proposed; D2 and D5 Accepted 2026-12-07 (revised 2026-12-04: generic surfaces live in core; 2026-12-09: a first-party platform executor may ship in core) | 2026-12-04 |
| [009](009-web-scenarios-run-on-every-declared-device.md) | Every web scenario runs on every declared device | Accepted | 2026-12-17 |
| [010](010-device-profiles-size-to-real-browser-viewports.md) | Device profiles size to the browser viewports users have, not to design frames | Accepted | 2026-12-20 |
| [011](011-one-run-per-platform-and-run-labels.md) | One run per platform, found by the labels its publisher gives it | Proposed | 2027-01-01 |

## ADR Template

```markdown
# ADR-NNN: Title

**Status:** Proposed | Accepted | Rejected | Superseded
**Date:** YYYY-MM-DD
**Decision Makers:** Who made this decision
**Related:** Links to related ADRs

## Context

What is the issue motivating this decision?

## Decision

What is the change we're making?

## Consequences

### Positive
- Benefits

### Negative
- Drawbacks

### Constraints
- MUST/REQUIRED rules using RFC 2119 language

## Alternatives Considered

What other options were evaluated, and why were they rejected?
```
