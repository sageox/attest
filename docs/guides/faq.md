# FAQ

Short answers to what newcomers ask first, each linking the guide with the detail. Terms: the [glossary](glossary.md).

## Does it need an LLM key?

Not for most suites.

- **No key:** deterministic browser actions (`click`, `fill`, `inspect` and the rest) and the `cli`, `rest-api`, `tui` and `screen` executors. Only AI browser steps (`act`, `extract`) and the `judge` executor call a model ([web actions](web-actions.md)).
- **What `attest init` writes:** a CLI sample that runs with no key, and an opt-in `@web` sample that uses `extract`. For it, `attest.server.ts` wires `web` to an Anthropic model and approves `ANTHROPIC_API_KEY`.
- **Model-free browser tests:** remove that model, key and host, as the file's comments say. Left in, a real-browser session won't start without the key. [#42](https://github.com/sageox/attest/issues/42) proposes a model-free default.

## What do exit codes 2, 3 and 4 mean?

| Code | Meaning | What to do |
|---|---|---|
| `2` | Infrastructure, not your app: the app file failed to load, a session did not start, `compile --strict` met an unmatched step, or the run failed with no scenario failing | Read stderr; it names the cause |
| `3` | Stale: the scenarios changed since the last `attest compile` | Compile again |
| `4` | At least one scenario ran and failed | Open the report with `attest report` |

`0` means passed and `1` a usage error. Every case is in the [exit code table](cli.md#exit-codes).

## What does an `unknown` verdict mean?

No verdict: the scenario's sessions could not be started, so no step was checked.

- **Causes:** a session VM that failed to boot twice (Attest retries a failed boot once; [#2](https://github.com/sageox/attest/issues/2)), or a backend that refused to start a session, which stderr names.
- **Not a failure:** a run whose only non-passing scenarios are `unknown` exits `2`, not `4`.
- **Rerun it:** `attest exec --rerun <run>` reruns that run's failed and `unknown` scenarios ([Rerun what failed](cli.md#rerun-what-failed)).

## Why do I get "permission denied" on `/dev/kvm`?

On Linux, every session is a KVM microVM, and your user cannot open `/dev/kvm`. `attest init` and `attest exec` name the fix; the `attest-base` build boots a VM too, so it may hit this first.

- **Join the group:** most distributions give the device to a `kvm` group (`ls -l /dev/kvm` shows the owner). Join it, then log out and back in, since a group applies only to new logins.
- **On a CI runner:** a udev rule opens the device instead ([Run Attest in CI](ci.md)).
- **No `/dev/kvm` at all:** enable hardware virtualization (nested virtualization inside a VM), or run outside a container that hides the device.

```bash
sudo usermod -aG kvm "$USER"
```

## How do I test my local dev server?

Inside the session VM, `localhost` is the VM itself, so a real-browser run refuses a loopback `baseUrl`.

- **Make it reachable:** bind the server to `0.0.0.0` (`vite --host`, `next dev -H 0.0.0.0`). The scaffold points `baseUrl` at your machine's LAN IP, as an sslip.io name on port 3000; `APP_URL` overrides it.
- **The tradeoff:** the network allowlist (`allowHosts`) matches TLS server names, so it covers HTTPS only. Plain HTTP needs `allowAllHosts: true` instead: unrestricted egress for the page under test, beside any model key, recorded in every report.
- **Safer:** serve it over HTTPS and set `APP_URL=https://…`, and the scaffold allowlists its host. Static files need no server: stage them with [`session.fixtures`](session-fixtures.md), as [`examples/scorekeeper`](../../examples/scorekeeper/) does.

Walkthrough: [Your first Attest test in your repo](getting-started-for-your-team.md).

## Can I run it in CI?

Yes, on a runner that can open `/dev/kvm`.

- **GitHub-hosted:** `ubuntu-24.04` (x86-64) works once a udev rule opens the device. GitHub's ARM64 hosted runners expose no `/dev/kvm`.
- **The recipe:** [Run Attest in CI](ci.md) installs Shuru, builds the image, gates on the exit code and uploads the evidence. [#36](https://github.com/sageox/attest/issues/36) proposes a one-step setup action.
- **No KVM runner:** `attest compile --strict` still runs anywhere Node.js does.

## Is it production-ready?

Attest is **pre-1.0 and experimental**, so plan for change.

- **Formats move:** the CLI, config and report formats may change between minor versions. Read the [changelog](../../CHANGELOG.md) before upgrading.
- **Experimental parts:** web scenarios, and Shuru's Linux support upstream. Known limits are in [Platforms, status and known limits](platforms.md#known-limits).
- **Security fixes:** only the latest minor release gets them ([security policy](../../SECURITY.md)).

## Still stuck?

Ask in [GitHub Discussions](https://github.com/sageox/attest/discussions), or file a bug in [GitHub Issues](https://github.com/sageox/attest/issues).
