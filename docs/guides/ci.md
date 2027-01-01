# Run Attest in CI

Run your scenarios on every pull request, fail the build when one fails, and keep each run's evidence as a build artifact. The recipe below is the one this repository's own real-VM CI job runs. Terms: the [glossary](glossary.md).

## What the runner needs

| Need | Why |
|---|---|
| A runner that can open `/dev/kvm` | Every scenario boots its own microVM (unless the project opts into the experimental `experimentalSessionReuse`, which lets clean, secret-free scenarios share one). GitHub's hosted `ubuntu-24.04` (x86-64) runners expose the device; its ARM64 hosted runners do not |
| Shuru and the `attest-base` image | The bundled backend, and the session image it boots. The workflow builds both |
| Node.js 22.15 or newer | The CLI |

A self-hosted runner works too: Apple Silicon macOS, or ARM64 or x86-64 Linux whose runner user can open `/dev/kvm` ([platforms](platforms.md)).

> [!NOTE]
> **A one-step setup is coming.** [#36](https://github.com/sageox/attest/issues/36) proposes one action that replaces the `/dev/kvm`, Shuru and image steps below, and caches the image. Until then, copy them.

## The workflow

Save it as `.github/workflows/attest.yml`. It assumes the layout `attest init` writes (`tests/bdd/`) and npm; adjust both to your repository.

```yaml
name: Attest

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  attest:
    # GitHub's x86-64 Linux runners can expose /dev/kvm; its ARM64 runners cannot.
    runs-on: ubuntu-24.04
    # Session boots are slower on the runner's ext4 disk (see below).
    timeout-minutes: 45
    env:
      SHURU_VERSION: 0.13.0
      # The release asset's sha256, as GitHub shows it on the release page.
      SHURU_SHA256: 7971ad0536d316e03e39f24d6d2b1a506c5d5e4aef303606cdffb1969d1528ad
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm

      - run: npm ci

      # Needs no VM, so a step that matches nothing fails in seconds.
      - name: Compile scenarios
        run: npx --no-install attest compile --strict --app tests/bdd

      - name: Open /dev/kvm to the runner user
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' \
            | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules
          sudo udevadm trigger --name-match=kvm
          sudo udevadm settle --timeout=30
          test -r /dev/kvm && test -w /dev/kvm

      - name: Install Shuru
        run: |
          tarball="shuru-v${SHURU_VERSION}-linux-x86_64.tar.gz"
          curl -fsSL -o "$RUNNER_TEMP/$tarball" \
            "https://github.com/superhq-ai/shuru/releases/download/v${SHURU_VERSION}/$tarball"
          echo "${SHURU_SHA256}  $RUNNER_TEMP/$tarball" | sha256sum -c -
          mkdir -p "$HOME/.local/bin"
          tar -xzf "$RUNNER_TEMP/$tarball" -C "$HOME/.local/bin" shuru
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"

      - name: Build the session image
        run: |
          shuru init
          node_modules/@sageox/attest/scripts/attest-base/build.sh

      - name: Run scenarios
        run: npx --no-install attest exec --app tests/bdd --json > attest-summary.json

      - name: Upload the run
        if: always()
        uses: actions/upload-artifact@v7
        with:
          name: attest-runs
          path: tests/bdd/.attest/runs/
          # Run directories sit under .attest/ and hold dotfiles, which
          # upload-artifact skips by default.
          include-hidden-files: true
```

<details><summary>Why each setup step is there</summary>

- **The udev rule:** hosted runners have `/dev/kvm`, but only root can open it. `udevadm settle` waits for the rule to apply, so the access check that follows cannot race udev.
- **A pinned Shuru:** a checksummed release, rather than upstream's install script, which installs whatever is latest. Take a version and its sha256 from [Shuru's releases](https://github.com/superhq-ai/shuru/releases). Shuru's x86-64 Linux builds start at 0.12; this repository's CI runs 0.13.0.
- **`shuru init`, then `build.sh`:** downloads Shuru's OS image, then builds `attest-base` (Node and Chromium) on top. Nothing caches it yet, so every job spends a couple of minutes on it.
- **`timeout-minutes: 45`:** hosted runners use ext4, so each session boot copies its disk: about ten seconds rather than one ([known limits](platforms.md#known-limits)).

</details>

## Gate on the exit code

Any non-zero exit fails the job, and each code says why.

- **`compile --strict`** exits `2` when a step matches nothing, so a typo cannot quietly drop a scenario from a green run.
- **`exec`** exits `4` when a scenario fails, `2` for an infrastructure fault, and `3` for stale plans ([exit codes](cli.md#exit-codes)).
- **`--json`** writes one summary to `attest-summary.json` for later steps; progress and the human summary still reach the log ([JSON for scripts](cli.md#json-for-scripts)).

## Keep the evidence

The upload runs with `if: always()`, so a failed run's screenshots and transcripts reach the artifact too.

- **Read it anywhere:** download the `attest-runs` artifact, unzip it, and point `attest report` at a run directory. It needs no app file, so no project code runs.
- **Review before you share:** screenshots are never masked. On a public repository, anyone with read access can download the artifact; see [Before you share a run](redaction.md#before-you-share-a-run).

```bash
npx --no-install attest report ./attest-runs/run_…
```

## Retry flaky failures once

Some failures are not your app: a short DNS stall can fail the REST steps in flight ([#3](https://github.com/sageox/attest/issues/3)). To retry only the scenarios that failed, replace the **Run scenarios** step with:

```yaml
      - name: Run scenarios, retrying failures once
        run: |
          set +e
          npx --no-install attest exec --app tests/bdd --json > attest-summary.json
          code=$?
          if [ "$code" -eq 4 ]; then
            run_id=$(node -p 'require("./attest-summary.json").runId')
            npx --no-install attest exec --app tests/bdd --rerun "$run_id" --json > attest-rerun.json
            code=$?
          fi
          exit "$code"
```

- **Only exit `4` is retried.** That run's failed and `unknown` scenarios run again ([Rerun what failed](cli.md#rerun-what-failed)); exits `2` and `3` fail the job as they are.
- **Both runs are uploaded.** A green retry passes the job, and the first run still shows what flaked.

## Model keys and the app under test

- **Model key:** only AI browser steps (`act`, `extract`) and the `judge` executor call a model. Give the **Run scenarios** step the key from a repository secret, for example `ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}` under `env:`.
- **The app:** `systemUnderTest` lets `exec` start your app on the runner and stop it when the run ends ([details](cli.md#starting-the-system-under-test)). Sessions reach it as they would on your laptop ([FAQ](faq.md#how-do-i-test-my-local-dev-server)).
- **Narrower runs:** `--suite <name>` runs a [named suite](cli.md#named-suites), such as a smoke set for every pull request.
- **No KVM runner:** `attest compile --strict` still runs anywhere Node.js does, so it can gate any job.
