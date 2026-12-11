# First run: test a product with Attest

Open this when someone pastes the prompt below, or asks you to "set up Attest" or
"test my product with Attest", in a repo that has no Attest project yet.

> Test this product the way our customers use it with Attest. Run `npx @sageox/attest init`, then follow the attest skill's onboarding. Never touch production. Ask me before publishing or filing issues.

The person is usually a founder or a lead who wants their core journeys tested today.
Ask once, then work alone. Stop only before something leaves this machine.

Asked for a **quick taste** instead: one set of scenarios for the last big UI change?
Skip to [Quick taste](#quick-taste).

## The run at a glance

| Step | What you do | Stop for the founder? |
|---|---|---|
| 1. Set up | Scaffold Attest; check `ox` and sign-in | Only if something is missing |
| 2. Ask | Five answers on one screen, pre-filled | Yes, once |
| 3. Plan | Read the product; write an all-`@wip` catalog; show it | No |
| 4. Run | Wire scenarios one at a time; run them in the sandbox | No |
| 5. Publish | Export the run; `ox attest publish` | Yes: ask first |
| 6. File issues | Draft the findings, grouped by journey | Yes: approve the list |
| 7. Hand back | What to look at first, what changed, one fix prompt | No |

## Ground rules

- **Never production.** Test a dev server on this machine, or a test or staging URL
  the founder names as non-production. Refuse anything else (see
  [Refuse production](#refuse-production)).
- **Nothing leaves this machine unasked.** Publishing a run and filing issues each
  wait for a yes.
- **Never change the product to make a test pass.** A red scenario on working wiring
  is a finding. Report it; don't fix it during onboarding.
- **Synthetic people only.** Personas get invented names and emails, never real
  customers or teammates.
- **Local runs need no account.** A SageOx account is needed only to publish. Say so
  plainly, and offer to continue local-only.

## 1. Set up

If `tests/bdd/attest.server.ts` does not exist yet, scaffold it from the repo root:

```bash
npx --yes @sageox/attest init
```

Then do what init printed, in order:

- **Install the package.** Init never edits an existing `package.json`, so add
  `@sageox/attest` with the repo's own package manager, as its output says.
- **Install the sandbox once per machine.** Run the Shuru install line and
  `node_modules/@sageox/attest/scripts/attest-base/build.sh`, exactly as init printed
  them for this host.
- **Unsupported host?** Init says so instead. Go to
  [Hosts that can't run scenarios](#hosts-that-cant-run-scenarios).

A project that already has `attest.server.ts` skips init: init refuses to overwrite it.

### SageOx, for publishing

Check without changing anything: `command -v ox`, then `ox status --json` and read
`.auth.authenticated`, `.project.initialized` and `.project.team_name`.

| Missing | The fix | Who |
|---|---|---|
| `ox` | `npx @sageox/ox@latest install --skip-login` | You |
| Sign-in | `ox login`, which asks them to approve this machine in a browser | The founder, in their own terminal |
| Repo on a team | `ox init`, with `--team <name>` when `ox team list` shows more than one | You |

- **`ox init` changes the repo:** a `.sageox/` folder, agent hooks, a line in
  `AGENTS.md` or `CLAUDE.md`, all staged in git. Say so.
- **Don't stop here.** Put anything missing at the top of the step 2 screen, so the
  founder handles it all in one reply. Local-only? Skip this table.

## 2. Ask once: five answers on one screen

Find every answer yourself first. Then show all five on one screen, pre-filled, each
with where you found it. The founder confirms or edits once. Never ask one at a time.

| # | Question | Look here first |
|---|---|---|
| 1 | Product repos | `git remote -v`, workspace config, repos the README names |
| 2 | Journeys that must never break | README, docs, onboarding copy, pricing page |
| 3 | Where the tests run | `dev` and `start` scripts, README setup, compose files |
| 4 | Test accounts and data | Seed scripts, fixtures, `.env.example`; what is off-limits |
| 5 | Where findings go, and how fixes land | Issues enabled, a Linear link or connection, `CONTRIBUTING.md`, the PR template |

`gh repo view --json nameWithOwner,visibility,hasIssuesEnabled,defaultBranchRef`
answers most of 1 and 5.

```text
Five answers. I filled in what I found; fix anything wrong.

  Setup  To publish, sign in to SageOx: run `ox login` in your terminal

  1  Product repos      acme/web, acme/api                  git remotes
  2  Must never break   Send an invoice and get paid        README
  3  Tests run against  Local dev server: pnpm dev, :3000   package.json
                        plain HTTP, so sessions get open network access
  4  Test data          Seed user from scripts/seed.ts      scripts/
                        Off-limits: real payments, email    guess
  5  Findings go to     GitHub Issues on acme/web           git remote
                        Fixes: a PR to main, one review     CONTRIBUTING.md

Reply "looks right", or a number and the new answer.
```

### Rules for the screen

- **Answer 3 is the production gate.** Prefer a local dev server. Accept a remote URL
  only when the founder names it as test or staging.
- **Say what plain HTTP costs.** The session allowlist covers HTTPS only, so a
  plain-HTTP target needs `allowAllHosts: true`, which opens the session's network
  ([FAQ](https://github.com/sageox/attest/blob/main/docs/guides/faq.md#how-do-i-test-my-local-dev-server)).
- **Not sure of one?** Fill in your best guess and mark it "guess". Don't add a
  sixth question.

### Refuse production

Treat a target as production when it is the product's public site or app (the README,
`homepage` in `package.json`, marketing links), when the founder calls it live, or when
its environment holds live payment keys or a production database URL.

Then say this, and wait:

> I won't point tests at `<url>`: it looks like production. Give me a command that
> starts it locally, or a test or staging URL.

Never fall back to it silently, and never run "just one" scenario against it.

## 3. Plan the tests

### Read the product

Read before you write, in the order [scenarios.md](scenarios.md) gives. Code comes
last, and only to find where things are. Run these readers in parallel if you can,
each returning a short list:

| Reader | Returns |
|---|---|
| Screens and routes | What a person can reach, grouped into areas |
| Docs and README | What the product promises, in its own words |
| Issues from the last 120 days | What broke, and what broke twice |
| Release notes or the changelog | What the team announced |

For issues: `gh issue list --state all --limit 200 --search "created:>YYYY-MM-DD"`.

### Write the catalog

Follow [scenarios.md](scenarios.md):

- **5 to 10 `@critical` journeys,** starting from the founder's answer 2.
- **Breadth capped** at about 6 scenarios per area.
- **Every scenario tagged `@wip`,** one `.feature` per area under the `features` glob
  of `attest.server.ts`.
- **One action per scenario, setup seeded, personas synthetic.**

Show the plan: the totals, the critical journeys by name, breadth per area, and one
scenario in full. Then start wiring. While everything is `@wip`, a change costs nothing.

## 4. Run

Wire one scenario at a time, critical first (scenarios.md, step 7):

1. Remove its `@wip`. Wire personas, step definitions and drivers per
   [compile.md](compile.md) and [drivers.md](drivers.md). Prefer deterministic web
   actions, so no model key is needed.
2. Compile strictly, then run that scenario alone (commands below).
3. Read the verdict per [review.md](review.md), and act on it with the table below.

```bash
npx --no-install attest compile --strict --app tests/bdd
npx --no-install attest exec --app tests/bdd --scenario "<exact scenario name>"
```

| Verdict | It means | Do |
|---|---|---|
| Passed | The journey works | Prove it can fail (scenarios.md, step 6), then wire the next |
| Failed, wiring | A selector, seed or assertion of yours is wrong | Fix the wiring; rerun |
| Failed, product | The product did the wrong thing | It's a finding. Keep the scenario and the product as they are |
| Unknown, or exit 2 | No verdict | Fix the cause per [exec.md](exec.md); rerun |

### While you wire

- **Never tag a red scenario `@wip` to get green.** A finding stays red, in the run.
- **Let Attest start the app.** `systemUnderTest` runs the dev server for each `exec`
  ([how](https://github.com/sageox/attest/blob/main/docs/guides/cli.md#starting-the-system-under-test)).
- **Credentials travel by name.** A test password goes through `session.secretNames`
  and the backend's secret binding, never into a feature file or `personas.md`.
- **Know when to stop.** Wire every critical journey, then breadth by rank. Whatever is
  still `@wip` is "not built yet" in your summary.

### The run you publish

When wiring is done, run every wired scenario in one unfiltered run. Its run id is the
one you publish, and exit 4 is expected when there are findings.

```bash
npx --no-install attest compile --strict --app tests/bdd
npx --no-install attest exec --app tests/bdd --report
```

## 5. Publish

Freeze the run, look at it, then ask.

```bash
npx --no-install attest export <run-id> --app tests/bdd --out tests/bdd/.attest/exports/<run-id>
```

1. **Review the export** with the
   [pre-sharing checklist](https://github.com/sageox/attest/blob/main/docs/guides/redaction.md#before-you-share-a-run).
   Screenshots show the real page pixels and are never masked.
2. **Ask, with the facts:** the team it goes to, the totals, that the screenshots hold
   test data only, and who can read it.
3. **Who can read it:** the team's members. On a team that is public to everyone,
   anyone can read the runs of its public repos.

### After the yes

Publish from inside the repo:

```bash
ox attest publish \
  --from tests/bdd/.attest/exports/<run-id> \
  --out tests/bdd/.attest/publications/<run-id> \
  --json
```

- **Give the founder `url`** from the JSON: that is the run link.
- **Interrupted?** Run it again with the same `--out`; the journal there resumes it.
- **Publish reports Attest is off for the team?** A team owner or admin runs
  `ox team preview attest on`. Then run the same command again.
- **Only the frozen export.** Never point `--from` anywhere else, and never rebuild a
  report from the checkout.

Local-only: skip this step and open the report with
`npx --no-install attest report --app tests/bdd`.

## 6. File issues

Draft one issue per finding, grouped by journey, critical first. Search the tracker
first (`gh issue list --search "<key words>"`): a finding that matches an open issue
becomes a comment on it. Show the list, then wait.

```text
6 findings. File them in GitHub Issues for acme/web?

  Finding                               Journey     Issue
  Export totals off by one cent         critical    new
  Export link 404s after cancel         critical    new
  Report filters reset on reload        breadth     matches #412

Reply "file them", pick by number, or "skip".
```

### What each issue holds

- The customer's goal, in the product's own words.
- The scenario's steps, the step that failed, and its first error line.
- The run link and the scenario name, or "local run, not published".
- The rerun command: `npx --no-install attest exec --app tests/bdd --scenario "<name>"`.

### Filing what was approved

| Tracker | How |
|---|---|
| GitHub | `gh issue create --repo <owner/repo> --title "<title>" --body-file <file>`. A match: `gh issue comment <number> --body-file <file>` |
| Linear | The founder's Linear connection, if this session has one |
| Neither | A paste-ready Markdown list in your reply |

- **Labels:** add `--label` only with a label `gh label list` shows.
- **Public repo, public issues.** Leave out screenshots, secrets and any data the
  scenario text doesn't already show. The run link keeps the evidence behind the
  team's own access.

## 7. Hand back the fix prompt

Write `tests/bdd/.attest/fix-findings.md`: one entry per filed finding, with its issue
link, scenario name, feature file, failed step, run link and rerun command. `.attest/`
is git-ignored, so it stays on this machine.

Then hand back one prompt, filled in with how this repo lands changes:

```text
Fix the Attest findings in tests/bdd/.attest/fix-findings.md, one at a time.
For each: run its scenario with
  npx --no-install attest exec --app tests/bdd --scenario "<name>"
and watch it fail. Fix the product, never the scenario. Rerun until it passes,
then run its whole feature once, unfiltered, to check nothing else broke.
Open one PR per finding against <default branch>, link the issue and the run,
and follow <CONTRIBUTING.md and the PR template>.
If a scenario itself looks wrong, say so on its issue and stop.
```

### End with the hand-back

The founder reads this, not the log. Lead with what they can now see, then what
changed. One line each:

1. **Look at this first.** The run link, and one screen in the run they have likely
   never seen: an email a customer gets, the page after a bad input, a first-day empty
   state, or the other person's side of a handoff. Name its journey and step.
2. **What changed in this repo.** Every file you added or changed: the Attest
   scaffold, the `.feature` files and wiring you wrote, and anything outside
   `tests/bdd/` with why.
3. **Where the tests live.** The `.feature` files, one per area, and the command that
   runs them again: `npx --no-install attest exec --app tests/bdd`.
4. **What was filed, and what is still `@wip`.**
5. **Where to go deeper.** Running the suite on every PR
   ([Run Attest in CI](https://github.com/sageox/attest/blob/main/docs/guides/ci.md)),
   and the guides at [sageox.ai/docs/attest](https://sageox.ai/docs/attest).

## Quick taste

The fast path: one set of scenarios for the last big UI change, run green in a real
browser, in one sitting. Open this when someone pastes the prompt below or asks for "a
quick taste" of Attest.

> Try Attest on the last big UI change in this repo. Run `npx @sageox/attest init`, then follow the attest skill's quick taste: one set of scenarios for that change, run in a real browser. Never touch production.

The [ground rules](#ground-rules) still hold. No five-question screen. No publishing and
no issues unless the person asks.

1. **Set up.** Do [step 1](#1-set-up) up to "SageOx, for publishing", and stop there:
   a local run needs no account.
2. **Find the change.** The most recent major user-facing change: the open diff if
   there is one, else recent commits (`git log --stat -20`). Pick something a customer
   sees, a new screen or a changed flow, never a refactor or a dependency bump. Name
   it in one line.
3. **Write one feature file.** 3 to 6 small scenarios for that change, per
   [scenarios.md](scenarios.md): one action each, setup seeded, synthetic personas, a
   `Then` that names what changed for the customer. Put it under the `features` glob
   of `attest.server.ts`.
4. **Reach the app.** Inside the sandbox, `localhost` is the VM itself
   ([FAQ](https://github.com/sageox/attest/blob/main/docs/guides/faq.md#how-do-i-test-my-local-dev-server)):
   - **Local dev server:** bind it to `0.0.0.0` (`vite --host`,
     `next dev -H 0.0.0.0`). The scaffold points `baseUrl` at this machine's LAN IP
     on port 3000. Plain HTTP needs `allowAllHosts: true` in place of `allowHosts`,
     which opens the session's network: say so.
   - **Test or staging URL:** export `APP_URL=https://…`, only for a URL the person
     names as non-production ([Refuse production](#refuse-production)).
   - **Let Attest start it** with `systemUnderTest`
     ([how](https://github.com/sageox/attest/blob/main/docs/guides/cli.md#starting-the-system-under-test)).
5. **Wire and run green.** Prefer deterministic web actions, so no model key is
   needed ([drivers.md](drivers.md)). Compile strictly, run the one file, and act on
   each verdict with the table in [step 4](#4-run):

   ```bash
   npx --no-install attest compile --strict --app tests/bdd
   npx --no-install attest exec --app tests/bdd <file>.feature --report
   ```

   Prove at least one scenario can fail (scenarios.md, step 6). A product failure is a
   finding: keep it red and say so, never change the product to pass.
6. **Open the report.** `--report` opens it when the run ends; later,
   `npx --no-install attest report --app tests/bdd`.
7. **Hand back, then offer the full onboarding.** End with four lines: what passed and
   any finding; one screen in the report worth opening first, the way
   [the full hand-back](#end-with-the-hand-back) picks it; the feature file you wrote
   and how to rerun it; and the offer: "Want the full suite? I'll ask five questions
   on one screen, then plan and run your critical journeys." On a yes, pick up at
   [SageOx, for publishing](#sageox-for-publishing) and carry on from there.

## Hosts that can't run scenarios

Scenarios run on Apple Silicon macOS, or on ARM64 or x86-64 Linux with `/dev/kvm`.
Intel Macs, Windows and Linux without KVM can write and compile, not run
([Platforms](https://github.com/sageox/attest/blob/main/docs/guides/platforms.md)).

On those hosts, init registers no session backend and says why. Do steps 1 to 3,
compile with `--strict`, then say:

> This machine can't run Attest's sandbox, so I wrote and compiled your tests but
> can't run them here. Run them on an Apple Silicon Mac, a Linux machine with
> /dev/kvm, or in CI on a KVM runner.

A Linux user who can't open `/dev/kvm` yet is a different case: init and exec print the
group fix. That step needs `sudo`, so it is the founder's to run.
