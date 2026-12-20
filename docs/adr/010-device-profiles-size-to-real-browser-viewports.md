# ADR-010: Device profiles size to the browser viewports users have, not to design frames

**Status:** Accepted
**Date:** 2026-12-20
**Decision Makers:** Attest maintainers
**Related:** [ADR-009](009-web-scenarios-run-on-every-declared-device.md) (device profiles, `runOn`, views)

**In one line:** Attest's `desktop` profile is a maximized browser on the most common desktop screen,
1920x960, and a browser no config pins presents as `desktop`. Attest does not size to the 1440px design frame.

| Before | After |
|---|---|
| `desktop` was 1440x900, a design-tool frame | `desktop` is 1920x960, a measured browser viewport |
| An unpinned browser was the guest's 1288x711, with no pointer or hover | An unpinned browser presents as `desktop` |
| The `wide` view was 1920x1080 | The `wide` view is 2560x1320, a maximized browser on a 1440p monitor |
| One desktop size | `laptop` (1440x800) and `desktop-large` (2560x1320) beside `desktop` |

## Context

Attest takes screenshots to show what a user sees. Its `desktop` profile used 1440x900, the frame designers
draw at. That frame comes from design workflows, not from the screens people browse on.

| Measure (December 2026) | What it shows |
|---|---|
| StatCounter desktop screens, November 2026 | 1920x1080 is about a third of screens (32.21% worldwide, 34.87% North America); next is 1536x864 at 8.89% |
| ScreenSize.net measured viewports | 1920-wide viewports lead: 1920x920, 1920x960 and 1920x1080 together outnumber 1280x720, the top single size |
| The same viewport sample | 1440x920 is 2.5% |

<details>
<summary>How the leading desktop screen moved, and why designers still use 1440</summary>

The leading screen went 800x600 → 1024x768 → 1366x768 → 1920x1080, never through 1440. 1440x900 was a
popular 16:10 size around 2009. 1366x768 led from 2012; 1920x1080 overtook it worldwide in late 2020, so it has
led for about six years. These periods come from StatCounter's history; the exact crossover month is not
established, and no equivalent history exists for viewports.

1440 is not wrong. Designers draw at it so a layout survives smaller laptops, display scaling and windowed
browsers. That makes it a good second capture size, not the default picture of what visitors see.

</details>

An unpinned browser was worse than either: 1288x711 with `pointer: none` and `hover: none`, a shape no visitor
has. Hover menus never opened, and layouts tuned for wide screens collapsed.

## Decision

- **D1. `desktop` is 1920x960.** A maximized browser on a 1080p screen. Width sets the layout; height only moves
  the fold.
- **D2. An unpinned browser presents as `desktop`.** It gets the profile's viewport, user agent and fine pointer
  with hover. `ctx.device`, the journal and the export stay undeclared, so run identity does not change.
- **D3. The `wide` view is 2560x1320.** A maximized browser on a 1440p monitor, the common step up. Both
  sizes take the screen less 120 px, one rule for browser chrome and the OS bar.
- **D4. Profiles follow measured data.** When the sources below move, the numbers move with them, recorded here.
- **D5. `laptop` (1440x800) and `desktop-large` (2560x1320) join `desktop`.** Same browser, so they run its verb
  path unless given their own. As `runOn` devices they get ADR-009's control comparison; a view would not.

<details>
<summary>Alternatives considered</summary>

| Option | Why not |
|---|---|
| Keep 1440x900 | Matches design files, not users; it hides what a 1080p visitor sees past the frame |
| 1920x1080 | The screen, not the viewport: browser chrome and the OS bar take about 120 px |
| 1920x920 | Measured slightly more often; 40 px of fold, no layout difference. Either fits D1 |
| An unpinned default with no profile identity at all | Keeps `pointer: none`, the defect this fixes |
| A raw viewport setting | Profiles stay closed (ADR-009): a profile's viewport, input and user agent must agree |

</details>

## Consequences

- **Screenshots change for every suite that did not pin a device**, and for every `desktop` suite. A
  screenshot baseline from an earlier release needs re-accepting.
- **PNGs grow** roughly 1.6x for unpinned suites (1920x960 against 1288x711).
- **Each extra desktop size re-runs every scenario** it is listed in `runOn` for. That cost buys the control
  comparison; a suite that wants only pictures uses `views`.
- **Smaller sizes** such as 1366x650 (compact laptop) and 1280x720 wait for a suite that needs them.
- **`phone` is still a whole screen** (390x844), not Safari's viewport. Re-measuring it is a separate decision.

<details>
<summary>Sources to refresh from</summary>

| Source | What it gives |
|---|---|
| [StatCounter desktop screen resolution](https://gs.statcounter.com/screen-resolution-stats/desktop/worldwide) | Screen popularity, monthly |
| ScreenSize.net viewport statistics | Measured browser viewports. Samples are small (under 2,000 desktop observations), so read the order, not the decimals |
| viewports.fyi | A downloadable real-world viewport dataset |

</details>
