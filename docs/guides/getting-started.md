# Getting started

Write five plain-English scenarios for a small JavaScript scorekeeper, ask your coding agent to wire them up in Chromium, inspect the screenshots, and prove the suite catches a real bug.

| You write | Your agent wires | Attest proves |
|---|---|---|
| 5 Gherkin scenarios | Step definitions + browser clicks and checks | Pass/fail verdicts + Chromium screenshots |

> **Just want to read the finished code?** Every file from this tutorial is checked into [`examples/scorekeeper/`](../../examples/scorekeeper/).

## Before you start

- **Time:** ~10 minutes (plus ~2 minutes the first time you build the sandbox image)
- **Requirements:** Node.js 22.15+, Apple Silicon macOS, or ARM64 or x86-64 Linux with `/dev/kvm` ([other platforms](platforms.md)), and a coding agent (Claude Code, Codex, or similar)
- **Not required:** No LLM API key, no web server, and no hosted account (publishing to SageOx is optional at the end)

## 1. Create the project and the scorekeeper app

Scaffold a new Attest project in a fresh folder:

```bash
npx --yes @sageox/attest init scorekeeper
cd scorekeeper
npm install
```

`attest init` installs `@sageox/attest` and copies the Attest agent skill into `.claude/skills/attest/` and `.agents/skills/attest/` so your coding agent already knows how Attest works.

If this is your first time running Attest on this machine, install Shuru (the microVM sandbox) and build the Chromium session image once:

```bash
# Apple Silicon macOS:
brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru
# ARM64 or x86-64 Linux with /dev/kvm (instead of Homebrew):
# curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh

node_modules/@sageox/attest/scripts/attest-base/build.sh
```

Now create the two-file scorekeeper app under `app/`. No bundler or web server is needed.

<details>
<summary><code>app/index.html</code> (create this file)</summary>

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Scorekeeper</title>
    <script defer src="scorekeeper.js"></script>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem; background: #f4f5eb; color: #193e36; font-family: system-ui, sans-serif; }
      main { width: min(100%, 28rem); padding: 2.25rem; border: 1px solid #b5c5b1; border-radius: 1rem; background: #fffef6; }
      h1 { margin: 0; font-size: 2rem; letter-spacing: -0.04em; }
      .display { display: grid; justify-items: center; gap: 0.25rem; margin: 1.75rem 0 1.25rem; padding: 1.25rem; border-radius: 0.5rem; background: #163d35; color: #e6ffab; }
      label { font-size: 0.875rem; }
      output { font: 700 6rem/1.1 ui-monospace, monospace; }
      .controls { display: flex; flex-wrap: wrap; gap: 0.5rem; }
      button { font: inherit; cursor: pointer; border: 1px solid #69887a; border-radius: 0.4rem; background: transparent; color: inherit; padding: 0.75rem; }
      button:hover { background: #e7edda; }
      button:focus-visible { outline: 3px solid #2479a3; outline-offset: 2px; }
      #add { background: #194f43; color: white; }
      #reset { margin-inline-start: auto; }
    </style>
  </head>
  <body>
    <main>
      <h1>Scorekeeper</h1>
      <div class="display">
        <label for="score">Current score</label>
        <output id="score">0</output>
      </div>
      <div class="controls">
        <button id="add" type="button">Add point</button>
        <button id="remove" type="button">Remove point</button>
        <button id="reset" type="button">Reset</button>
      </div>
    </main>
  </body>
</html>
```

</details>

Create `app/scorekeeper.js`:

```js
const score = document.querySelector("#score");

document.querySelector("#add").addEventListener("click", () => {
  score.value = String(Number(score.value) + 1);
});

document.querySelector("#remove").addEventListener("click", () => {
  score.value = String(Math.max(0, Number(score.value) - 1));
});

document.querySelector("#reset").addEventListener("click", () => {
  score.value = "0";
});
```

Open `app/index.html` in your browser and try it: add two points, remove one, then reset. You should see **0 → 1 → 2 → 1 → 0**.

## 2. Describe the behavior in Gherkin

Create `tests/scorekeeper/bdd/acceptance/features/scorekeeper.feature`. Notice there are no CSS selectors or browser commands here—just plain-English behavior a teammate can review:

```gherkin
Feature: Keeping score

  Scenario: A new game starts at zero
    Given Sam opens the scorekeeper
    Then Sam sees a score of 0

  Scenario: Add a point
    Given Sam opens the scorekeeper
    When Sam adds a point
    Then Sam sees a score of 1

  Scenario: Add two points in succession
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam adds a point
    Then Sam sees a score of 2

  Scenario: Remove a point from the score
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam adds a point
    And Sam removes a point
    Then Sam sees a score of 1

  Scenario: Reset a game after scoring
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam resets the game
    Then Sam sees a score of 0
```

Each scenario follows **Given** (starting state) → **When** (user action) → **Then** (visible result), with **And** continuing a step of the same kind. ([Gherkin reference](https://cucumber.io/docs/gherkin/reference/))

## 3. Ask your coding agent to wire up the tests

Open `scorekeeper/` in your coding agent and paste this prompt:

```text
Use the installed Attest skill to create and run a web test suite in tests/scorekeeper/bdd for app/index.html and app/scorekeeper.js that satisfies tests/scorekeeper/bdd/acceptance/features/scorekeeper.feature.
```

Because `attest init` already installed the Attest skill, your agent knows how to stage the static app files into the sandbox, wire deterministic browser clicks and DOM checks with no model calls, compile strictly, and run all five scenarios in Chromium.

*(Not using a coding agent? Copy the finished suite from [`examples/scorekeeper/`](../../examples/scorekeeper/) into `tests/scorekeeper/bdd/` and run the commands below. The example brings its own copy of the app and tests that copy, so in step 5 edit `tests/scorekeeper/bdd/app/scorekeeper.js`.)*

You can re-run the suite yourself at any time:

```bash
npx --no-install attest compile --strict --app tests/scorekeeper/bdd
npx --no-install attest exec --app tests/scorekeeper/bdd
```

```text
scenarios: 5 selected, 0 excluded (0 by tag, 0 unmatched)
run run_…: passed
report …/tests/scorekeeper/bdd/.attest/runs/run_…/run-report.json
```

## 4. Inspect the browser screenshots

Open the latest run's static HTML report in your browser—no run ID needed:

```bash
npx --no-install attest report --app tests/scorekeeper/bdd
```

Click **Add two points in succession**:
1. Expand the second **When Sam adds a point** step → open **Sub-actions** to see the Chromium click and its screenshot showing **2**.
2. Expand **Then Sam sees a score of 2** to see its screenshot (with `#score` outlined when the driver sets `highlight: "#score"`) and the check that passed.

Every report is plain, offline HTML plus PNGs under `tests/scorekeeper/bdd/.attest/runs/<run-id>/`:

| Path | What you'll find |
|---|---|
| `run-report.json` | Machine-readable verdicts and evidence references |
| `report/index.html` | Summary page with one row per scenario |
| `report/scenarios/` | Per-scenario pages with steps, checks, and evidence |
| `scenarios/` | Original Chromium screenshots, grouped by scenario and persona |

## 5. Break the app and watch Attest catch it

When an agent writes your test wiring, the fastest way to trust it is to see it fail on a real bug.

In `app/scorekeeper.js`, make the Add button add `2` instead of `1`:

```js
document.querySelector("#add").addEventListener("click", () => {
  score.value = String(Number(score.value) + 2);
});
```

Recompile and run the suite (`session.fixtures` hashes staged app files into the compiled manifest, so editing `app/scorekeeper.js` requires recompiling first):

```bash
npx --no-install attest compile --strict --app tests/scorekeeper/bdd
npx --no-install attest exec --app tests/scorekeeper/bdd --report
```

```text
run run_…: failed
report …/tests/scorekeeper/bdd/.attest/runs/run_…/run-report.json
```

`attest exec` exits with code **`4`** (scenario failure). Open **Add a point** in the report: the `When` click still passed, and the `Then` check failed because `#score` rendered `"2"` instead of `"1"`—backed by a Chromium screenshot visibly showing **2**.

Change `+ 2` back to `+ 1`, then recompile and re-run to confirm all 5 scenarios return to `passed` (exit `0`):

```bash
npx --no-install attest compile --strict --app tests/scorekeeper/bdd
npx --no-install attest exec --app tests/scorekeeper/bdd
```

## 6. How one step works under the hood

Now that you've seen the suite catch a real bug, trace **Then Sam sees a score of 2** through the files your agent created:

```mermaid
flowchart LR
  F["scorekeeper.feature<br/>Then Sam sees a score of 2"] --> V["verifications/displayed-score.md<br/>alias {persona} sees a score of {points}"]
  V --> D["drivers/web/scorekeeper.ts<br/>readScore() dispatches web inspect"]
  D --> B["Chromium in Shuru<br/>reads #score + captures screenshot"]
```

| Path under `tests/scorekeeper/bdd/` | What it does |
|---|---|
| `attest.server.ts` | Registers the web surface, driver folder, web executor (no model needed), Shuru sandbox, and `app/` fixtures |
| `acceptance/personas.md` | Declares `sam`, the actor named in the Gherkin steps |
| `acceptance/business-actions/*.md` | Maps the open, add, remove, and reset phrases to driver verbs |
| `acceptance/verifications/*.md` | Captures the expected score from each `Then` step and asserts it matches the rendered DOM |
| `acceptance/drivers/web/*.ts` | Holds the `#add`, `#remove`, `#reset`, and `#score` selectors and dispatches `web` actions |
| `acceptance/compiled/` | Generated plans and selection manifest; regenerate with `attest compile` after corpus edits |

Compare your agent's output with the checked-in reference in [`examples/scorekeeper/`](../../examples/scorekeeper/).

## 7. Optional: Share the run with your team on SageOx

Local HTML reports are great for debugging on your laptop. If your team uses [SageOx](https://sageox.ai) (`ox login` and `ox init` in a Git repository), you can export the run as a self-contained directory and publish it for your team to browse.

First export a **passing** run into an empty directory—replace `run_…` with the exact run ID printed by your passing `attest exec` (so you don't accidentally export the failing run from step 5):

```bash
RUN_ID='run_…'   # replace with the ID printed by your passing exec
RUN_DIR="tests/scorekeeper/bdd/.attest/runs/$RUN_ID"
EXPORT_DIR="tests/scorekeeper/bdd/.attest/exports/$RUN_ID"
PUBLISH_DIR="tests/scorekeeper/bdd/.attest/publications/$RUN_ID"

node --input-type=module -e '
  import { exportFrozenRun } from "@sageox/attest";
  await exportFrozenRun({ runDir: process.argv[1], outDir: process.argv[2] });
' "$RUN_DIR" "$EXPORT_DIR"
```

Open `$EXPORT_DIR/report/index.html` to review what you are sharing (remember screenshots show the actual page pixels and are never masked), then publish:

```bash
ox attest publish --from "$EXPORT_DIR" --out "$PUBLISH_DIR" --open
```

Follow the report URL printed by Ox and choose **View report** on any scenario row to inspect its screenshots and checks. If an upload is interrupted, repeat only the `ox attest publish` command with the same paths—Ox resumes from its journal in `$PUBLISH_DIR`. See [Exporting a run](publishing.md) for the export layout and options.

## Next: test your own web app

This guide staged static files with `session.fixtures` so you did not need a server. To point Attest at your real web app:

- **Target a URL and allowlist its host:** Remove `session.fixtures`, add your app's hostname to `session.allowHosts` in `attest.server.ts` (Shuru boots offline when `allowHosts` is empty), and set the URL with `session.baseUrl` or `--base-url https://your-app.example`.
- **Mix deterministic and model-driven steps:** Keep fast, selector-based `click`, `fill`, and `inspect` actions for stable controls, and declare a `model` on `webExecutor` only when you want `act` or `extract` to navigate dynamic UIs. See [Web actions](web-actions.md).
- **Gate CI on real evidence:** Run `attest compile --strict` followed by `attest exec` in CI; see [Use it in CI](../../README.md#use-it-in-ci).
