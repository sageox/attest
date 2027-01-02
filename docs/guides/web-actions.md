# Web actions

The built-in `web` [executor](glossary.md#executor) drives the browser inside a
[session](glossary.md#session). This page is its reference: every
[action](glossary.md#action) a [driver](glossary.md#driver) can dispatch to it,
what each one waits for, and what its result does and does not prove.

For what the web executor guarantees overall, read
[web guarantees](web-guarantees.md). To write an executor of your own, read
[Writing custom executors](writing-runners.md).

| Action | Use it to | Calls a model |
|---|---|---|
| [`goto`](#navigate-act-and-extract) | Open a URL | No |
| [`act`](#navigate-act-and-extract) | Do something described in words ("Submit the form") | Yes |
| [`extract`](#structured-extraction) | Read something described in words, optionally to a schema | Yes |
| [`click`, `fill`](#deterministic-click-and-fill) | Click or type into one exact CSS target | No |
| [`press`](#press-a-key) | Press one key on whatever has focus | No |
| [`waitFor`](#wait-for-browser-readiness) | Wait for an element, text, hydration, or disappearance | No |
| [`waitForURL`](#wait-for-a-live-url) | Wait for the page's live URL | No |
| [`setInputFiles`](#select-a-declared-file-in-the-browser) | Choose a session file in a file input | No |
| [`inspect`](#inspect-exact-browser-facts) | Read exact DOM facts with your own projection | No |

## How to write an action in a driver

An action is plain JSON: `{ executor: "web", kind, payload }`. A driver writes it
as a typed literal and hands it to `ctx.dispatch`:

```ts
import type { VerbContext, WebClickAction } from "@sageox/attest";

export const verbs = {
  async openAccountMenu(ctx: VerbContext) {
    const click: WebClickAction = {
      executor: "web",
      kind: "click",
      payload: { selector: "#account-menu", timeoutMs: null, label: "Open account menu" },
    };
    const clicked = await ctx.dispatch(click);
    return { opened: clicked.status === "completed" && clicked.raw.clicked };
  },
};
```

Three rules apply to every example on this page:

- **Import types only.** `attest exec` copies drivers into the
  [session bundle](glossary.md#session-bundle), where the Attest package is not
  installed, so a driver that imports a value from `@sageox/attest` is refused
  at bundle time.
- **Annotate the action with its type.** The annotation is what makes
  `clicked.raw` a `WebClickRaw` instead of `unknown`.
- **Write `null` for "not set".** A payload is JSON, so `timeoutMs: null` means
  "use the executor's default" and `label: null` means "use the default label".
  Fields marked optional below may be left out.

Host-side code, such as an [app file](glossary.md#app-file) or a test, can build
the same objects with the constructors on `webExecutor.actions`
(`webExecutor.actions.click("#account-menu", { label: "Open account menu" })`).
A constructor fills the `null`s and validates its input when called. A driver
cannot call one, and an action a driver writes by hand is validated when it is
dispatched.

## Choose the device a persona's browser presents as

By default every persona's browser presents as `desktop`: 1920x960, a fine
pointer with hover, and Chrome on Windows. `ctx.device` stays undefined until
the config declares a device, so run ids and reports are unchanged. A journey
that differs by device, such as a computer handing off to a phone, names a
profile in the web executor's config. Each [persona](glossary.md#persona) gets its own
session and browser, so the profile is chosen per persona.

```ts
app.registerExecutor(webExecutor, {
  model: "anthropic/claude-sonnet-5",
  browser: {
    device: "desktop", // every persona without its own entry
    devices: { riley: "phone" }, // by persona key from personas.md
  },
});
```

| Profile | Viewport | Input | User agent |
|---|---|---|---|
| `desktop` | 1920x960 | Fine pointer, hover | Chrome on Windows |
| `laptop` | 1440x800 | Same as `desktop` | Same as `desktop` |
| `desktop-large` | 2560x1320 | Same as `desktop` | Same as `desktop` |
| `phone` | 390x844, mobile layout | Touch, coarse pointer, no hover | iPhone Safari |

Both keys are optional. With neither, the browser presents as `desktop`.

Sizes are browser viewports, not screens: a maximized browser on a 1920x1080
screen shows about 1920x960, since browser chrome and the OS bar take 120 px.
`desktop` is not the 1440px frame designers draw at. That width exists so a
layout survives laptops and display scaling; most visitors see a 1080p screen,
the leading desktop screen since late 2020. `laptop` is that design width, the
second size worth checking; `desktop-large` is a 1440p monitor. `phone` is the
exception: it is the whole screen. See [ADR-010](../adr/010-device-profiles-size-to-real-browser-viewports.md)
for the data and when it is refreshed.

A profile is applied when the browser launches, so the first request, the media
queries and `navigator.userAgent` all see the device. Device scale factor stays
1 so screenshots and the recorded viewport are in the same pixels. An unknown
profile name is refused when the app registers the executor. Profiles are
built in; there is no raw user-agent or viewport setting, because a profile's
facts have to agree with each other.

A profile covers the browser the session launches, which `--dry-run` does not.

### Run every scenario on each device

Name the devices once and each scenario that drives the browser runs once per
device. Reports and the exported run show one result per device.

```ts
app.registerExecutor(webExecutor, {
  model: "anthropic/claude-sonnet-5",
  browser: {
    runOn: ["desktop", "phone"],
    limits: {
      "@desktop-only": { runOn: ["desktop"], reason: "needs a file picker" },
    },
  },
});
```

| Setting | Effect |
|---|---|
| `runOn` | Devices every web scenario runs on. Cannot be combined with `device`. |
| `limits` | A scenario tag narrows its scenarios to the listed devices. A reason is required. |
| `devices` | A persona pinned here keeps its device and does not multiply the run. |

An instance id gets a `-d-<device>` suffix, such as `features-signup-i0-d-phone`.
`attest compile --strict` fails a limit whose tag matches no scenario, a limit
with an empty reason, and a limit naming a device outside `runOn`.

`ctx.device` is the profile the running session's browser presents as. Write a
verb as an object to give each device its own path:

```ts
export const verbs = {
  remove: {
    desktop: async () => ({ path: "menu" }),
    phone: async () => ({ path: "sheet" }),
  },
};
```

`laptop` and `desktop-large` run the `desktop` entry unless the verb gives them
their own, since they are the same browser at another size. Any other verb with
no entry for the running device fails with `attest.device.no-path`, naming the
verb, device and scenario. Nothing falls back across a phone and a desktop, so a
desktop path never passes silently on a phone.

<details>
<summary>What the export carries</summary>

With `runOn` set, each outcome in `run.json` and each capture and step in
`screens.json` carries its `device`. Without it, the export is byte-identical to
before. The run-wide `attest.device` extension is never written, and an export
that passes it alongside per-device outcomes is refused.

</details>

## Navigate, act and extract

`goto` opens a URL. The browser gets `path` exactly as written, never joined
onto a base URL, so build an absolute URL from `ctx.session.baseUrl`. `act` and `extract` hand an instruction to the browser automation library
(Stagehand), which uses the configured model to carry it out. The two model-backed
action types are not exported by name, so take them from the `WebAction` union:

```ts
import type { VerbContext, WebAction, WebGotoAction } from "@sageox/attest";

type WebActAction = Extract<WebAction, { kind: "act" }>;
type WebExtractAction = Extract<WebAction, { kind: "extract" }>;

export const verbs = {
  async signUp(ctx: VerbContext) {
    const open: WebGotoAction = {
      executor: "web",
      kind: "goto",
      payload: {
        path: new URL("/signup", ctx.session.baseUrl).href,
        timeoutMs: null,
        label: "Open the sign-up page",
      },
    };
    await ctx.dispatch(open);

    const submit: WebActAction = {
      executor: "web",
      kind: "act",
      payload: {
        instruction: "Fill the email field with %email% and submit the form",
        variables: { email: "sam@example.test" },
        timeoutMs: null,
        label: "Submit the sign-up form",
      },
    };
    const acted = await ctx.dispatch(submit);

    const read: WebExtractAction = {
      executor: "web",
      kind: "extract",
      payload: { query: "The heading shown after signing up", timeoutMs: null, label: null },
    };
    const extracted = await ctx.dispatch(read);
    return { submitted: acted.raw.success, heading: extracted.raw.data };
  },
};
```

`variables` values replace their `%name%` placeholders in the instruction when
it is carried out and are kept out of the recorded instruction. Pass `null` when
there are none.

### Resolve `act` with fewer tokens (opt-in)

```ts
import { readActPlans, webExecutor } from "@sageox/attest";

app.registerExecutor(webExecutor, {
  model: "anthropic/claude-sonnet-5",
  act: {
    resolver: "compact",
    plans: readActPlans(new URL("./acceptance/web-act-plans.json", import.meta.url)),
  },
});
```

```bash
npx --no-install attest exec            # first run: one small model request per act
npx --no-install attest plans           # record what that run resolved
npx --no-install attest compile && npx --no-install attest exec   # second run: recorded steps make no model call
```

| Step | Model calls |
|---|---|
| A recorded plan whose control is the only one with its identity | 0 |
| Anything else in the main document | 1 small closed-choice request |
| A checkbox, switch or other control that shows a state | 1 request, every run |
| A frame, shadow root, dropdown option, drag or non-plain text field | Stagehand's `act`, as before |

- **Off by default.** Without `act`, or with `resolver: "stagehand"`, nothing changes.
- **A changed control is never replayed.** A plan runs only when exactly one control has the recorded role, name, neighboring text and region. A different control behind the same selector, or two identical rows, goes back to the model.
- **Toggles are never replayed.** The click that ticks a box on one run unticks it on the next, so a control that shows a state always goes to the model, which can answer "already in that state" and click nothing.
- **Refusal needs a complete list.** When no listed control is the target, the step fails without touching the page. If the page may hold a control the list does not show, the step goes to Stagehand.
- **Recording is explicit.** `attest plans [run]` writes `<acceptanceRoot>/web-act-plans.json` from a finished run. It keeps only steps that passed inside scenarios that passed. `exec` never writes it.

<details><summary>Safety details and limits</summary>

- **Recompile after recording.** Plans ride in the executor config, so a changed plans file changes the compiled manifest.
- **Checked again at the click.** The control is re-read and marked in one step, and the click targets that mark. If the page changed in between, the step fails and touches nothing.
- **Plans hold no text.** A plan is two digests, a selector, an action and the offsets of the typed value inside the instruction. The selector is tag names and positions only, never an id, class or attribute value. A `%variable%` value is never stored.
- **Only steps that name their control are recorded.** "Remove the first item" picks by position, so it goes to the model every run. A step is recorded when every word of the control's name is in the instruction and no other control fits as well.
- **No guessing between look-alikes.** Two controls that read the same to the model, or a frame that could not be read, send the step to Stagehand.
- **What makes a list incomplete.** An unreadable frame; an unlisted element with a widget role, a tab stop, a click handler, a pointer cursor or editable text; a canvas or plugin; a transparent or covered control; a custom element that may hide a closed shadow root.
- **What still looks complete.** An element made clickable only by a script listener, with no role, tab stop or pointer cursor, is invisible to this check.
- **A timed-out click retires the browser.** As with `click` and `fill`, a page read or input still in flight when the step times out or is aborted invalidates the session's browser, so no later step runs beside it.
- **Usage.** The compact request is billed in the same per-action usage record as Stagehand's calls.
- The plans file only gains and updates entries. Delete it to record from scratch.
- A toggle is recognized by its checked, pressed, expanded or selected state. A plain button that toggles without any of those looks like any other button and can be recorded.
- During the click the target carries a `data-attest-act` attribute, removed right after. A page that watches its own attributes can observe it.

</details>

### One-request `extract` (same opt-in)

With `act.resolver: "compact"`, a schema'd `extract` makes one model request instead of two.

| Page | What `extract` does |
|---|---|
| Plain page, text within 24,000 characters | one request over the whole visible text |
| Has something text cannot stand for, or longer text | Stagehand's `extract`, as before |
| No `schema` | Stagehand's `extract`, as before |

- **Missing is not a word.** The model fills your schema's own fields and may leave any of them `null`. A `null` your schema allows is returned; one it forbids fails the step.
- **No usable answer goes to Stagehand.** A reply that is cut off, is not JSON or does not fit the schema hands the step to Stagehand's `extract`.
- **"None" needs evidence.** A value of `null`, `none` or `n/a` is accepted only when the page shows that word; otherwise the step fails.
- **Never cut.** Page text is sent whole or not at all.
- **Never reworded.** Text nodes are joined as the page has them, so `$12.99` split across two nodes stays `$12.99`.

<details><summary>What sends a page to Stagehand</summary>

- A frame, shadow root, canvas or media element.
- A list with several options selected, or a table with merged cells.
- An image, or an element with no text, that carries its meaning in `alt` or `aria-label`.
- Text changed by `text-transform`, text made by `::before` / `::after`, and preformatted whitespace.
- A table cell whose own text contains `|`.

A label on a link, button or field is not read: it names a control.

</details>

Measurements: [`scripts/evals/act-speed`](../../scripts/evals/act-speed/README.md).

### Structured extraction

Add a JSON Schema to an `extract` payload to get a validated object back:

```ts
import type { VerbContext, WebAction } from "@sageox/attest";

type WebExtractAction = Extract<WebAction, { kind: "extract" }>;

export const verbs = {
  async readIdentity(ctx: VerbContext) {
    const read: WebExtractAction = {
      executor: "web",
      kind: "extract",
      payload: {
        query: "Read the signed-in user's name and visible email",
        timeoutMs: 30_000,
        label: "Read signed-in identity",
        schema: {
          type: "object",
          properties: {
            userName: { anyOf: [{ type: "string" }, { type: "null" }] },
            userEmailVisible: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
          required: ["userName", "userEmailVisible"],
          additionalProperties: false,
        },
      },
    };
    const result = await ctx.dispatch(read);
    if (result.status !== "completed") throw new Error("Identity could not be read");
    return result.raw.data;
  },
};
```

On the host you can write the schema with Zod 4 and convert it:
`z.toJSONSchema(z.object({ userName: z.string().nullable(), … }))`. A driver
cannot import Zod, so it writes the JSON Schema directly. The payload carries
JSON Schema, never a live Zod object.

The result is the normal executor outcome: `status: "completed"` and
`raw: { query, data }`, plus evidence, diagnostics, sub-action metadata and
measured model usage. `raw.data` is typed `JsonValue`, so narrow it yourself.
Missing fields and wrong types produce `status: "failed"` with `raw.data: null`;
spent tokens and failure evidence are kept. Without `schema`, `extract` returns
whatever shape the model chose.

The supported JSON Schema subset has an object root, nested objects with
`properties`, `required` and `additionalProperties`, homogeneous arrays with
`items` and length bounds, strings with length/pattern constraints or string
enums, numbers/integers with numeric bounds and `multipleOf`, booleans, nulls,
and `anyOf` (including nullable fields). `title` and `description` are supported.
Unsupported keywords, including defaults, references and `uniqueItems`, are
rejected rather than silently weakened
([Stagehand extract reference](https://docs.stagehand.dev/v3/references/extract)).

Under `--dry-run`, extraction returns a fixed stub; if that stub does not
satisfy a supplied schema, the operation fails rather than inventing values.
Each schema has its own session-local cache identity. Extraction runs fresh
inference on each call and does not persist extracted values across sessions.

## Wait for browser readiness

Use `waitFor` to observe a browser condition without a model call or a fixed
sleep. At least one condition is required: `selector` waits until the first
match is visible, `textContains` checks the serialized DOM, `hydrated` waits
for React to bind an element's handlers, and `gone` waits until every match is
removed or invisible.
When an action names several conditions, all of them must hold within one
timeout. Write `null` for the conditions you do not use.

```ts
import type { VerbContext, WebWaitForAction } from "@sageox/attest";

export const verbs = {
  async waitForUploadAck(ctx: VerbContext) {
    const wait: WebWaitForAction = {
      executor: "web",
      kind: "waitFor",
      payload: {
        selector: "#ack[data-sha256]",
        textContains: null,
        hydrated: null,
        gone: null,
        timeoutMs: 15_000,
        label: "Wait for the upload acknowledgement",
      },
    };
    const ready = await ctx.dispatch(wait);
    if (ready.status !== "completed") throw new Error("Upload acknowledgement did not appear");
    return { acknowledged: ready.raw.satisfied };
  },
};
```

An ordinary main-document navigation can replace the document while a selector
wait is active. The wait continues against the new live document using the time
left in its original deadline. It does not repeat the click, upload, or any
other action that caused navigation. A permanently closed page, a malformed
`gone` or `hydrated` selector, or an unrelated browser/protocol fault is a
failed action. A valid condition that never appears is a timeout with
`satisfied: false`, and so is a malformed `selector`, which never matches.
Drivers do not need a retry loop around navigation.

## Wait for a live URL

`waitForURL` waits for the session page's **live main-frame URL**. Use it after
an action that may navigate. Its result needs more care than most: only an
explicit, consistent "no match" may lead to a fallback, and anything else must
stop. The driver below pairs the wait with a `classifyURLWait` validator that
makes that decision; copy both.

```ts
import type { VerbContext, WebWaitForURLAction } from "@sageox/attest";

export const verbs = {
  async waitForTeam(ctx: VerbContext) {
    const action: WebWaitForURLAction = {
      executor: "web",
      kind: "waitForURL",
      payload: {
        url: new URL("/team/team_abc123", ctx.session.baseUrl).href,
        pattern: null,
        timeoutMs: 30_000,
        label: "Wait for the team page",
      },
    };
    const outcome = await ctx.dispatch(action);
    const branch = classifyURLWait(outcome);
    if (branch === "stop") throw new Error("Team URL wait stopped");
    // Only "unmatched" permits a product-specific fallback or another click.
    // Password reset, for example, should throw for "unmatched" as well.
    return { branch, raw: outcome.raw };
  },
};

const unmatched = "attest.web.url-unmatched";
const aborted = "attest.web.aborted";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only an explicit, consistent terminal result can authorize another action.
 * Display URLs may contain redaction markers. */
function classifyURLWait(value: unknown): "matched" | "unmatched" | "stop" {
  if (!record(value) || !record(value.raw) || !Array.isArray(value.diagnostics)) return "stop";
  const raw = value.raw;
  if (
    Object.keys(raw).sort().join(",") !== "satisfied,url,waitedMs" ||
    typeof raw.satisfied !== "boolean" ||
    typeof raw.url !== "string" ||
    raw.url.length === 0 ||
    typeof raw.waitedMs !== "number" ||
    !Number.isFinite(raw.waitedMs) ||
    raw.waitedMs < 0
  )
    return "stop";
  const errors: string[] = [];
  for (const diagnostic of value.diagnostics) {
    if (
      !record(diagnostic) ||
      typeof diagnostic.code !== "string" ||
      !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(diagnostic.code) ||
      typeof diagnostic.message !== "string" ||
      diagnostic.message.length === 0 ||
      typeof diagnostic.severity !== "string" ||
      !["info", "warning", "error"].includes(diagnostic.severity)
    )
      return "stop";
    // A terminal code with the wrong severity is inconsistent, even if the
    // remaining fields claim success. No diagnostic prose is interpreted.
    if (
      (diagnostic.code === unmatched || diagnostic.code === aborted) &&
      diagnostic.severity !== "error"
    )
      return "stop";
    if (diagnostic.severity === "error") errors.push(diagnostic.code);
  }
  if (value.status === "completed" && raw.satisfied && errors.length === 0) return "matched";
  if (
    value.status === "timeout" &&
    !raw.satisfied &&
    errors.length === 1 &&
    errors[0] === unmatched
  )
    return "unmatched";
  return "stop";
}
```

The validator needs no import. It checks the raw fields and each diagnostic's
severity and code, ignores human-readable messages, and fails closed on unknown
terminal errors or inconsistent results. Do not compare `waitedMs` with the
action timeout to choose a fallback.

Exactly one of `url` and `pattern` is non-null.

A `url` matches the exact canonical `URL.href`, including query and fragment.
It must be absolute; relative, root-relative, protocol-relative and
backslash authority spellings are rejected. Build relative destinations with
`new URL(path, ctx.session.baseUrl).href`, as above. Standard URL
normalization applies, without query sorting, path case folding, or treating
trailing slashes as equivalent. A string containing `*` is still an exact URL,
never a glob.

A `pattern` such as `{ source: "^https://example\\.test/team/[^/?#]+$", flags: "" }`
tests the full canonical URL. Matching is **not implicitly anchored**: include
the origin and `^` / `$` when precision matters. Flags `i`, `m`, `s`, `u` are
supported; duplicate flags, `g`, `y`, empty sources, invalid syntax, runtime
`RegExp` objects, callbacks and glob syntax are not.

`timeoutMs` is `null` for the web executor's default, or a positive integer in
milliseconds within Node's timer range.

The raw result is `{ satisfied, url, waitedMs }`. The outcomes are:

| Outcome | Status and raw | Error diagnostic | Driver decision |
| --- | --- | --- | --- |
| Matching live URL | `completed`, `satisfied: true` | None | Continue |
| Ordinary unmatched deadline | `timeout`, `satisfied: false` | `attest.web.url-unmatched` | May use an authored fallback/retry |
| Invocation cancellation before settlement | `timeout`, `satisfied: false` | `attest.web.aborted` | Stop |
| Queue deadline or URL-read timeout | `timeout`, `satisfied: false` | `attest.web.timeout` | Stop |
| Invalid input, unavailable capability, malformed URL or browser fault | `failed`, `satisfied: false` | Other error code | Stop |

An **ordinary unmatched deadline** expires between successful nonmatching live
reads. It requires a completed nonmatching observation; queue expiry, a failed or
wedged read, and unresolved document replacement cannot produce this code. A
later valid nonmatch after document replacement can still establish it.
Cancellation overrides a match or nonmatch if the invocation signal fires before
settlement, including during evidence capture. It preserves observation duration
and the last display URL while forcing `satisfied: false`. Evidence capture
failure alone keeps the observation outcome and adds an evidence warning.

The error diagnostic for ordinary nonmatch has this shape:

```json
{"severity":"error","code":"attest.web.url-unmatched","message":"web.waitForURL did not observe a matching URL before its deadline"}
```

Treat `code` as the contract; message text may change. `WebWaitForURLAction`,
`WebWaitForURLRaw`, `WebURLPattern` and the `WebWaitForURLTerminalCode` union
are exported from `@sageox/attest`. An Attest version that predates
`attest.web.url-unmatched` reports an ordinary nonmatch as `attest.web.timeout`;
the validator above treats that as "stop".

Diagnostics flow through dispatch into the [envelope](glossary.md#envelope) and
the final report. An envelope describes the **verb call**, so its `completed`
status alone does not mean a dispatched URL wait matched. Validate
any returned dispatch result as above. When the verb call itself times out,
the daemon responds before draining the driver: its envelope has `status:
"timeout"`, `data: null`, and `attest.runtime.invocation-timeout`. Stop on that
envelope; it need not contain the later `attest.web.aborted` dispatch result.
Never use an earlier ordinary-nonmatch diagnostic from a verb call's aggregated
history to authorize another action after that call stopped.

`url` is the matching or last observed display URL, or `''` if none was observed. It omits
userinfo, query and fragment, then follows ordinary declared/learned-secret
redaction. Nonsecret path values such as team IDs survive. The display URL cannot
prove or reconstruct a query/fragment match: `satisfied` records that condition.
Keep authored labels free of credentials; the default label is neutral.

The executor reads immediately and polls every 100ms within one deadline,
including time queued for the browser. Document replacement and navigation do
not restart it. A matching iframe or popup cannot satisfy the wait: the page
watched is the same page used by `goto`, `inspect` and evidence. A browser read
that cannot settle before cancellation or deadline invalidates the browser;
later actions refuse it instead of reusing an in-flight observer.

Every call bypasses the cache and calls no model. Under `--dry-run`, or on a
browser that cannot report its URL, the action fails explicitly. Screenshots are
taken **after** the observation, so they may show a later URL; capture failures
are diagnostics and do not change the wait's outcome. Evidence collection has
separate bounds, so `timeoutMs` bounds URL observation rather than total
dispatch-plus-evidence duration. No browser capture starts after an abort.

This action neither navigates nor waits for URL quietness, hydration, network
idle, app readiness, or the end of a redirect chain. Polling can miss a fleeting
URL. Verify readiness and business success separately, and do not replace the
preceding action with a retry loop. The destination-wait pattern is
also documented by [Playwright](https://playwright.dev/docs/api/class-page#page-wait-for-url);
Attest's matching and page-ownership contract above is its own.

## Select a declared file in the browser

Declare the file as a [session fixture](session-fixtures.md) in your app file:

```ts
session: {
  fixtures: [{
    source: new URL("./data/sample.mp3", import.meta.url),
    location: "/fixtures/media/sample.mp3",
  }],
},
```

Then pass its **session location** to `setInputFiles`. Selecting a file does not
submit it; a later action does that:

```ts
import type { VerbContext, WebAction, WebSetInputFilesAction } from "@sageox/attest";

type WebActAction = Extract<WebAction, { kind: "act" }>;

export const verbs = {
  async uploadSample(ctx: VerbContext) {
    const select: WebSetInputFilesAction = {
      executor: "web",
      kind: "setInputFiles",
      payload: {
        selector: 'input[type="file"][aria-label="Select files to upload"]',
        file: "/fixtures/media/sample.mp3",
        timeoutMs: null,
        label: "Select the declared file",
      },
    };
    const selected = await ctx.dispatch(select);
    if (selected.status !== "completed") throw new Error("File selection failed");

    const confirm: WebActAction = {
      executor: "web",
      kind: "act",
      payload: {
        instruction: "Confirm the upload dialog",
        variables: null,
        timeoutMs: null,
        label: null,
      },
    };
    await ctx.dispatch(confirm);
    return { selected: selected.raw.selected };
  },
};
```

`setInputFiles` replaces the selection with one file. Its CSS selector must match
exactly one actual `input[type=file]` in the main document. Hidden inputs work;
labels, missing/ambiguous matches, directory inputs and non-file targets fail.
Frames and shadow roots are not searched.
The result is `{ selected: true }` on completion and `{ selected: false }` on
failure/timeout; selection does not assert that submission or upload succeeded.

File selection needs a browser that shares the session's filesystem. The
browser the Shuru backend runs inside the session does. Remote browsers and
`--dry-run` fail explicitly. A session path is not a host path: passing a host
path does not copy the file into the session. Missing, unreadable or non-regular
files fail before selection. The file stays in place until the session ends,
because Chromium reads the bytes only when a later form submits.

A false `selected` result means selection was not confirmed. Timeouts and
cancellation do not roll back browser side effects.

## Inspect exact browser facts

Use `inspect` for deterministic DOM observations; keep `extract` for
model-backed interpretation. `inspect` takes a CSS selector that must match
exactly one element, a JavaScript function **source string** that receives that
element, and an object JSON Schema for the function's result (the same subset as
[structured extraction](#structured-extraction)):

```ts
import type { VerbContext, WebInspectAction } from "@sageox/attest";

export const verbs = {
  async readMedia(ctx: VerbContext) {
    const inspect: WebInspectAction = {
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "main audio, main video",
        project: `element => ({
          kind: element.localName,
          sourcePresent: Boolean(
            element.currentSrc || element.getAttribute('src')?.trim() ||
            element.querySelector('source[src]')?.getAttribute('src')?.trim()
          ),
          errorCode: element.error ? element.error.code : null
        })`,
        schema: {
          type: "object",
          properties: {
            kind: { type: "string" },
            sourcePresent: { type: "boolean" },
            errorCode: { anyOf: [{ type: "number" }, { type: "null" }] },
          },
          required: ["kind", "sourcePresent", "errorCode"],
          additionalProperties: false,
        },
        timeoutMs: null,
        label: "Read media kind, source presence and decoder error",
      },
    };
    const observed = await ctx.dispatch(inspect);
    if (observed.status !== "completed") throw new Error("DOM inspection failed");
    return observed.raw.data;
  },
};
```

The raw result is `{ data: <validated object> }`; failures and timeouts return
`{ data: null }`. Results and diagnostic strings are redacted like any other
verb output. Schema rejection does not echo rejected values. Page exceptions
produce a generic evaluation failure so exception descriptions cannot expose
rendered secrets. Choose projections such as `sourcePresent` when a signed source
URL is unnecessary. Source presence and a null error do **not** prove playback
advanced or audio was audible.

A projection can return `element.innerText`, exact `getAttribute` values, arrays
of child elements' text or timestamps, and other DOM properties. Use a common
parent as the unique selector to observe collections
or explicitly optional children. Require any mandatory children inside the
projection (throw if absent); the engine requires only the selected root.
Ambiguous/missing roots, invalid selectors, exceptions, non-JSON values (including
undefined, NaN, cycles and DOM objects) and result-schema mismatches fail closed.
Use `waitFor` separately when the application needs to become ready.

**Authority:** the projection executes in the page's JavaScript context.
It can mutate the DOM, make browser-authenticated requests and access browser
state. It is not a read-only or sandboxed language. It cannot run code on the
host. Only use projection source you wrote and trust.

`inspect` and `setInputFiles` each record their own sub-action label and a page
screenshot on success or failure. A screenshot is listed only after its bytes are
written. No browser capture starts after the verb call is aborted. Neither
action reports model usage, and neither succeeds under `--dry-run`. A projection
may keep running in the page after its deadline until the session ends; do not
treat a timeout as proof that the projection did nothing.

References: [Stagehand page evaluation](https://docs.stagehand.dev/v3/references/page),
[Stagehand file selection](https://docs.stagehand.dev/v3/references/locator), and
[Playwright input actions](https://playwright.dev/docs/input#upload-files).

### Show what a check looked at

Then steps that read one unchanged page take identical screenshots. Add
`highlight` to the `inspect` payload, one CSS selector or a list of up to 8,
and its screenshot outlines every match.

```ts
import type { VerbContext, WebInspectAction } from "@sageox/attest";

export const verbs = {
  async readRole(ctx: VerbContext) {
    const role: WebInspectAction = {
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "[data-testid='member-role']",
        project: "element => ({ role: element.textContent.trim() })",
        schema: {
          type: "object",
          properties: { role: { type: "string" } },
          required: ["role"],
          additionalProperties: false,
        },
        timeoutMs: null,
        label: "Read the member's role",
        highlight: "[data-testid='member-role']",
      },
    };
    const observed = await ctx.dispatch(role);
    if (observed.status !== "completed") throw new Error("role inspection failed");
    return observed.raw.data;
  },
};
```

| What happens | When |
|---|---|
| Matches get a 3px magenta `outline`, 2px out | Before the screenshot, on success or failure |
| The first match scrolls to the middle of the viewport | Before the settle wait, which waits out what the scroll loads |
| The outline is removed | Right after the screenshot |
| The sub-action records `highlight: [{ selector, matched }]` | Beside a screenshot that was written |

A selector that matches nothing, or that the page cannot parse, records
`matched: 0` and never fails the step. The record sits on the step's
operation in `run-report.json` (`envelope.subActions`); check `matched` there
to catch a highlight that outlined nothing.

<details><summary>What the outline does not change</summary>

- **Layout:** an outline takes no space, so nothing moves.
- **The page's DOM:** the outline is an adopted stylesheet, like hidden
  overlays, so no node or attribute is added.
- **Scroll:** not undone, because it is where the screenshot looked. A later
  action starts from it.
- **Not reached:** elements inside a shadow root or an iframe. An element
  inside an `overflow: hidden` box can have its outline clipped.
- **No record:** a page that does not answer the highlight within 1.5 s, or
  replaces its document before the screenshot, still gets its screenshot but
  no `highlight` record.

</details>

### Did the page open a dialog?

To prove a page did not run `alert()`, record dialogs from before the navigation
and read them with the inspection that follows. Recording happens in the browser,
so nothing is added to the page.

```ts
import type { VerbContext, WebGotoAction, WebInspectAction } from "@sageox/attest";

export const verbs = {
  async openWithoutDialogs(ctx: VerbContext, body: { path: string }) {
    const open: WebGotoAction = {
      executor: "web",
      kind: "goto",
      payload: {
        path: new URL(body.path, ctx.session.baseUrl).href,
        timeoutMs: null,
        label: null,
        recordDialogs: true,
      },
    };
    await ctx.dispatch(open);

    const read: WebInspectAction = {
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "body",
        project: "element => ({ title: element.ownerDocument.title })",
        schema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
          additionalProperties: false,
        },
        timeoutMs: null,
        label: "Read the dialogs the page opened",
        readDialogs: true,
      },
    };
    const outcome = await ctx.dispatch(read);
    // outcome.raw.dialogs: [] or [{ type: "alert" }]
    return { dialogCount: outcome.raw.dialogs?.length ?? null };
  },
};
```

While recording, each dialog is closed at once: `confirm` and `prompt` answer "no",
and `beforeunload` lets the navigation go. Recording lasts for the session, and a later
goto adds to the list rather than clearing it. Only the type is kept, because the
message is page text. `readDialogs` fails if no goto started recording.

The record covers the session's page and its same-origin frames. A dialog raised in a
popup or new tab is not recorded, so an empty list says nothing about those.

### What the browser refused

A Content Security Policy refusal goes to the browser's own log, not the page's
console. To check for one, add `readBrowserLog: true` to an `inspect` payload,
exactly where `readDialogs: true` sits in the example above. The result then
carries:

```ts
// outcome.raw.browserLog
{ entries: [{ source: "security", level: "error", text: "…" }], truncated: false }
```

The first read starts the log, and the browser replays what it already holds. To scope a
check to one journey, read once before it and compare only the entries added after, by
count. The record keeps the session's first 256 entries, oldest first, each cut to 2,048
characters, and past that
`truncated` is `true`, which means a clean read proves nothing. URLs in `text` are
redacted, and only the page's own target is covered, so an empty list says nothing about
a cross-origin frame or a worker.

## Press a key

`press` sends one trusted key press to whatever the page has focused. It makes
zero model calls and takes no selector: move focus first, with `click` or by
pressing `Tab`.

```ts
import type { VerbContext, WebPressAction } from "@sageox/attest";

const press = (key: string, label: string | null): WebPressAction => ({
  executor: "web",
  kind: "press",
  payload: { key, timeoutMs: null, label },
});

export const verbs = {
  async nextItem(ctx: VerbContext) {
    await ctx.dispatch(press("Tab", null));
    await ctx.dispatch(press(" ", "Toggle the focused button"));
    const moved = await ctx.dispatch(press("j", "Next item"));
    return { pressed: moved.raw.pressed };
  },
};
```

It accepts `"a"`-`"z"`, `"0"`-`"9"`, `" "`, `Enter`, `Tab`, `Escape`, `Backspace`,
`Delete`, the four arrows, `Home`, `End`, `PageUp` and `PageDown`. Anything else is
refused rather than approximated, including uppercase letters and modifier chords,
since those need a held key the action does not send. Completing means the browser
accepted the press; assert what it did with a following read.

## What answered a navigation

`goto` can report the response of the document it landed on, for a claim that is
about the response rather than the page, such as which service answered:

```ts
import type { VerbContext, WebGotoAction } from "@sageox/attest";

export const verbs = {
  async whoServedHome(ctx: VerbContext) {
    const open: WebGotoAction = {
      executor: "web",
      kind: "goto",
      payload: {
        path: new URL("/", ctx.session.baseUrl).href,
        timeoutMs: null,
        label: null,
        documentHeaders: ["x-served-by"],
      },
    };
    const opened = await ctx.dispatch(open);
    // opened.raw.document: { status: 200, url, headers: { "x-served-by": "marketing" } }
    return { servedBy: opened.raw.document?.headers["x-served-by"] ?? null };
  },
};
```

`status` and `headers` belong to the main frame's settled document: a redirect hop or
an iframe's document never answers. A named header the response did not carry is
`null`. `document` is `null` when no main-frame response arrived, as when the browser
serves the page from its back-forward cache, so treat that as "not observed". A response
that never replaces the page, such as a 204 or a download, still counts: if that can
happen, compare `document.url` with `raw.url`. The goto
fails before opening anything if the session cannot observe responses. It refuses a
header whose name suggests a credential, such as `set-cookie` or `x-auth-token`, and one
that carries a URL, such as `location`, since a value lands in the run record.

## Deterministic click and fill

Use `click` and `fill` when the driver knows the exact CSS target. They make
**zero model calls**, with no model fallback. `act` is the instruction-based
alternative. A real-browser suite that uses only deterministic actions (`goto`,
`click`, `fill`, `press`, `waitFor`, `waitForURL`, `setInputFiles`, `inspect`)
needs no `model` configuration on `webExecutor`—declare a `model` only when a
driver dispatches `act` or `extract`.

```ts
import type { VerbContext, WebClickAction, WebFillAction } from "@sageox/attest";

export const verbs = {
  async rename(ctx: VerbContext, body: { displayName: string }) {
    const fill: WebFillAction = {
      executor: "web",
      kind: "fill",
      payload: {
        selector: 'input[name="displayName"]',
        value: body.displayName,
        timeoutMs: null,
        label: "Enter display name",
      },
    };
    const filled = await ctx.dispatch(fill);
    if (filled.status !== "completed" || !filled.raw.filled)
      throw new Error("Name entry was not confirmed");

    const click: WebClickAction = {
      executor: "web",
      kind: "click",
      payload: { selector: 'button[type="submit"]', timeoutMs: 5_000, label: "Save name" },
    };
    const clicked = await ctx.dispatch(click);
    if (clicked.status !== "completed" || !clicked.raw.clicked)
      throw new Error("Save interaction was not confirmed");
    // A separate observation/assertion must establish the product outcome.
    return { interacted: true };
  },
};
```

Both actions require **exactly one native CSS match in the active page's main
document**. Missing or temporarily non-actionable targets wait within a single
budget; ambiguity and invalid CSS fail explicitly. XPath, text selectors,
iframe traversal, shadow piercing, force, double-click and arbitrary JavaScript
selectors are not supported. Selector text is bounded to 4,096 characters.
Positive integer timeouts are bounded by Node's timer range (2,147,483,647 ms).
A per-action `timeoutMs` overrides the executor default, and the verb call's own
abort overrides both. Queueing, lookup, readiness, mutation and fill confirmation
share the action deadline; observations never restart it.

Completed with `{ clicked: true }` or `{ filled: true }` confirms the interaction,
not business success. Invalid input, ambiguity and browser faults
fail; elapsed readiness/action budgets and cancellation report
`timeout`, with distinct diagnostics. False means completion was not confirmed;
it does **not** prove that no side effect occurred. Never retry a possibly issued
submit click automatically. Navigation, observation and evidence failures do not
replay either action.

### What a click checks

Click uses one left-button pointer/mouse activation, scrolls into view, and
requires a nonempty rendered box, visible computed visibility, enabled native
controls (including disabled fieldsets), and no `aria-disabled="true"` ancestor.
Its geometry must agree across two consecutive animation frames and its intended
content-box center must hit the element or a descendant. When that point misses,
the same element is measured again: a target that settled elsewhere (a row
inserted above it, say) is clicked at its new center, and if the pointer had
already arrived, it moves there first. The point is hit-tested before each mouse
move and before the press, never accepted on another element; the release
follows the press point unchecked, so a press handler may remove its own target.

The page can still change in the moment between that check and the press, so the
press itself is watched: a trusted press that lands outside the target is
cancelled before the page sees it, as are its release and click wherever they
land outside the target (a release that lands back on the target still reaches
the target's own pointerup listeners), and the click fails ("browser
interaction press landed on <element>, not the target", naming
only the element's tag, id, role and test id, or "browser interaction target was
replaced before the press landed" when a new node took the target's place). Once
the target has the press, the watch follows its release. A release that lands on
another control (a button, link, form control, or a `menuitem`, `option`, `tab`,
`checkbox`, `radio`, `switch` or `button` role) that the page already showed when
the press landed is cancelled with its click, so a Radix-style item that acts on
pointerup does not act, and the click fails ("browser interaction release landed
on <element>, not the target"). A control that was hidden, absent or taking no
pointer events (`pointer-events: none`) at the press is the press's own; a merely
transparent one is not, since it still takes clicks. It is the press's own however the press showed it: a press that opens a menu or a
listbox over the point still completes.

The target's own click must then fire, or the click fails ("browser
interaction click never reached the target"), as when the press disables the
target, the target slides away from under the release, or a press swaps its icon
child. That is excused when the press handed the release on: the page still
held pointer capture at the release, the target no longer takes pointer events (a modal menu sets
`pointer-events: none` on the body), the release landed on what the press opened,
or the press removed the target (a pointerdown menu). A same-selector node in the
target's place fails ("browser interaction target was replaced during the
press"). The watch ignores events the page's own script dispatches and is
removed after every press.

A press the target accepts is also reported through a
CDP binding with a fresh token per press, so from the first click on, every
document in the session, and its same-process frames, has a
`window.__attestPressAccepted` function. If the page goes away during the press (a
navigation on pointerdown), the click succeeds only when the target was seen to get
the press, and otherwise fails ("browser interaction page went away before the
press was seen to reach the target"). The token must also come before any
navigation the target's frame requested after the watch was installed, which the
engine sees through CDP: a page that had already asked to navigate (a Save that
reloads, say) can replace the document after the old target got the press but
before its click. A navigation requested before the install fails the click
earlier, with "browser interaction failed", because the old document stops
answering. A click that navigates the page completes, and so does one where an
unrelated navigation lands between the accepted press and its release, since the
token came first. Limits:

- A control that streams in, or that the page shows, under the point between the
  press and the release counts as something the press opened, so its release
  passes; if it acts on pointerup it acts.
- A page listener that was already on `window` in the capture phase and stops
  click hides the target's click from the watch, so that click fails ("browser
  interaction click never reached the target") although the target got it.
- A frame takes the whole click without the page seeing it, so a click whose
  target is a frame, or whose center is on one, fails ("browser interaction press
  never reached the target (a frame or a page listener on window capture took
  it)"), as does a press that a frame slid over the point took.
- The watch runs in the page's own world. A page that patches the globals it uses
  (`window.addEventListener`, `Node.prototype.contains`) can capture it and make a
  missed press look accepted. Calling the binding cannot, since it never sees the
  current press's token. This needs hostile page code.
- A page listener that was already on `window` in the capture phase runs before
  the watch. One that stops pointerdown and also stops mousedown, or cancels
  pointerdown (which suppresses mousedown), hides every press: every click on that
  page fails with the same message, after its click has reached the target. One
  that also stops the release and click fails the same way, and no click reaches
  the target. One that navigates on pointerdown asks to navigate before the watch
  sees the press, so a click that navigates that way fails ("browser interaction
  page went away before the press was seen to reach the target").

A target that moves more than ten times while the pointer follows it fails
("browser interaction target moved more than 10 times while being followed");
a few streamed rows or a stepped animation finish well inside that. It waits
for transient hidden, moving or obscured targets. These checks do not establish
React hydration or application completion; use a
[`waitFor` with `hydrated`](#wait-for-browser-readiness) when needed.

### What a fill checks

Fill replaces text in textarea or input types `text` (including the default),
`search`, `email`, `url`, `tel` and `password`. It waits for visibility, enabled
state and editability; read-only controls time out. Other targets, including
contenteditable, file, checkbox/radio, date, number and range controls, fail.
Empty text clears. Unicode, whitespace and textarea newlines are kept;
browser/application transformations that prevent an exact value match fail
confirmation. It never trims, appends, presses Enter or adds a fixed settling
sleep. The input events it sends update controlled application state.

`verifyValue` is an optional boolean in the fill payload and defaults to `true`.
For controls whose input handlers distribute or transform the value, disable
the input, or remove it after input, opt out of post-fill confirmation:

```ts
import type { VerbContext, WebFillAction } from "@sageox/attest";

export const verbs = {
  async enterCode(ctx: VerbContext, body: { code: string }) {
    const fill: WebFillAction = {
      executor: "web",
      kind: "fill",
      payload: {
        selector: "#code",
        value: body.code,
        verifyValue: false,
        timeoutMs: null,
        label: "Enter the code",
      },
    };
    const filled = await ctx.dispatch(fill);
    return { typed: filled.raw.filled };
  },
};
```

This skips both post-fill target presence/readiness
and exact-value checks. Pre-input target checks, cancellation, timeouts and
actual input failures still apply; input is never retried and failures are
never suppressed. With verification disabled, `{ filled: true }` means the
target itself received the input (a trusted keydown, beforeinput or input event
on it); the driver must separately observe the product outcome. Either way, a
fill whose text went elsewhere, such as into a document that a navigation put
in place of the target's just before typing, fails ("browser fill text did not
reach the target"). The text has already gone to that other document's focused
control by then; the fill only reports it. The target counts as reached when it
saw a trusted keydown, beforeinput or input event, or its value changed. A page
listener already on `window` in the capture phase that stops those events, on a
fill that leaves the value as it was, fails the same way.

Stagehand's own locator selects a first match and re-resolves
while filling. Attest instead guards the locator with
native CSS uniqueness and node identity, rechecks before input, and refuses an
observed replacement or ambiguity after target acquisition. It activates the
page before fill: an unfocused headless Chromium page can defer focus
handlers until text insertion. Readiness observations across renderer frames
allow those handlers to run before input. Stagehand still performs the actual
click/fill. **This is not an atomic DOM transaction**: a renderer can change
between the last guard and an already-sent input command. A request already
sent to Chromium cannot be undone by cancellation.

### Cancellation, evidence and secrets

Browser dispatches share a queue. If cancellation or timeout abandons
an unsettled interaction, the browser is permanently invalidated and closed;
later dispatches in the same verb, and dispatches already queued, cannot reuse it.
No new input starts after observed cancellation.

Each dispatch records one click/fill sub-action with its authored or default
label, a cache bypass and no model usage. Screenshots follow the normal
capture policy; DOM capture is opt-in and failure-only. A screenshot is listed
only after its bytes exist. Capture failures are diagnostics and never repeat
input. An abandoned browser cannot supply a screenshot; that gap is reported.
Under `--dry-run` these actions fail explicitly.

Fill text is execution input: Attest keeps it out of generated keys, labels,
raw results, exception diagnostics, sub-action arguments and filenames. Authored
labels/selectors must also avoid embedding credentials. Captured page text is
masked for declared and learned secrets; ordinary fill values are not
registered as secrets because they may be business facts for later assertions.
Declare credentials through `session.secretNames` and backend bindings, or mark
credential-issuing REST responses `sensitiveResponse: true` to learn their values
([credential handling](browser-authenticated-rest.md#consume-issued-credentials-inside-a-driver)).
Keep credentials in session state and
pass them privately to fill, rather than exporting their values in scenario
results. Text redaction does **not** mask screenshot pixels: visible one-time
codes and other displayed credentials can appear in screenshots. Use synthetic
fixtures where pixels would disclose credentials.

### The status of the response a click caused

When the outcome to assert is the server's answer to the request the click
itself sent (a reaction, a resend, a "Send"), ask the click for it rather than
re-sending the request through the API, which would be a second request:

```ts
import type { VerbContext, WebClickAction } from "@sageox/attest";

export const verbs = {
  async react(ctx: VerbContext, body: { roomId: string }) {
    const click: WebClickAction = {
      executor: "web",
      kind: "click",
      payload: {
        selector: 'button[aria-label="React"]',
        timeoutMs: null,
        label: "React",
        awaitResponse: {
          method: "POST",
          urlPath: `/api/v1/rooms/${body.roomId}/react`,
          timeoutMs: 10_000,
        },
      },
    };
    const sent = await ctx.dispatch(click);
    // sent.raw.response: { status: 202, method: "POST", urlPath: "/api/v1/rooms/…/react", failed: false }
    return { status: sent.raw.response?.status ?? null };
  },
};
```

The executor opens a cursor on the session's network responses just before the
press and pins the FIRST request with that method and exact URL path (query
ignored) to start after that point. A request sent earlier never counts, even
when its response arrives during the wait, and a later matching request never
decides the result, even when it answers first. The click returns the pinned
request's status, a 4xx or 5xx included; `failed: true` with status 0 means it
got no response at all. If it does not answer within `timeoutMs` the click
fails with `the POST /… request the press caused got no response within N ms`;
if no matching request started at all, with `no POST /… response within N ms
after the press; requests seen: …`, listing what did arrive (query and fragment
redacted). Only the status is read: no headers, no bodies.

`urlPath` must be exactly what `URL.pathname` yields (no query, fragment, dot
segments or characters the parser escapes), or the payload is refused at once
rather than never matching. Besides the pinned request, the cursor keeps only
what explains a miss: the latest other requests, bounded in count and bytes.

### What a click sent

To check what the page sent without sending it again, name the fields in
`awaitResponse.requestFields`:

```ts
import type { VerbContext, WebClickAction } from "@sageox/attest";

export const verbs = {
  async agree(ctx: VerbContext) {
    const click: WebClickAction = {
      executor: "web",
      kind: "click",
      payload: {
        selector: "#agree",
        timeoutMs: null,
        label: "Agree to the terms",
        awaitResponse: {
          method: "POST",
          urlPath: "/consent",
          timeoutMs: 10_000,
          requestFields: ["terms_version"],
        },
      },
    };
    const pressed = await ctx.dispatch(click);
    // pressed.raw.response.requestFields: { terms_version: "2026-11" }
    return { termsVersion: pressed.raw.response?.requestFields?.terms_version ?? null };
  },
};
```

Fields are top-level keys of a JSON body, and only the named ones are kept. A field that
is absent, not a string, number, boolean or null, or longer than 1 KiB is left out, as
are all of them when the body is not a JSON object or is over 64 KiB, so assert on the value rather than
on the click completing. Values land in the run record, so a name that looks like a credential, such as `password` or `access_token`, is refused.

## Control inventory and views (per-device suites)

Two optional extras, both off unless the suite opts in. A run without them writes the
same `run.json` and `screens.json` as before.

| Config | Turns on | What each web action then records |
|---|---|---|
| `browser.runOn` | Control inventory | The controls the page offers, the controls the driver used, and what a submit sent |
| `browser.views` (`["dark", "wide"]`) | Extra screenshots | The same screen in another view, once per distinct screen per session |

`views` needs a profile to restore to, so it requires `runOn`, `device` or `devices`.

### What the inventory holds

- **Offered:** each shown, enabled control as `page`, `container`, `role` and accessible `name`.
  Ids in paths become `:id`. Controls in a banner, navigation or footer use page `*`, because
  responsive chrome is shared across pages. Identical controls collapse to one entry with `count`.
- **Used:** the control's identity read at the moment the driver clicked, typed or submitted.
  Only trusted events count, so a page script's own `dispatchEvent` is not a use, and `act` fills
  that go through script events are missed.
- **Sent:** the method, templated path and field **names** of a submit or same-host request.
- **Never read:** a field's value, a selected option, checked state, or contenteditable content.
  Names that would need one (a label wrapping a select, a referenced textbox) are skipped.

The offered read takes at most 1.5 s per action and is silently absent on failure. It is
absent on a failed or aborted action, which still report `used` and `sent` from memory.

### Views

`dark` sets `prefers-color-scheme: dark`. `wide` is the next display up: 1920x960 on a laptop, 2560x1320 on a desktop, 3440x1320 on
`desktop-large`, and landscape
844x390 on a phone. Each view is restored afterwards, always, and the page is read again:
if its structure or viewport changed, the action warns `attest.web.view-restore-drift`
(a resize handler that closes a menu does this). Prefer `dark` where either would do,
since it moves no layout box. A view failure warns `attest.web.view-capture-failed` and never
changes a verdict. View screenshots are kind `view-screenshot` and appear in `screens.json`
under a top-level `views` array linked to the capture they show.
