# ADR-011: One run per platform, found by the labels its publisher gives it

**Status:** Proposed
**Date:** 2027-01-01
**Decision Makers:** Attest maintainers
**Related:** [ADR-007](007-the-runner-is-the-single-writer-of-an-event-journal.md) (one runner writes a run), [ADR-008](008-executor-package-platform.md) (platform executors), [ADR-009](009-web-scenarios-run-on-every-declared-device.md) (several browser profiles in one run)

**In one line:** a suite that runs on macOS, Windows and Linux publishes three runs, each labeled with its
platform; a viewer lines them up by scenario and filters by the labels.

## Context

A desktop app is tested on several operating systems. People want to see one scenario on all of them, or only
the Windows results, or only the runs they call `official`. A run had no title, no tags, and only a raw
extension for its device.

Browser sizes are the near neighbor: one run covers them, because one session opens any size. An operating
system is different. Each needs its own machine, so its results arrive at another time, from another runner.

## Decision

- **D1. One run per platform.** The run names it in `attest.device` (`macos`, `windows`, `linux`, `android`),
  with an optional `attest.device_name` for people.
- **D2. Viewers line runs up by scenario identity,** which no label enters. Nothing has to be grouped when it
  is published.
- **D3. A run has an optional title and up to 20 tags,** `attest.title` and `attest.tags`. The publisher owns
  the words. Attest gives none of them a meaning.
- **D4. Labels are extensions of `run.json`,** not new fields, so older servers accept the run.
- **D5. Labels are given at `exec` or `export`.** Tags add up; the other labels replace.

## Consequences

### Positive
- A red or missing Windows machine never holds back or colors the Linux result.
- Labeling a suite never restarts its history.

### Negative
- Platforms can be at different commits. A viewer must say so when it shows them together.
- Tags are fixed at export. Calling a published run `official` later needs a label the server keeps beside the
  run, which this decision leaves open.

### Constraints
- Every platform of a suite MUST name its device once one does: viewers follow one device's history at a time.
- A run whose outcomes name devices (ADR-009) MUST NOT also set `attest.device`.

## Alternatives Considered

- **One run for all platforms,** merged from each machine's results. It waits for the slowest machine, a
  missing one leaves it incomplete for good, and it breaks ADR-007's single writer.
- **A group id shared by the platforms' runs.** Every CI system would have to pass it around, and the scenario
  identity and commit already say what belongs together.
- **Platform as an ordinary tag.** Free words drift (`mac`, `osx`, `macos`), and history has to follow exactly
  one platform.
