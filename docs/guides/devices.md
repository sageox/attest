# Devices

Run every web scenario on each device you ship to. Attest compares what each device shows and fails a run that hides a control from one device without a test for it.

```mermaid
flowchart LR
  A[runOn: desktop, phone] --> B[One instance per device]
  B --> C[Compare each step]
  C --> D{Control missing on a device?}
  D -->|used by a step there| E[Covered]
  D -->|never used| F[Uncovered: gate fails]
```

## Turn it on

Declare the devices once in the web executor's config:

```ts
browser: { runOn: ["desktop", "phone"] }
```

Each scenario then runs once per device. Ids gain a `-d-<device>` suffix.

## What the comparison reports

For each scenario, `attest exec` compares the controls each device showed, step by step.

| Verdict | Meaning |
|---|---|
| `uniform` | Every compared step showed the same controls |
| `splits` | Devices differ at a step. The first such step is where it splits |
| `incomparable` | No step passed on every device, so nothing was compared |

- **Chrome never splits.** Banner, navigation and footer controls are listed apart.
- **Only passed steps compare.** A failure marks the rest `partial`, as does a step whose offered controls were cut or never read.

<details>
<summary>How a control is identified</summary>

A control is its page, container, role and name, matched exactly and case-sensitively. Id-like path segments read as `:id`. Lists are capped at 20 steps and 32 controls per step.

</details>

## The uncovered-control gate

A control is uncovered when one device shows it, another lacks it at the same step, and no step on the device that has it ever uses it.

- **Why:** a phone menu can hide Delete. If nothing taps it there, that path is untested.
- **Chrome counts.** The gate still checks banner and navigation controls.
- **Failing it** turns a passed run into failed and exits 4.

| Code | Severity | Meaning |
|---|---|---|
| `attest.device.no-path` | error | No device could reach a step's control |
| `attest.device.uncovered-control` | error | A gap with no test on that device |
| `attest.device.baseline-stale` | error | A baseline entry no longer found |

### When the gate runs

Only a full run is judged. Otherwise `exec` warns and says why.

| Reason | Cause |
|---|---|
| `filtered` | `--tag`, `--scenario`, `--rerun` or `--suite` narrowed the run |
| `dry-run` | `--dry-run` |
| `simulated` | No real browser ran |
| `scenarios-not-passed` | A scenario failed first |

## Baseline: accept today's gaps

Adopt an existing app's gaps, then only fix them.

```bash
npx --no-install attest exec
npx --no-install attest baseline
```

- **Written to** `<acceptanceRoot>/uncovered-controls.baseline.json`. Commit it.
- **Listed gaps pass.** The gate stays green while they remain.
- **It only shrinks.** Fix a gap and the next `baseline` drops it.
- **A fixed gap still listed** fails as `baseline-stale` until you rerun `baseline`.

<details>
<summary>File format and limits</summary>

Canonical JSON, sorted by device order, then page, container, role and name. A hand-edited or unsorted file exits 2. The gate lists at most 500 gaps; a run with more could drop entries from the baseline.

</details>

## In the report

- **Run page:** a Devices card with counts, splits and the gate verdict.
- **Each scenario:** a chip linking to the step where devices split.
- **That step:** a list of the controls that differ.

A split shows amber, never red. The gate verdict carries the failure.

## One persona on two devices (journeys)

End a step with `on <Persona>'s <device>` to run that step on another device:

    When Sam opens the link on Sam's phone

`on his|her|their <device>` works too. The phrase is removed before the step
is matched to an alias, so aliases are written without it. It is only
recognized when the last word is a built-in device (`desktop`, `laptop`,
`desktop-large`, `phone`).

| Rule | Behavior |
|---|---|
| Whose device | Only the step's own actor. `Riley ... on Sam's phone` is a compile error |
| Carry-over | A persona stays on the last device it named. Before its first phrase it is on its home device: `browser.devices` pin, else `browser.device`, else `runOn[0]`, else none declared (the browser presents as `desktop`) |
| A pin | A device named in a step wins over the persona's pin |
| Expansion | A scenario with a device phrase runs once, never per `runOn` device. `--strict` rejects a named device outside the scenario's limit tags |
| Sessions | One browser per (persona, device): its own cookies and its own `ctx.device` |
| Evidence | `<run>/scenarios/<instance>/sam@desktop/` and `sam@phone/`. A persona on one device keeps its plain folder |
| Journal and report | `session-ready`, `step-started` and pulled refs carry `device` and `seat` |
| Export | One outcome per device used, each with `instance.device` and the scenario's verdict. The failed step's device carries the error; the others say `scenario failed on <device>`. Such a run never writes `attest.device` |
| Comparison | A journey is one instance, so it is not compared across devices. Its control uses still count as used for the uncovered-control gate |
