# ADR-009: Every web scenario runs on every declared device

**Status:** Accepted
**Date:** 2026-12-17
**Decision Makers:** Attest maintainers
**Related:** [ADR-003](003-runner-semantics-are-contract-not-configuration.md) (behavior is contract, not a flag), [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (the session request), [ADR-006](006-chromium-ships-in-the-attest-base-image.md) (the browser), [ADR-007](007-the-runner-is-the-single-writer-of-an-event-journal.md) (the journal), [ADR-008](008-executor-package-platform.md) (real devices ship as executor packages)

**In one line:** a project lists the device profiles its suite runs on, every web scenario then runs once on each,
and the report shows the step where the devices' experiences split.

| You get | Through |
|---|---|
| Every web scenario on every listed profile, with nothing to remember | D1 to D3 |
| One driver path, or one per device where the product differs | D4 |
| A report that names the step where devices split | D5, D6 |
| A failed full run when a control some device lacks is never used where it shows | D7 |
| Wide and dark screenshots without extra runs | D8 |
| One person's computer and phone in one journey, as two real browsers | D9 |
| Published runs and viewers that keep each device's result and screens apart | D10 |

| Term | Meaning here |
|---|---|
| **Device** | What a scenario's browser or app presented as: the run axis. A profile name, or a hardware slug such as `iphone`. |
| **Device profile** | A built-in shape a persona's browser presents as: `desktop` or `phone`, since 0.2.0. Each runs scenarios. |
| **Surface** | The kind of screen: `web`, `native`, `tui` or `email`. A web surface runs on several devices. |
| **View** | A look-only variation, such as a wide page or a dark scheme. Captured as a screenshot, never run. |
| **Control inventory** | What one web step's page offered and sent, recorded per device (D5). |
| **Control identity** | The page, container, role and accessible name that say two controls are the same one (D7). |
| **Full run** | An `attest exec` over the whole corpus, with no tag or path filter. |

## Context

One web app often gives a phone and a computer different experiences: other controls, other fields, other
requests. The paths can differ completely, so a suite that walks one of them passes while the other is broken.

Since 0.2.0 a persona's browser can present as `desktop` or `phone`, chosen per persona in the web executor's
config (`browser.device`, `browser.devices`). That gives a journey real devices, such as a computer handing off to
a phone.

It does not test both experiences. Each persona keeps one device for the whole suite, so each scenario walks the
one experience the config's author picked.

| What suites do today | What it misses |
|---|---|
| Leave personas unpinned | The guest's 1288x711 shape with no pointer or hover: neither experience |
| Pin a persona to `phone` | Every scenario with that persona runs on the phone only; the desktop path goes untested |
| Copy a scenario for a second persona pinned to the other device | Depends on someone remembering, for every new scenario |

### Prior art

| Tool | Approach | What it leaves open |
|---|---|---|
| Playwright `projects` and its device registry | The whole suite runs once per device | A skip is code (`test.skip(isMobile)`) with no reason; nothing says where devices differ |
| Chromatic modes | Each story re-renders per viewport, theme or locale | Component stories, not journeys |
| Percy widths | One DOM snapshot re-rendered at several widths | The other device's controls are never pressed; script that reads the device never re-runs |

**The observation these leave out:** tools compare devices by pixels, and layouts differ by design. What breaks a
journey is a control, field or request that some device lacks, and those compare cleanly as data.

## Decision

### Every scenario runs on every listed profile (D1 to D3)

- **D1. A project lists the profiles its suite runs on,** in `browser.runOn`. Profiles stay the built-ins: this
  ADR adds no raw viewport. Without `runOn`, `device` and `devices` behave exactly as they do now.
- **D2. Every web scenario runs once per listed profile.** The compiler expands it into one scenario instance per
  profile, as it does an outline row. A persona pinned in `browser.devices` keeps its device in every instance.
- **D3. A scenario skips a profile only through a declared limit with a reason.** `attest compile --strict` fails
  an undeclared device tag or an empty reason. Registering `runOn` beside `device` is refused.

```ts
app.registerExecutor(webExecutor, {
  browser: {
    runOn: ["desktop", "phone"], // every web scenario, once per profile
    devices: { riley: "phone" }, // a pinned persona keeps its device in every instance
    limits: {
      "desktop-only": { runOn: ["desktop"], reason: "Operators work at a desk" },
    },
  },
});
```

```gherkin
Scenario: The owner deletes the list       # runs on desktop AND phone; nothing to write

@desktop-only
Scenario: The operator exports a report    # the limit's reason is in the app file
```

A scenario is a web scenario when any of its steps calls the `web` surface.

### Drivers choose the path (D4)

- **D4. A verb sees its device, and a per-device verb never falls back.** `ctx.device` carries the profile name. A
  verb is a function (one path for every device) or an object keyed by profile name.
- **A missing key fails the step** with `attest.device.no-path`. A desktop path that happens to pass on a phone
  would hide the phone's own path.

```ts
import type { VerbContext } from "@sageox/attest";

export const verbs = {
  // the same controls on every device: one path
  async openList(ctx: VerbContext) { /* … */ },
  // a menu on a desktop, a bottom sheet on a phone
  deleteList: {
    async desktop(ctx: VerbContext) { /* open the ⋯ menu, press Delete */ },
    async phone(ctx: VerbContext) { /* open the ⋯ sheet, press Delete */ },
  },
};
```

### The report shows where devices split (D5 to D7)

- **D5. Every web step records a control inventory per device:** what the page offered and sent. It is an additive
  journal event (ADR-007) and passes through the existing redaction before it is written.
- **D6. The report compares devices step by step.** Each device runs the same step text, so steps align. A scenario
  is `uniform`, or it `splits at step N` with the difference named.
- **D7. A control that some device lacks must be used on every device that shows it.** Otherwise a full run fails
  with `attest.device.uncovered-control`, naming the device. A filtered run reports it but does not fail.

| A control inventory holds | Never |
|---|---|
| Controls you can see and use, each with its control identity | Field values or request body values |
| Fields: name, type, required, input mode | Text beyond accessible names |
| What the step sent: form action and method, request method and path, field and body key names | Position, size or wrapping (screenshots cover those) |

| The comparison finds | The report says |
|---|---|
| The same inventory at every step | `uniform`: one verb path serves every device, and every device still runs |
| A difference from step N | `splits at step N`: the phone has the `Reason` field, the desktop does not |
| A control some device lacks, never used on a device that shows it | `uncovered-control`, naming the control, the device and the step that first showed it |

<details>
<summary>How a control is matched, and how a project adopts the gate</summary>

**A control's identity** is its page, its container, its role and its accessible name. The page is the URL path
without query or fragment, with id-like segments templated as `:id`, exactly as the run map templates routes
(`/lists/:id`, `team_:id`).

**Data an instance seeds for itself is folded before comparing.** A suite that gives each instance its own namespace
shows `/namespaces/store-6d6700` on one device and `/namespaces/store-713a5e` on another. A path segment only one
instance shows becomes `:id` when it lines up one-to-one with another instance's own segment at the same step and
both read as one id (`store-` and a suffix of equal length), so `/settings` and `/profile` stay two pages.

A control name only one instance shows folds too, when it is one of those segments or looks like an id (a run's UUID
as link text); a bare number such as a page link stays. Rows that fold into one identity are ambiguous, and a use
covers a folded control when it matches one of the identities that folded into it. Instances that share their data
fold nothing.

**The container** is the nearest of: a form, by its action path; a named `dialog` or `alertdialog`; a `menu`,
`menubar` or `listbox`; the nearest landmark, by its role and name; else none.

**Page chrome is shared:** a control inside `banner`, `navigation` or `contentinfo` belongs to every page. D6 lists
chrome differences apart and never splits a scenario on them; D7 still gates chrome, so a phone menu must be opened
once somewhere in the run.

**A use counts only for the same identity:** an action's target must have that identity when it acts. A `Save`
pressed on `/settings` never covers a phone-only `Save` on `/profile`.

**Two controls with one identity on one page** are reported as ambiguous, and neither counts as used. The gate errs
toward reporting a gap, never toward missing one.

**A control differs** when at least one other device lacks it at the same step. With three profiles, a field on the
phone and a tablet but not the desktop must be used on the phone and on the tablet.

**Only a full run can judge,** since coverage spans the whole corpus. A run is judged when it has no scope
operands, `--tag`, `--scenario`, `--rerun` or non-default `--suite`, is not a dry run, uses a real browser, and every
scenario instance passed. Any other run reports what it found as warnings and never fails on it.

**A failed gate fails the run:** a judged run that would pass becomes `failed` (exit 4).

**Adoption:** a project's first full run may find many gaps. A checked-in baseline of known gaps is part of the
corpus. A new gap fails the run. An entry the run no longer finds also fails it (`attest.device.baseline-stale`), so
a fixed gap leaves the file. `attest baseline` writes every gap only when no file exists; after that it can only
shrink it.

</details>

### Look-only views and journeys across devices (D8, D9)

- **D8. A view changes only how a page looks: it is captured, never run.** Views are built in, as profiles are.
- **Once per distinct screen in a session,** the web executor re-captures the screenshot under each view (a wide
  page, a dark scheme), then restores the profile. On a phone, `wide` means landscape.
- **D9. One persona can use two devices in one scenario.** A step that names a persona's other device ("on Sam's
  phone") gets that persona a second session with that profile and its own cookies.
- **A scenario that names devices pins them** and is not expanded. Today `browser.devices` gives a persona one
  device for the whole suite.

<details>
<summary>Which device a D9 persona starts on, and how its run is exported</summary>

- **Home device:** the persona's pin, else `browser.device`, else the first of `runOn`.
- **Export:** one outcome per device the instance used, each with the scenario's verdict; the failure sits on the
  device whose step failed.

</details>

**The rule between D2 and D8:** a variation that changes *how you use the page* is a profile and gets its own run.
A variation that only changes *how it looks* is a view and gets a screenshot.

### A device is part of a published result (D10)

- **D10. The export names each outcome's device.** With `runOn`, a `run.json` outcome carries `instance.device`, and
  each `screens.json` capture and step carries `device`. Outcome identity is the instance plus its device.
- **Without `runOn`, nothing changes:** the export stays byte-identical, unless one instance used two devices
  (D9), which writes devices the same way.
- **One run, one device extension or many devices, never both.** A run with per-outcome devices omits the
  `attest.device` run extension, which names one device for a whole run.
- **Viewers keep devices apart.** A page holds one screen group per device, a journey is one instance on one device,
  and baselines compare like with like.

## Consequences

### Positive

- **Write once, run everywhere:** no one has to remember to cover the phone. A new scenario gets every profile.
- **Built on 0.2.0's profiles:** no new device shapes and no raw viewport, so a profile's facts still agree.
- **The divergence is a finding,** not a guess: the report names the step where the experiences split.
- **A phone-only field that nothing tests fails the run** instead of shipping untested.
- **Journeys across devices are real:** two browsers, one person, separate cookies.

### Negative

- **A run costs N times the sessions** and more wall-clock time. Sessions are independent, so they run in parallel
  within the existing capacity limits.
- **Emulation is Chromium.** The Safari engine, real keyboards and OS share sheets stay untested until a real-device
  executor package (ADR-008) satisfies the same profile.
- **Every web step writes an inventory,** which adds to evidence volume. It is stored in the journal and beside the
  evidence, under fixed caps per step.
- **Drivers grow per-device paths** where the product differs. That is the honest cost of a product that differs.
- **Identity is a heuristic:** a page whose ids don't look like ids, or a name built from scenario data, reads as a
  different control. That reports a false gap, never hides a real one.

### Constraints

- With `runOn` set, a web scenario MUST run on every listed profile unless a declared limit with a non-empty reason
  limits it.
- A persona pinned in `browser.devices` MUST keep its device in every instance. `runOn` and `device` MUST NOT both
  be set.
- A per-device verb MUST NOT run another device's path when its own key is missing.
- A use MUST count only for a control with the same identity; controls sharing an identity on one page MUST count
  as unused.
- An inventory MUST NOT hold field values or body values, and MUST pass through the run's redaction first.
- New journal events and report fields MUST be additive, so readers of today's documents keep working.
- A run that is not judged MUST NOT fail on `uncovered-control` or `baseline-stale`.

## Alternatives Considered

| Alternative | Why not |
|---|---|
| Keep one device per persona (0.2.0 as is) | Covers journeys between people's devices, but each scenario still walks one experience |
| Opt-in device tags (`@phone`) | Coverage depends on someone remembering; that is the failure this ADR exists to remove |
| One run, each step re-rendered at every width (Percy-style) | Shows every page at every size but never presses the other device's controls, and pages a server picks by user agent never change. Kept as D8 for look-only variations |
| Comparing devices by pixel diff | Layouts differ by design, so every page would differ; inventories compare cleanly |
| Usage matched by role and name alone | A `Save` on one page would cover a different `Save` on another, so the gate would miss real gaps |
| Running each device only on some runs | A phone regression could hide for days; the gaps move between runs |

## References

- [Choose the device a persona's browser presents as](../guides/web-actions.md#choose-the-device-a-personas-browser-presents-as) (0.2.0)
- Playwright, [Projects](https://playwright.dev/docs/test-projects) and [Emulation](https://playwright.dev/docs/emulation)
- Chromatic, [Modes](https://www.chromatic.com/docs/modes/)
