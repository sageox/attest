# Writing drivers

## What a driver is for

A driver verb is a **system interaction**: one conceptual task performed
through the product's UX — "fill in the sign-up form", "add a task", "open
the order list". It sits between two other layers, and the split is the
point:

- **Above it, a business action** (one kind of step definition) is a task at the level a *user thinks
  about* — "register an account", "place an order". A business action is
  usually composed of one or a few system interactions, and it names them by
  `call` address only. This is the bridge that keeps Gherkin scenarios
  UI-free: the scenario says what the user wanted, the business action says which
  interactions accomplish it, and no selector, field name, or click order
  ever leaks upward.
- **Below it, the dispatches** are concrete single UI actions — click the
  username field, type the username, click Create. One interaction is often
  several of them; the report renders them as exactly that (the per-verb
  **Sub-actions timeline**).

Two consequences drive how you structure driver code:

1. **UI changes must localize.** A redesigned sign-up form should change one
   verb's body — not five step definitions and no Gherkin. If a UI change fans out
   across many files, interactions are duplicated where they should be
   shared: step definitions must compose verbs, never re-describe the same UI steps.
2. **The code structure mirrors the app's surface area.** Drivers are
   registered per surface and named by module/verb
   (`web/registration/submit`, `web/tasks/addTask`) — organize them the way
   the product's UI is organized, so the interaction that owns a piece of UI
   is where you'd look for it from the UI code. That is what surfaces and
   modules are *for*, not just addressing plumbing.

The rest of this file is the operational half: the verb contract, the three
built-in executors a verb dispatches to (`cli`, `web`, `rest-api`) — what
each can do and when to reach for it — and how to make the run report
readable.

## The driver contract

```ts
import type { VerbContext } from "@sageox/attest";

export const verbs = {
  async addTask(ctx: VerbContext, body?: { text?: string }) {
    const outcome = await ctx.dispatch({ executor: "web", kind: "act", payload: { /* … */ } });
    return { added: outcome.status === "completed" };
  },
};

export const verbsMeta = {
  addTask: { title: "Add a task via the form" },
};
```

- A driver file exports a `verbs` map: `(ctx, body?) => result`. The verb's
  address is `(surface, module, verb)` — surface from registration, `module`
  from the file path relative to the registered root (extension stripped),
  `verb` from the exported function name.
- **The result must be JSON-serializable.** It becomes the operation's
  envelope `data`, which RunSpec assertions select into (`.data.added ==
  true`). Do the domain judgment in the verb (e.g. "is this text in the
  list?") and return a boolean — the assertion grammar is bounded equality,
  not a general expression language.
- **Type-only imports from `@sageox/attest`** (`import type { … }`): the
  module is transpiled into a session bundle where the framework is not
  resolvable at runtime.
- **`ctx.dispatch(action)` is the only way to reach outside the process.** An
  action carries its own `executor` id, a `kind`, and a JSON `payload`;
  routing is by the executor id, so a verb on any surface may dispatch any
  executor's actions, and one verb may mix them (a web act, then a cli check).
  Every dispatch becomes a row in the report's per-verb **Sub-actions
  timeline** with its status, duration, and evidence.
- **`ctx.session` carries read-only session configuration** — today,
  `ctx.session.baseUrl`, the system-under-test origin. See the next section
  for why it exists and how it's plumbed.
- The daemon aggregates each dispatch's evidence, diagnostics, and LLM spend
  onto the verb's envelope automatically — never copy them into your result.

## Environment configuration: config → session → `ctx.session`

**The conceptual problem.** A test suite touches three kinds of values, and
mixing their channels is how suites rot:

1. **User-level facts** — what the scenario is about (names, emails, task
   text). These belong in personas and step-definition bodies; they're part of the story
   the corpus tells.
2. **Deployment facts** — *which instance* of the app this run points at (its
   URL, ports). These are environment configuration: they change per machine
   and per run without the product or the scenarios changing at all.
3. **Secrets** — never values in any file; names only (`session.secretNames`
   + the backend's binding).

The failure mode is letting kind 2 leak into kind 1's channels: a URL passed
as a step definition's `body` var means every business action that touches the app carries
deployment plumbing, and pointing the suite at staging means editing corpus
files. The rule: **the corpus (features + step definitions + personas) never carries
deployment facts.** There is ONE choke point, and it's config.

**The plumbing.** `session.baseUrl` in `attest.server.ts` travels as data —
config file → session spec → into the session at boot → the daemon exposes it
on every verb's context:

```ts
async open(ctx: VerbContext): Promise<{ opened: boolean }> {
  const outcome = await ctx.dispatch({
    executor: "web", kind: "goto",
    payload: { path: new URL("/", ctx.session.baseUrl).href, timeoutMs: null, label: "Open the app" },
  });
  return { opened: outcome.status === "completed" };
}
```

No env vars are involved, and no step definition mentions a URL. Because
`attest.server.ts` is host-executed code, the value can be *derived* — the
scaffold computes the host's LAN IP as an sslip.io name
(`http://192-168-0-17.sslip.io:3000`) so a browser inside a microVM can reach
a dev server on the host (in the VM, `localhost` is the VM itself), with
`process.env.APP_URL` as the per-run override. The host-side preflights (the
loopback refusal, the plain-HTTP/SNI check) inspect the resolved value before
any VM boots.

**Make the report readable — author labels and titles.** Two optional strings
control what a human reads; author them, don't skip them:

- Web action payloads take a `label` — a human description of that one action
  ("Type the task text"). Without it the row falls back to the raw
  instruction/path/query. The label also names that action's captured
  evidence ("after: Type the task text").
- `verbsMeta[verb].title` headlines the verb's row in the report, demoting
  the `module/verb` path to a chip.

## `cli` — subprocesses inside the session

One action kind, `run`:

```jsonc
{ "executor": "cli", "kind": "run", "payload": {
    "command": "curl", "args": ["-s", "http://localhost:3000/health"],
    "cwd": null, "stdin": null, "timeoutMs": null, "tag": "health-check" } }
```

Result (`outcome.raw`): `{ command, args, exitCode, stdout, stderr,
durationMs, timedOut, ordinal }`.

- **A non-zero exit code is a `completed` outcome, not a failure.** The exit
  code is DATA; your verb (or a RunSpec assertion on the result you return)
  decides what it means. Only a spawn fault or the per-call timeout is an
  executor-level failure.
- Every invocation writes a full stdout/stderr transcript into the run's
  evidence (rendered as a terminal block in the report), with secret values
  redacted before anything lands on disk.
- Use it for: seeding data, hitting internal endpoints with curl, inspecting
  files inside the session, any "run a command and read its output" step.

## `web` — a real browser (Stagehand-driven)

The original `goto`, `act`, `extract` and `waitFor` actions support the
deterministic simulator under `attest exec --dry-run`. Native URL waits, click,
fill, file selection and DOM inspection require real Chromium in the session.

- **`goto`** — `{ path, timeoutMs, label }`. Navigation is *stable*, not bare:
  it retries once on Chromium's network-changed shapes, and settles on
  network idle (capped, and skipped for always-live apps) so the next action
  meets a mounted page rather than the load event's race. No LLM.
- **`act`** — `{ instruction, variables, timeoutMs, label }`. LLM-driven: the
  model resolves the natural-language instruction to a concrete page action.
  **Put runtime values in `variables`, referenced as `%name%` in the
  instruction** — that keeps the plan-cache key stable across data AND keeps
  the values (possibly credentials) out of every recorded artifact. An act
  the model could not perform is a `failed` outcome with
  `raw.success: false`.
- **`extract`** — `{ query, timeoutMs, label }`. LLM-driven read of the live
  page; the result lands in `raw.data`.
- **`waitForURL`** — `{ url, pattern, timeoutMs, label }`, exactly one of
  `url` / `pattern` non-null. Exact absolute URLs include query and fragment;
  `{ source, flags }` patterns use full canonical URLs, `i/m/s/u` flags only,
  and are not implicitly anchored. Use origin-aware `^...$` patterns for
  precise destinations. Relative URLs, `RegExp` instances and callbacks fail.
  Build absolute URLs in the driver with `new URL(path, ctx.session.baseUrl).href`.
  Result: `{ satisfied, url, waitedMs }`; completed/true means an observed match,
  timeout/false means no match before deadline or invocation abort, failed/false
  means invalid input or unavailable/faulting browser. Display URLs strip
  userinfo/query/fragment and undergo ordinary secret redaction; `satisfied`
  records the full condition. Reads the same leased main frame as `goto` and
  `inspect`, immediately then every 100ms, with one deadline and no LLM/cache.
  Popups/iframes do not count; it does not navigate or establish quietness,
  hydration, app readiness, or final redirect completion. A stalled read
  invalidates the browser before reuse. Ordinary evidence follows observation
  under separate bounds; a screenshot may show a later URL. No new capture
  starts after abort. See the [public and bundled-driver examples](../../../docs/guides/web-actions.md#wait-for-a-live-url).
- **`waitFor`** — `{ selector, textContains, hydrated, gone, timeoutMs, label }`
  (at least one of selector/textContains/hydrated/gone; the others `null`;
  when several are given, all must hold within the one timeout). Deterministic readiness
  wait — no LLM, no tokens. An unmet wait is a per-action timeout whose failure
  screenshot shows what the page looked like instead. **Reach for this
  instead of a sleep or an act-retry loop**: an act against a not-yet-rendered
  page fails as "No action found" and burns a model call; `waitFor` costs
  nothing and names what it waited for.
  - `selector` waits until the first match is visible; `textContains` for a
    substring of the serialized DOM.
  - `hydrated` takes a selector and waits until React has bound its handlers
    to that element (the `__reactProps$` expando React attaches at that
    moment). **Use it before the first click on a submit button in a React
    form.** Before hydration that button is a fully working *native* control:
    the click does not fail — the browser performs a default GET submission
    the SPA never sees, controlled inputs reset, and the failure surfaces
    steps later as an unrelated element that never appears, which looks like
    a broken product rather than a click one frame too early. A fixed pause
    is too long on a warm page and too short on a cold dev server compiling
    the route's client chunk; the hydration wait exits the moment the handlers
    exist. A navigation mid-wait does not satisfy it: the wait asks the new
    document again within the remaining budget and reports the handlers
    bound only when it saw them; running out of budget is a timeout whose
    failure screenshot shows the page it landed on — never a green row for a
    page the wait observed nothing about.
  - `gone` takes a selector and waits until **nothing** matching it is on
    screen — removed from the DOM, `display: none`, an empty box, or
    `visibility: hidden` all count; the caller does not care which mechanism
    took the element away. **Prefer it over waiting for the next screen when
    the step you are proving is "this screen was accepted"**: the
    disappearance does not couple the wait to *which* screen comes next, so a
    product reordering of a multi-step flow does not break every driver that
    only cared that its own step went through. A navigation mid-wait does
    not by itself satisfy it — a redirect back to the same screen re-renders
    the element — so the wait asks the new document again within the
    remaining budget; running out of budget is a timeout, never a reported
    disappearance. An unmet `gone` says a match was still *visible*: look at
    the failure screenshot for the one that is showing.

  On a real session both `hydrated` and `gone` poll through the browser
  handle's `evaluate` seam, which the shuru guest's handle forwards from the
  understudy page. Under `--dry-run` the same payload is accepted and
  satisfied immediately (no page is asked anything), like every other wait.

Evidence per action: a screenshot always; console log on failure (or when the
page threw an uncaught exception); a DOM snapshot only on failure and only
when the project opts in (`evidence: { dom: true }` — it is the widest PII
surface). The session's full network traffic is captured continuously and the
report slices it per operation. act/extract token spend is metered per call
and priced into the report's LLM cost.

Real (non-dry-run) web execution does **not** require a `model` when every
driver verb uses deterministic actions (`goto`, `click`, `fill`, `press`,
`waitFor`, `waitForURL`, `setInputFiles`, `inspect`): register
`app.registerExecutor(webExecutor)` with no model, no API key, and no provider
host allowlist. Declare a provider-prefixed model
(`app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" })`)
— along with its provider host in `session.allowHosts` and key name in
`session.secretNames` — only when a suite dispatches model-backed `act` or
`extract` actions; calling `act`/`extract` without a declared model fails with
a clear remedy.

## `rest-api` — direct HTTP without a browser

One action kind, `call`:

```jsonc
{ "executor": "rest-api", "kind": "call", "payload": {
    "method": "GET", "path": "/orders", "headers": {}, "query": {},
    "bodyKind": "none", "body": null, "timeoutMs": null,
    "followRedirects": true, "expectRedirects": 0 } }
```

Result (`outcome.raw`): `{ status, ok, statusText, url, redirects,
durationMs, headers, body, truncated, json }` — `json` is the parsed body, or
`null` when it wasn't JSON. `path` resolves against the executor's configured
`baseUrl` unless absolute.

- **An HTTP 404 is a `completed` outcome** — same doctrine as cli's exit
  code: the status is data for your verb/assertions to judge.
- The full request/response ladder (every redirect hop, bodies truncated and
  redacted) is recorded as a diagnostic and rendered in the report's Network
  panel — the ladder IS the evidence; the executor captures nothing else.
- Use it for: API-level setup/verification steps where driving the browser
  would be slow theater — creating fixtures, checking a resource exists,
  asserting on response shapes.
- Binary protocols (a git packfile push, an object-store PUT, a byte-exact
  download check): send `"bodyKind": "bytes"` with canonical base64 in `body`
  and an explicit `content-type`, and add `"responseBody": "bytes"` to get the
  whole final body back as `raw.bytes: { base64, sha256, sizeBytes }` (`null`
  past `binaryBodyCapBytes`, never a partial body).

## Choosing and combining

- Surface names are an address space, not machinery — routing is by the
  action's `executor` id. The one load-bearing surface name is `web`:
  `attest exec` decides whether a run needs a real browser by looking for
  steps on it, so keep browser-driving verbs there.
- Prefer the cheapest executor and action that can falsify the step:
  `rest-api`/`cli` for setup and state checks; deterministic `web` actions
  (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `inspect`)
  whenever the app's selectors are known or readable in the repo; `web.act` /
  `web.extract` only when instructions or visual judgment genuinely need a
  model.
- Custom executors (`defineExecutor`) exist for systems the built-ins don't
  cover; the dispatch contract and the sub-action timeline work identically
  for them.

## Exact native browser interactions and DOM inspection

Use built-in `web.click`, `web.fill`, and `web.inspect` for known CSS selectors.
They run against real Chromium with **no model calls** and **no `model`
configuration** on `webExecutor`; keep `web.act` and `web.extract` for
natural-language instructions. Drivers travel into the session in the session
bundle, so they use type-only imports:

```ts
import type {
  VerbContext,
  WebClickAction,
  WebFillAction,
  WebInspectAction,
} from "@sageox/attest";

export const verbs = {
  async enterName(ctx: VerbContext, body: { name: string }) {
    const fill: WebFillAction = {
      executor: "web",
      kind: "fill",
      payload: { selector: "#name", value: body.name, timeoutMs: null, label: "Enter name" },
    };
    const entered = await ctx.dispatch(fill);
    if (entered.status !== "completed" || !entered.raw.filled) throw new Error("Fill not confirmed");
    const click: WebClickAction = {
      executor: "web",
      kind: "click",
      payload: { selector: "#save", timeoutMs: null, label: "Save name" },
    };
    const saved = await ctx.dispatch(click);
    if (saved.status !== "completed" || !saved.raw.clicked) throw new Error("Click not confirmed");
    return { interacted: true }; // Assert the product outcome separately.
  },

  async readHeading(ctx: VerbContext) {
    const inspect: WebInspectAction = {
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "h1",
        project: "element => ({ text: element.innerText })",
        schema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        highlight: "h1",
        label: "Read heading",
        timeoutMs: null,
      },
    };
    const result = await ctx.dispatch(inspect);
    return { text: result.status === "completed" ? (result.raw.data?.text ?? null) : null };
  },
};
```

`web.inspect` evaluates `project` as JavaScript in the page and validates the
returned JSON against `schema`—write trusted, side-effect-free projections, as
read-only behavior is an author convention rather than runtime-enforced. Pass
an explicit `highlight` selector when you want the evidence screenshot to
outline what the check inspected. For `Then` verifications, compare the
observed DOM value against the expected value from the Gherkin step rather than
asserting only that a previous click succeeded.

Where runtime SDK imports are supported, equivalent constructors are
`webExecutor.actions.click(selector, options?)` and
`webExecutor.actions.fill(selector, value, options?)`. Options are `timeoutMs`
and `label`; wire payloads require their null defaults.

Exactly one native CSS target in the main document is required. No XPath,
iframes, shadow piercing, force or first-match behavior. Click waits for visible,
enabled, stable and unobscured geometry; fill waits for visible, enabled and
editable textarea or text/search/email/url/tel/password input. Unsupported types
fail, empty text clears, and exact confirmation rejects transformed text. These
are readiness checks, not hydration or business assertions.

One deadline includes queueing, readiness and input; retries never replay the
mutation. Cancellation/timeout of an unsettled operation invalidates and closes
the session's browser, blocking later browser dispatches. False means unconfirmed,
not proof of no side effect; never blindly retry a submit. Final target checks
cannot make separate DOM observation and browser input commands atomic.

Replace custom account-browser click/fill payloads with these native actions;
keep selectors, values, ordering and assertions in the product driver. Do not
implement mouse emulation, value setters in `inspect`, or a custom executor.
Fill values stay out of generated report text. Keep credentials in session
state/references, declare secrets or use REST `sensitiveResponse: true`, and avoid
credential exports. Ordinary values are not automatically secrets. Captured text
uses existing secret masking; screenshot pixels (including visible OTPs) do not.
See [the complete interaction contract](../../../docs/guides/web-actions.md#deterministic-click-and-fill).
