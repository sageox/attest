# Running Attest on a schedule in CI

**The outcome:** every night, GitHub Actions runs the whole suite on the
default branch in real Shuru microVMs, and the run appears on the
repository's SageOx Attest page with nobody starting it.

This file is the playbook: pick a runner, set up once, then copy the
workflow. Every gate in [exec.md](exec.md) applies in CI unchanged.

## 1. Pick a runner

Every scenario boots its own microVM, which needs hardware virtualization:
the Apple Virtualization framework on a Mac, or `/dev/kvm` on Linux. Pick a
runner that has it.

| Runner | Boots a session? | Notes |
|---|---|---|
| **GitHub-hosted `ubuntu-24.04` (x86-64)** (recommended) | Yes, once a udev rule opens `/dev/kvm` | Ephemeral, nothing to secure. Attest's own CI runs its real-VM suites this way |
| Self-hosted Apple Silicon Mac | Yes | Persistent: follow [section 6](#6-the-self-hosted-alternative) before you register it |
| Self-hosted ARM64 or x86-64 Linux with `/dev/kvm` | Yes | Same rules as the Mac. Shuru's Linux support is experimental upstream |
| GitHub-hosted ARM64 (`ubuntu-24.04-arm`) | No | No `/dev/kvm` |
| GitHub-hosted macOS | No | The runner is itself a VM, without nested virtualization |

**What a hosted run costs.** A fresh runner installs Shuru and builds
`attest-base` every night. Its disk is ext4, so each session boot copies a
disk image. Size `timeout-minutes` from a real run.

## 2. The three-job shape

```mermaid
flowchart LR
  R["resolve (hosted): pin commit, decide"] --> A["attest (ubuntu-24.04): run, export. No token"]
  A --> P["publish (hosted, sageox-publish env): holds SAGEOX_TOKEN"]
```

| Job | Holds | Why it is separate |
|---|---|---|
| `resolve` | A read-only `github.token` | Pins the commit, names the default branch, and decides once whether this run may publish |
| `attest` | **No** SageOx token | Runs the suite, freezes the export with `exportFrozenRun`, uploads it as an artifact. Code under test never shares a job with the publish token |
| `publish` | `SAGEOX_TOKEN`, from the `sageox-publish` environment | Only the default branch may use the environment, so the token never reaches another branch. `continue-on-error: true`: publishing never decides the verdict |

The workflow's verdict is the `attest` job's: it exits with `attest exec`'s
own code (0 passed, 2 infrastructure, 3 stale, 4 a scenario failed). A red
run is still published; showing it is the point.

The export is frozen through the SDK today; a CLI `attest export` is proposed
in [#37](https://github.com/sageox/attest/issues/37).

The export artifact can be downloaded by anyone who can read the repository,
and screenshots are never masked. Keep `retention-days` short and test with
synthetic data; see [Exporting a run](https://github.com/sageox/attest/blob/main/docs/guides/publishing.md).

## 3. Traps the workflow already handles

| Trap | What goes wrong | What the workflow does |
|---|---|---|
| Checking out a SHA leaves HEAD detached | Attest reads the branch from `git symbolic-ref`, so it records none ([#38](https://github.com/sageox/attest/issues/38)). SageOx's team Attest page counts only default-branch runs | `git checkout -q -B "$BRANCH"` right after checkout, with `BRANCH` from `github.ref_name` through `env:` |
| A narrowed run (`--tag`, `--scenario`, a feature path) | Published, a partial run reads as missing coverage | Given a `tag`, `resolve` runs without publishing and says why in the job summary. Gate any selector input you add the same way |
| A run on another branch | It is not the product's record | Runs, is not published, and the summary says why. The environment refuses the token anyway |
| `exec` exits 2 or 3 | No verdict about the product: the harness could not run, or the plans are stale | Not exported; the job summary says why |
| `/dev/kvm` is root-only on hosted runners | `attest exec` refuses: this user cannot open `/dev/kvm` | A udev rule opens it, and `udevadm settle` waits for it to apply |
| Shuru's install script installs whatever is latest | An unreviewed release runs your suite | A pinned release, checked against its sha256 |
| `${{ }}` inside a `run:` script | A dispatch input becomes shell code | Inputs reach the shell only through `env:` |
| An action pinned by tag | A tag can be moved to new code | Every `uses:` pins a full commit SHA |
| A schedule on the hour | GitHub delays or drops top-of-hour schedules under load | Cron at minute 17 |
| A new run cancels a running nightly | A half-run suite with no report | `concurrency` with `cancel-in-progress: false` |

## 4. One-time setup

1. **SageOx:** run `ox init` in the repository and commit the `.sageox`
   directory it writes. The publish step reads its `config.json`.
2. **Environment:** create `sageox-publish`, allow deployments from the
   default branch only, and add the environment secret `SAGEOX_TOKEN`.
3. **Workflow:** copy the file below to `.github/workflows/attest-nightly.yml`
   and set `ATTEST_APP` to your app directory. Keep the action pinned to a full
   `sageox/ox` commit SHA, never a tag. `ox-version` is an exact release, 0.29.0
   or later.
4. **First run:** dispatch it once from the default branch with no inputs,
   then set `timeout-minutes` to about twice what it took.

## 5. The workflow

```yaml
name: Attest nightly

on:
  schedule:
    - cron: "17 6 * * *" # off the hour: top-of-hour schedules are delayed or dropped under load
  workflow_dispatch:
    inputs:
      tag:
        description: "Run only this tag. A filtered run is not published."

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: read

env:
  ATTEST_APP: tests/bdd
  SHURU_VERSION: 0.13.0 # bump both together: the sha256 is the release asset's own digest
  SHURU_SHA256: 7971ad0536d316e03e39f24d6d2b1a506c5d5e4aef303606cdffb1969d1528ad

jobs:
  resolve:
    runs-on: ubuntu-latest
    outputs:
      sha: ${{ github.sha }}
      default: ${{ steps.decide.outputs.default }}
      publish: ${{ steps.decide.outputs.publish }}
    steps:
      - id: decide
        env:
          GH_TOKEN: ${{ github.token }}
          REPO: ${{ github.repository }}
          REF: ${{ github.ref }}
          TAG: ${{ inputs.tag }}
        # Asked of the API: the schedule event does not reliably carry the repository.
        run: |
          default=$(gh api "repos/$REPO" --jq .default_branch)
          echo "default=$default" >> "$GITHUB_OUTPUT"
          if [ "$REF" != "refs/heads/$default" ]; then reason="$REF is not the default branch"; fi
          if [ -n "$TAG" ]; then reason="a filtered run would read on SageOx as missing coverage"; fi
          if [ -n "$reason" ]; then
            echo "publish=false" >> "$GITHUB_OUTPUT"
            echo "Not published: $reason." >> "$GITHUB_STEP_SUMMARY"
          else
            echo "publish=true" >> "$GITHUB_OUTPUT"
          fi

  attest:
    needs: resolve
    runs-on: ubuntu-24.04
    timeout-minutes: 60 # about twice a healthy run; ext4 boots are slow
    outputs:
      exported: ${{ steps.upload.outcome == 'success' }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ needs.resolve.outputs.sha }}
          persist-credentials: false
      - name: Name the branch (a SHA checkout is detached, and records no branch)
        env:
          BRANCH: ${{ github.ref_name }}
        run: git checkout -q -B "$BRANCH"
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
      - run: npm ci
      - name: Open /dev/kvm to the runner user, then install a pinned Shuru and its OS image
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules
          sudo udevadm trigger --name-match=kvm
          sudo udevadm settle --timeout=30
          test -r /dev/kvm && test -w /dev/kvm
          tarball="shuru-v${SHURU_VERSION}-linux-x86_64.tar.gz"
          curl -fsSL -o "$RUNNER_TEMP/$tarball" "https://github.com/superhq-ai/shuru/releases/download/v${SHURU_VERSION}/$tarball"
          echo "${SHURU_SHA256}  $RUNNER_TEMP/$tarball" | sha256sum -c -
          mkdir -p "$HOME/.local/bin"
          tar -xzf "$RUNNER_TEMP/$tarball" -C "$HOME/.local/bin" shuru
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"
          "$HOME/.local/bin/shuru" init
      - run: node_modules/@sageox/attest/scripts/attest-base/build.sh
      - run: npx --no-install attest compile --strict --app "$ATTEST_APP"
      - id: exec
        env:
          TAG: ${{ inputs.tag }}
        run: |
          args=()
          if [ -n "$TAG" ]; then args+=(--tag "$TAG"); fi
          set +e
          npx --no-install attest exec --app "$ATTEST_APP" "${args[@]}" | tee "$RUNNER_TEMP/exec.log"
          echo "code=${PIPESTATUS[0]}" >> "$GITHUB_OUTPUT"
          echo "report=$(sed -n 's/^report //p' "$RUNNER_TEMP/exec.log")" >> "$GITHUB_OUTPUT"
      # Only a run with a verdict (0 or 4) is exported; neither step decides it.
      - id: export
        if: needs.resolve.outputs.publish == 'true' && (steps.exec.outputs.code == '0' || steps.exec.outputs.code == '4')
        continue-on-error: true
        env:
          REPORT: ${{ steps.exec.outputs.report }}
        run: |
          node --input-type=module -e '
            import { exportFrozenRun } from "@sageox/attest";
            await exportFrozenRun({ runDir: process.argv[1], outDir: process.argv[2] });
          ' "$(dirname "$REPORT")" "$RUNNER_TEMP/attest-export"
      - id: upload
        if: steps.export.outcome == 'success'
        continue-on-error: true
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: attest-export
          path: ${{ runner.temp }}/attest-export
          retention-days: 7 # it carries unmasked screenshots
      - name: Verdict
        env:
          CODE: ${{ steps.exec.outputs.code }}
        run: |
          case "$CODE" in 0|4) ;; *) echo "Not exported: attest exec exited $CODE, so there is no verdict about the product." >> "$GITHUB_STEP_SUMMARY" ;; esac
          exit "$CODE"

  publish:
    needs: [resolve, attest]
    if: ${{ !cancelled() && needs.attest.outputs.exported == 'true' }}
    runs-on: ubuntu-latest
    environment: sageox-publish # deployable from the default branch only
    continue-on-error: true # publishing never decides the verdict
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ needs.resolve.outputs.sha }}
          persist-credentials: false
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: attest-export
          path: ${{ runner.temp }}/attest-export
      - uses: sageox/ox/actions/attest-publish@4c97c8feb4b9933cb51f643aebfcfc2216dea782 # sageox/ox#2215
        with:
          export: ${{ runner.temp }}/attest-export
          token: ${{ secrets.SAGEOX_TOKEN }}
          ox-version: 0.29.0 # exact release; 0.29.0 or later
```

| To change | Do this |
|---|---|
| pnpm instead of npm | Add `pnpm/action-setup` before `setup-node`, use `pnpm install --frozen-lockfile`, and `pnpm exec attest` |
| Your own checkpoint layered on `attest-base` | Build it after `build.sh`, with `shuru checkpoint create <name> --from attest-base` |
| More commit history in the export | `fetch-depth: 120` on the `attest` checkout. The default depth of 1 records one commit; the export carries up to 120 |
| A newer Shuru | Change `SHURU_VERSION` and `SHURU_SHA256` together. Attest needs 0.12 or later on Linux |

## 6. The self-hosted alternative

A self-hosted runner, such as an Apple Silicon Mac, persists between jobs and
sits on your network. Code it runs can read what earlier jobs left behind and
reach whatever the machine reaches.

**The rule:** it never runs pull-request or arbitrary-branch code; that is
remote code execution. It runs this workflow only, from the default branch,
on `schedule` or `workflow_dispatch`.

| Change to the workflow | Why |
|---|---|
| `runs-on: [self-hosted, macOS, ARM64, attest]` | A dedicated label, so no other workflow lands there by accident |
| Add `if: github.ref == format('refs/heads/{0}', needs.resolve.outputs.default)` to `attest` | Branch code never reaches the machine |
| Delete the `/dev/kvm`, Shuru and `shuru init` steps; keep `build.sh` | Install Shuru once (`brew tap superhq-ai/tap && brew install shuru`). `build.sh` is a no-op once `attest-base` exists |

| Control outside the workflow | Why |
|---|---|
| Register the runner as the user that owns Shuru's data (`~/.local/share/shuru`) | The base image it builds is the one later runs boot |
| A runner group limited to this repository, and to this workflow at `refs/heads/<default>` where your plan offers it | The YAML guard is only as strong as who can push a branch: anyone who can push can edit the workflow there |
| A private repository | GitHub advises against self-hosted runners on public repositories: a fork's pull request can add a workflow that targets your label |

## 7. The publish action

`sageox/ox/actions/attest-publish` wraps `ox attest publish`. Always pin it
by full commit SHA.

| Input | Required | Meaning |
|---|---|---|
| `export` | Yes | The frozen export directory |
| `token` | No | The SageOx token. Empty means a visible skip: a notice, exit 0 |
| `ox-version` | Yes | The exact ox version to install; 0.29.0 or later |
| `out` | No | Where the ZIP and resume journal go. The default is one directory per export path, so a new export at an already-published path needs its own `out` |
| `timeout` | No | Bounds the whole publish; default `10m` |
| `working-directory` | No | The directory ox runs in |

| Output | Meaning |
|---|---|
| `status` | The run's final status on SageOx |
| `run-id` | The published run's id |
| `url` | Its report page |

The step fails unless the run ends `published`. Exit 3 means SageOx rejected
the export: the same bytes get the same answer, so never retry it.

## 8. Done when

A scheduled run that nobody started appears on the repository's SageOx
Attest page. Until it does:

| Symptom | Cause | Fix |
|---|---|---|
| `test -r /dev/kvm` fails in the Shuru step | The runner has no KVM: an ARM64 or macOS hosted runner | Use `runs-on: ubuntu-24.04` |
| `attest exec` refuses: "this user cannot open /dev/kvm" | The udev step is missing or did not settle | Keep the udev rule and `udevadm settle` before any Shuru step |
| `sha256sum` reports FAILED | `SHURU_VERSION` changed without its digest | Update both, from the release asset's digest |
| The job hits `timeout-minutes` | Each boot copies a disk on ext4 | Raise `timeout-minutes` to about twice a healthy run |
| Publish notice: no token, skipped | No `SAGEOX_TOKEN`, or the job is not in `sageox-publish` | Add the environment secret |
| Publish exit 3 | SageOx rejected the export; final | Read the action's log; never retry |
| Publish exit 1 | Transport, authentication or timeout | Re-run the publish job; the artifact is kept for 7 days |
| Publish exit 1 with `status` `deleted` | The run was deleted on SageOx | Do not retry: the same `out` returns the same deleted run |
| Published, but missing from the team page | The run recorded no branch, or another branch | Check the "Name the branch" step ran |
| The nightly stops on its own | GitHub disables schedules in public repositories after 60 days without activity | Re-enable the workflow |
| Self-hosted: "is not built on the attest-base this Attest ships" | Attest was upgraded; `build.sh` is a no-op once a checkpoint exists | On the machine: `node_modules/@sageox/attest/scripts/attest-base/build.sh --force`, then rebuild any layer |
| Self-hosted: the disk fills over weeks | VMs left by interrupted runs | `npx --no-install attest prune --app <app>` in the runner's checkout, only while no run is in flight |
