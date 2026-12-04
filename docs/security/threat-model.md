# Attest threat model

This page covers what Attest protects, from whom, and where the protection stops. It is
written for people deciding whether to run Attest against their systems, and for anyone
reviewing its security. To report a vulnerability, see [SECURITY.md](../../SECURITY.md).

Attest is pre-1.0. The guarantees below describe the current release and the Shuru
microVM backend that ships with it.

## What Attest is, in one picture

You write Gherkin scenarios and an app module (`attest.server.ts`) that registers drivers
and executors. `attest exec` boots one Shuru microVM for each persona in each scenario, runs your verbs inside
it against the system under test (SUT), and writes a run directory: a JSON report, the
captured evidence, and an HTML report.

```mermaid
flowchart LR
  subgraph you["Your machine (host)"]
    CLI["attest CLI<br/>compile / exec / report"]
    App["Your app module<br/>attest.server.ts"]
    Runs["Run directory<br/>report + evidence"]
    Dash["Live dashboard<br/>127.0.0.1 only"]
  end
  subgraph vm["Shuru microVM (one per persona per scenario)"]
    Daemon["Session daemon"]
    Browser["Chromium + Stagehand"]
  end
  SUT["System under test"]
  LLM["Model provider<br/>(only if you configure one)"]
  CLI -->|"staged bundle, read-only"| Daemon
  Daemon -->|"envelopes + evidence"| CLI
  Daemon --> Browser
  Browser -->|"declared network only"| SUT
  Browser -->|"declared network only"| LLM
  CLI --> Runs
  CLI --> Dash
```

## Who the attacker is, and what is worth protecting

Attest writes end-to-end tests, and the tests, run reports, screenshots and logs it produces are often public: in a public repository, or as a public repository's CI artifacts, which anyone can download. The attacker this page plans for **reads that public material to attack the product under test**. The data in it is test data (synthetic accounts and content), not customer data. That sets the bar:

| Tier | What | Bar |
|---|---|---|
| **Must** | Anything that grants access to a real system: API keys (the model key included), session cookies, bearer tokens, passwords, long-lived capability links, signing or publish credentials; and anything that lets test or evidence content act on your machine or CI | Never in published evidence, in any common encoding. A gap here is fixed before release. |
| **Should** | Details that map the product's attack surface: internal hostnames and endpoints, non-public routes and admin paths, internal ids; short-lived one-time codes | Masked or avoided where that is cheap; otherwise stated below as a limit. |
| **Limit** | Synthetic test-account data, markup or CSS tricks a test author would have to write on purpose, PII-grade completeness | Not protected beyond what is cheap; stated below. |

Attest's security goal is safe testing: writing and running tests creates no vulnerability at the tiers above. It does not aim to harden against a hostile system under test beyond those tiers.

## Who supplies what

| Source | What it controls | How far Attest trusts it |
|---|---|---|
| **You** (scenario author, app module, config) | Everything the run does: drivers, executors, network grants, secrets | Fully. Your app module is code and runs as you, like a test suite. Only run Attest in projects you trust. |
| **The system under test** | Pages, API responses, CLI output, the text the model reads | Not trusted. It is the thing being tested. |
| **Model output** (Stagehand `act`/`extract`, the semantic judge) | Which element is clicked, what is extracted, a similarity score | Not trusted: the SUT's text can influence it. |
| **The session VM** | Everything the guest sends back: envelopes, evidence, error text | Not trusted. A compromised page or browser could take over the guest. |
| **A run directory someone sends you** | Report JSON, evidence files, file names | Not trusted. `attest report` treats it as data. |
| **Other local users** of your machine | Shared temp directories, loopback ports | Not trusted. |
| **Outside contributors** (pull requests) | Code proposed to this repository | Not trusted until reviewed. CI on pull requests runs with a read-only token. |

## Trust boundaries and what holds at each

### 1. System under test → the browser and model in the VM

- **Network.** By default a session has no network. You grant it per host (`allowHosts`) or wholesale (`allowAllHosts`). A per-host grant covers HTTPS only: a plain `http://` target needs `allowAllHosts`. Shuru enforces the grant at the VM's egress proxy, below the browser. So it covers redirects, popups, workers, service workers, WebSockets and model-driven clicks alike. The run report records the posture that held (`network.unrestricted`).
- **Secrets.** Attest never puts a secret's real value into the VM. The guest holds a placeholder, and Shuru swaps in the real value outside the VM, only on TLS connections to the hosts you bound it to. That keeps the real value out of the logs, reports and other text a run writes, within the [masking limits](../guides/redaction.md#what-is-not-masked), and not out of screenshots, which are never masked. It does not keep it out of reach of code in the VM: assume a program running there can obtain the real value of a secret bound to a host it can reach (see Limits). Attest refuses Shuru releases older than 0.7.0, which also substituted inside request bodies.
- **Pages cannot use a bound secret.** A page in the session's browser cannot use a bound secret, or read it back in the reply to a request of its own: no request a page makes ever carries it. The browser refuses the connection that would carry it: it does not trust the proxy that carries secrets, so a navigation, `fetch`, WebSocket or worker request on that connection fails with a certificate error before anything is sent, and the browser's certificate warning offers no way to proceed. A page may still connect to a bound host in other ways (for example plain HTTP, another port or the host's IP address), but never with the secret attached. Node-side callers in the VM (REST steps, the model client, the judge) still reach bound hosts, as can other programs running in the VM (see Limits). A real-browser session whose `baseUrl` is HTTPS on the default port and on a host one of its approved secrets is bound to is refused before the VM boots, with a message that names the secret and the host.
- **Credentials stay on the scenario's page.** `act` and `extract` are pinned to the scenario's own page. A popup or new tab the SUT opens never receives typed variables. Screenshots and DOM captures show the same page the model acted on.
- **REST calls stay on declared origins.** A REST step follows a redirect only within its current origin or into an origin the rest-api executor declares. A path without a scheme (`//host`, `/\host`) must resolve to `baseUrl`. The SUT cannot send a step to a service you never named.
- **The judge's data stays data.** The semantic judge fences the SUT's text with a fence id drawn fresh for each call, so the text cannot close the fence and add instructions of its own. The judge masks the approved secret values it knows out of the text it sends to the model provider. Two things still reach the provider: a real value that a bound host echoed back into the VM, which the report masks but the judge inside the VM cannot recognise, and plain environment values, which are sent as they are. Bind only secrets you would accept code in the VM using (see Limits).

### 2. The VM → your machine

The guest is treated as hostile.
- **Requests only go one way.** The host only ever *makes* requests to the guest's daemon, and it never follows a redirect the guest answers with.
- **The daemon port is authenticated.** Every request carries a per-session token, and state-changing routes are POST-only. A page in the guest browser, or a website open in your own browser, cannot drive or end a session through the forwarded port. The host checks a per-session proof in the guest's handshake before it sends any work, so another local process that grabs the port gets nothing.
- **Everything the guest returns is bounded and parsed.** Responses are size-limited and strictly schema-parsed. Evidence paths cannot escape the run directory: no `..`, no absolute paths, no symlinked ancestors. The streaming decoder does linear work however the guest splits its bytes.
- **Mounts are read-only.** The guest has no write path to your files.
- **Terminal output is defanged.** Control characters in anything the CLI prints are shown as visible `\xNN` escapes, never acted on.

### 3. Run directories and reports → whoever opens them

- **HTML is escaped.** The HTML report and the live dashboard escape every captured string (page titles, DOM snapshots, network logs, step reasons) before rendering it. Captured DOM is shown as escaped source, never inlined. The static report contains no scripts, and its content security policy allows none. The only thing the policy lets a page load is an image from the page's own origin: the screenshot links Attest writes point into the run directory, but on a host that serves other files from the same origin the policy would admit those images too.
- **Opening a report runs nothing from it.** `attest report <run-dir>` runs nothing from that run directory. Without a run directory or `--runs-root`, it loads the `attest.server.ts` in the current directory, or the one `--app` names: see the [Must-tier limits](#must-tier-credentials-and-your-machine-or-ci). Opening a report launches only your OS's opener (`open`, `xdg-open`, or system PowerShell by absolute path).
- **Report writes stay in place.** The HTML report writer refuses symlinked output directories and never writes outside its output directory. The publication export copies into whatever directory you name. It requires that directory to be empty, but it does not refuse one reached through a symlink.

### 4. Your machine's shared resources → other local users

- **Staging.** Shuru staging must be a directory you own and only you can write. Attest refuses a staging base another user created or could modify. On shared Linux that refusal can itself be forced: see the limits below.
- **Dashboard.** The live dashboard binds only to `127.0.0.1` and accepts only a loopback `Host` header, which defeats DNS rebinding. It sends no CORS headers, so your browser's same-origin rules keep other websites from reading its responses. It has no per-run token: see the limits below.

### 5. Contributors → this repository's CI and releases

- **Pull request CI is read-only.** CI runs on `pull_request` (never `pull_request_target`) with a read-only token and SHA-pinned actions.
- **Releases are separate.** The release workflow publishes only from a reviewed release, through npm trusted publishing (OIDC, no long-lived token), with provenance. The settings it relies on (tag and branch rulesets, a protected `npm` environment, the trusted publisher) belong to the published repository and apply to releases made from it. Check a version's provenance on npm instead of taking this page's word for it.

## Limits: what Attest does not protect against

Read these before pointing Attest at anything sensitive. They are grouped by the tier of what is at stake.

### Must tier: credentials, and your machine or CI

- **Your app module and your project are trusted code.** Running `attest` in a directory runs that directory's `attest.server.ts`. Don't run Attest inside a project you haven't reviewed, any more than you would run its test suite. The same holds for a run directory someone sent you: `attest report` with no run argument, run from inside it, loads that directory's `attest.server.ts`. Pass the run directory as an argument from a directory you trust.
- **Code in the session VM can obtain a bound secret's real value.** A host bound to a secret receives the real value, and what that host sends back can carry it into the VM. Assume a program running inside the VM can obtain the real value of a secret bound to a host it can reach. Under `allowAllHosts` it can then send the value anywhere. The placeholder keeps the real value out of the logs, reports and other text a run writes, not out of reach of code in the VM, and not out of a screenshot of a page that displays it. So bind only secrets you would accept that code using: test-only keys with spending limits, rotated after exposure. The report masks an echoed value, except when the secret contains one of your plain environment values: see [what is not masked](../guides/redaction.md#what-is-not-masked).
- **Your model provider sees the page, including values you type into it.** `act` and `extract` send the page's content to the provider you configured. A secret typed into a non-password field can reach your model provider: a value an `act` variable types there, such as a token or a one-time code, appears in the next page snapshot sent to it. A value typed into a password field is not in the snapshot, which shows one bullet per character, so its length is. Attest does not enforce this: it is how Chromium reports a password field to the accessibility tree that the snapshot is built from, and [`tests/browser/model-snapshot-password.test.ts`](../../tests/browser/model-snapshot-password.test.ts) checks it against the Stagehand and Chromium versions in use. A field that a show-password control has switched to plain text is a plain field.
- **A popup can move the scenario's own page.** `act` stays on the scenario's tab, but a popup the page opens can navigate that tab, through `window.opener`, to another address. Steps that type credentials should first check where the page is.
- **Programs inside the session VM can read the session's own daemon credentials.** The token that authenticates the host to the session daemon is readable inside the VM. A hostile CLI under test, which already runs in the VM, could use it to drive that one session. Pages in the browser cannot read it.
- **The guest browser runs without Chromium's own sandbox.** The microVM is the sandbox. A browser exploit gives an attacker the guest, and the boundary in section 2 is what then protects your machine.
- **Installing Shuru on ARM64 Linux uses upstream's `curl | sh` installer**, the only route upstream publishes for that platform.
- **Web screenshots are never masked.** Anything a web page displays is captured as pixels, a credential included. Never have the product under test display a real credential in a test. See [the redaction contract](../guides/redaction.md) for exactly what is and is not masked.

### Should tier: attack-surface details and one-time codes

- **Network grants are per host, not per path or port, and per-host grants cover HTTPS only.** An `allowHosts` entry admits the whole host. A plain `http://` target does not work under `allowHosts`: it needs `allowAllHosts`, which cannot be combined with `allowHosts` entries. `allowAllHosts` is unrestricted: every page and every model action can reach anything the VM can, including your local network. `allowHosts` limits where well-behaved code and pages connect. It is containment, not isolation from code that is deliberately trying to reach other sites on the same shared infrastructure as a host you allowed. So bind only test keys you would accept that code using (see the bound-secret limit above).
- **A REST step can call any absolute URL you give it.** A path with a scheme (`https://…`) goes where it says, even outside the declared origins, because presigned downloads need that. Building such a URL from a value the SUT returned lets the SUT choose it.
- **The network log is not an audit trail.** It records the page's and iframes' traffic. It does not record workers, service workers, popups or WebSockets. Enforcement still covers them, because it sits below the browser.
- **`web.goto` accepts any URL scheme.** A `file://` or `data:` address opens inside the session VM, not on your machine. Don't build a `goto` target from a value the SUT returned.
- **Other local users can read a running dashboard.** It has no per-run token. Use a single-user machine for sensitive runs.
- **The forwarded port is free after a session ends.** Once a VM exits, the host sends its port nothing more, but another local process can bind the port number afterwards.
- **A token in a git remote's path is recorded.** A token placed directly in the path of the `origin` remote with no `@`, such as `https://host/<token>/org/repo`, cannot be told apart from a path and is recorded in the run's corpus key. Keep tokens out of remote paths.
- **One-time codes on screen.** A code a page shows, or that is drawn inside an image, is captured as pixels. Rendered email and terminal screens mask the text they are built from, which covers ordinary codes. A code split by invisible characters or hidden spans, a pattern real emails use, can still be drawn on a rendered screen.

### Limit tier: by design, or needs deliberate markup

- **Model-driven steps can be influenced by the page.** Text on the SUT can steer `act`, `extract` and the semantic judge within the page they run on. Treat LLM verdicts on untrusted content as evidence, not proof. [What `web.*` actions guarantee](../guides/web-guarantees.md) says what a completed model step does and does not prove.
- **No evidence size budget.** A page under test, or a compromised guest, can make a run's evidence (and the error text it reports) very large.
- **Clicking a linked capture opens SUT-authored HTML under `file://`.** The report links raw evidence files, including captured DOM. Browsers isolate `file://` pages, but treat such a file like any downloaded page.
- **On shared Linux, another local user can block your staging directory.** The default staging base is under the shared `/tmp`. A user who creates that name first makes Attest refuse to run (it never uses the directory), and directories above a staging root you configure are not checked. Set the Shuru adapter's `stagingRoot` to a directory only you can write.
- **Local files are read as they are.** `attest report` hangs if a run directory's `run-report.json` is a FIFO or a link to a device such as `/dev/zero`, `attest compile` follows symlinked directories in your project, and the publication export writes through a symlinked output directory. Look at a run directory someone sent you before you open it, and name an output directory you created.
- **The Shuru version is checked before launch, not at launch.** A `shuru` binary replaced between the check and the launch is not checked again. Keep it somewhere only you can write.
- **Guest text can imitate a result line in the log.** Text the guest supplies that contains a line break can still look like a result line to a person reading the log. It cannot run a CI command: the forms GitHub Actions (`::name`), Azure Pipelines and TeamCity (`##name[`) read as commands are neutralised. A marker that only folds or labels the log, such as Buildkite's `--- heading`, is printed as it is.
- **Rendered-screen masking stops at deliberate markup.** Text that draws differently from the string it is built from can still show a code on a rendered email or terminal screen: text split between an attribute and the body, reordered layout, CSS that draws text.

### What `npm audit` reports after installing

A fresh `npm install @sageox/attest` reports 19 findings. Two are high, in `undici` 5.29.0 and `@fastify/busboy` 2.1.1. The other 17 are moderate, in `ai` and the `@ai-sdk/*` packages, which are listed only because they depend on that `undici`. All 19 arrive through [Stagehand](https://github.com/browserbase/stagehand) 3.7.3, the browser automation library the web executor is pinned to: its AI SDK providers depend on `@ai-sdk/provider-utils`, which depends on `undici` 5.

Attest does not reach the affected code:

- **What uses this `undici`.** The AI SDK loads it for one job: downloading a file that a prompt names by URL. Attest's semantic judge sends a text-only prompt to the one model endpoint you configured.
- **What the findings need.** They are in multipart form parsing (`Response.formData()`) and in `undici`'s `upgrade` request option. Attest calls neither.
- **What the product under test can touch.** It talks to Chromium inside the session VM. Browser control uses a different WebSocket library (`ws`) to that local Chromium, so nothing the product sends is handled by this `undici`.

Moving the web executor to Stagehand 4, whose install audits clean, is planned for a future release. Stagehand 4 is a different SDK, not a version bump, so it is not part of this one.

If your policy needs a clean audit now, replace the two high-severity packages (`undici` and `@fastify/busboy`) with your package manager's `overrides`.

## Reporting

Please report suspected vulnerabilities privately, as described in [SECURITY.md](../../SECURITY.md).
