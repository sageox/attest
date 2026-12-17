# ADR-009: Every web scenario runs on every declared device

**Status:** Proposed
**Date:** 2026-12-17
**Decision Makers:** Attest maintainers (proposed)
**Related:** [ADR-003](003-runner-semantics-are-contract-not-configuration.md) (behavior is contract, not a flag), [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (the session request), [ADR-006](006-chromium-ships-in-the-attest-base-image.md) (the browser), [ADR-007](007-the-runner-is-the-single-writer-of-an-event-journal.md) (the journal), [ADR-008](008-executor-package-platform.md) (real devices ship as executor packages)

**In one line:** a project declares its devices once, every web scenario then runs on each of them, and the
report shows the step where the devices' experiences split.

| You get | Through |
|---|---|
| Every web scenario on every device, with nothing to remember | D1 to D3 |
| One driver path, or one per device where the product differs | D4 |
| A report that names the step where devices split | D5, D6 |
| A failed full run when a device-only control is never used | D7 |
| Tablet width and dark mode as extra screenshots | D8 |
| One person's computer and phone in one journey, as two real browsers | D9 |

| Term | Meaning here |
|---|---|
| **Device** | A declared way of using the page: viewport, input (mouse or touch), optional user agent. Each runs scenarios. |
| **View** | A look-only variation (tablet width, dark scheme). Captured as a screenshot, never run. |
| **Control inventory** | What one web step's page offered and sent, recorded per device (D5). |
| **Full run** | An `attest exec` over the whole corpus, with no tag or path filter. |

## Context

One web app often gives a phone and a computer different experiences: other controls, other fields, other
requests. The paths can differ completely, so a suite that walks one of them passes while the other is broken.

Attest drives one browser shape per session: the default viewport, headless, with no hover and no pointer. That
shape is neither a phone nor a computer, so a page's `(hover: hover) and (pointer: fine)` rules draw for nobody.

| What suites do today | What it misses |
|---|---|
| Rewrite the page's media rules in the page to ask "would this draw on a phone?" | Never presses the phone's controls |
| Fetch the page with a phone's user agent from the command line | Reads markup; renders and taps nothing |
| Copy a scenario and tag it `@phone` | Depends on someone remembering, for every new scenario |

### Prior art

| Tool | Approach | What it leaves open |
|---|---|---|
| Playwright `projects` and its device registry | The whole suite runs once per device | A skip is code (`test.skip(isMobile)`) with no reason; nothing says where devices differ |
| Chromatic modes | Each story re-renders per viewport, theme or locale | Component stories, not journeys |
| Percy widths | One DOM snapshot re-rendered at several widths | The other device's controls are never pressed; script that reads the device never re-runs |

**The observation these leave out:** tools compare devices by pixels, and layouts differ by design. What breaks a
journey is a control, field or request that exists on one device only, and those compare cleanly as data.

## Decision

### Devices run every scenario (D1 to D3)

- **D1. Devices are declared once per project,** in the app file. A project that declares none keeps today's single
  browser, unchanged.
- **D2. Every web scenario runs on every declared device.** The compiler expands a scenario into one scenario
  instance per device, as it does an outline row. A scenario is a web scenario when any step calls the `web` surface.
- **D3. A scenario skips a device only through a declared device tag with a reason.** `attest compile --strict`
  fails an undeclared device tag or an empty reason.

```ts
app.registerDevices({
  computer: { width: 1440, height: 900, input: "mouse" },
  phone: { width: 390, height: 844, input: "touch", userAgent: "ios-safari" },
});
app.registerDeviceTag("computer-only", { devices: ["computer"], reason: "Operators work at a desk" });
```

```gherkin
Scenario: The owner deletes the list       # runs on computer AND phone; nothing to write

@computer-only
Scenario: The operator exports a report    # the tag's reason is in the app file
```

### Drivers choose the path (D4)

- **D4. A verb sees its device, and a per-device verb never falls back.** `ctx.device` carries the id, input and
  viewport. A verb is a function (one path for every device) or an object keyed by device id.
- **A missing key fails the step** with `attest.device.no_path`. A computer path that happens to pass on a phone
  would hide the phone's own path.

```ts
import type { VerbContext } from "@sageox/attest";

export const verbs = {
  // the same controls on every device: one path
  async openList(ctx: VerbContext) { /* … */ },
  // a menu on a computer, a bottom sheet on a phone
  deleteList: {
    async computer(ctx: VerbContext) { /* open the ⋯ menu, press Delete */ },
    async phone(ctx: VerbContext) { /* open the ⋯ sheet, press Delete */ },
  },
};
```

### The report shows where devices split (D5 to D7)

- **D5. Every web step records a control inventory per device:** what the page offered and sent. It is an additive
  journal event (ADR-007) and passes through the existing redaction before it is written.
- **D6. The report compares devices step by step.** Each device runs the same step text, so steps align. A scenario
  is `uniform`, or it `splits at step N` with the difference named.
- **D7. A device-only control that no scenario uses on that device fails a full run** with
  `attest.device.uncovered_control`. A filtered run reports it but does not fail.

| A control inventory holds | Never |
|---|---|
| Controls you can see and use: role and accessible name | Field values or request body values |
| Fields: name, type, required, input mode | Text beyond accessible names |
| What the step sent: form action and method, request method and path, field and body key names | Position, size or wrapping (screenshots cover those) |

| The comparison finds | The report says |
|---|---|
| The same inventory at every step | `uniform`: one verb path serves every device, and every device still runs |
| A difference from step N | `splits at step N`: the phone has the `Reason` field, the computer does not |
| A control on one device that no scenario on that device acts on | `uncovered_control`, naming the control and the step that first showed it |

<details>
<summary>Why "device-only and unused" is the gate, and how a project adopts it</summary>

**The gate:** a control is device-only when it appears in one device's inventory and in no other device's inventory
at the same step. It is used when any action in any scenario on that device targeted it. A control missing from
every device's runs is an ordinary coverage gap, not this ADR's concern.

**Only a full run can judge,** since coverage spans the whole corpus. A run filtered by tag or path reports what it
found and never fails on it.

**Adoption:** a project's first full run may find many gaps. A checked-in baseline of known gaps is part of the
corpus. A new gap fails the run; the baseline may only shrink.

</details>

### Look-only views, journeys across devices, fidelity (D8 to D10)

- **D8. A view changes only how a page looks: it is captured, never run.** A tablet width or a dark scheme is a
  view. At each step the web executor re-captures the screenshot under each view, then restores the device.
- **D9. A step can name a persona's other device** ("on Sam's phone"). That persona gets a second session with that
  profile and its own cookies. A scenario that names devices pins them and is not expanded.
- **D10. A session proves its shape before its first step.** It checks the viewport and the `(hover)` and
  `(pointer)` media answers against the profile. A mismatch fails the session with `attest.device.profile_mismatch`.

**The rule between D2 and D8:** a variation that changes *how you use the page* is a device and gets its own run. A
variation that only changes *how it looks* is a view and gets a screenshot.

## Consequences

### Positive

- **Write once, run everywhere:** no one has to remember to cover the phone. A new scenario gets every device.
- **The divergence is a finding,** not a guess: the report names the step where the experiences split.
- **A phone-only field that nothing tests fails the run** instead of shipping untested.
- **Journeys across devices are real:** two browsers, one person, separate cookies.

### Negative

- **A run costs N times the sessions** and more wall-clock time. Sessions are independent, so they run in parallel
  within the existing capacity limits.
- **Emulation is Chromium.** The Safari engine, real keyboards and OS share sheets stay untested until a real-device
  executor package (ADR-008) satisfies the same profile.
- **Every web step writes an inventory,** which adds to evidence volume.
- **Drivers grow per-device paths** where the product differs. That is the honest cost of a product that differs.

### Constraints

- With two or more devices declared, a web scenario MUST run on every device unless a declared device tag with a
  non-empty reason limits it.
- A per-device verb MUST NOT run another device's path when its own key is missing.
- An inventory MUST NOT hold field values or body values, and MUST pass through the run's redaction first.
- New journal events and report fields MUST be additive, so readers of today's documents keep working.
- A filtered run MUST NOT fail on `uncovered_control`.
- A session whose shape does not match its profile MUST fail before its first step.

## Alternatives Considered

| Alternative | Why not |
|---|---|
| Opt-in device tags (`@phone`) | Coverage depends on someone remembering; that is the failure this ADR exists to remove |
| One run, each step re-rendered at every width (Percy-style) | Shows every page at every size but never presses the other device's controls, and pages a server picks by user agent never change. Kept as D8 for look-only variations |
| Comparing devices by pixel diff | Layouts differ by design, so every page would differ; inventories compare cleanly |
| A device column in each Scenario Outline | Works today, but it is opt-in and scatters the device list across every feature |
| Running each device only on some runs | A phone regression could hide for days; the gaps move between runs |

## References

- Playwright, [Projects](https://playwright.dev/docs/test-projects) and [Emulation](https://playwright.dev/docs/emulation)
- Chromatic, [Modes](https://www.chromatic.com/docs/modes/)
