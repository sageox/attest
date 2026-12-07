# Screens a browser does not show

Attest records a web screenshot after every web action. Steps that read an email
or run a command have no browser page, so they leave no picture. The `screen`
[executor](glossary.md#executor) gives them one.

| Kind of screen (`surface`) | Driver hands over | Grouped in `screens.json` by |
|---|---|---|
| `email` | `key`, `subject`, `html` | `/mail/<key>` and the masked subject |
| `tui` | `command`, `text`, `columns`, `rows` | the command line and the first non-empty line |

Here `surface` is a field of the capture that names the kind of screen. It is
not the [surface](glossary.md#surface) a driver is registered under.

## Register and capture

Register it once in your app file, beside your other executors:

```ts
import { screenExecutor } from "@sageox/attest";

app.registerExecutor(screenExecutor);
```

Then a [driver](glossary.md#driver) records what its step showed. The capture
joins that step like a web screenshot, in the report's evidence and in
`screens.json`:

```ts
import type { ScreenCaptureAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async showSignInEmail(ctx: VerbContext, body: { subject: string; html: string }) {
    const email: ScreenCaptureAction = {
      executor: "screen",
      kind: "capture",
      payload: {
        surface: "email",
        key: "sign-in-code",
        subject: body.subject,
        html: body.html,
        rowLabel: null,
      },
    };
    const captured = await ctx.dispatch(email);
    return { captured: captured.raw.captured };
  },

  async showStatus(ctx: VerbContext, body: { text: string }) {
    const terminal: ScreenCaptureAction = {
      executor: "screen",
      kind: "capture",
      payload: {
        surface: "tui",
        command: "mytool status",
        text: body.text,
        columns: 100,
        rows: 30,
        rowLabel: null,
      },
    };
    const captured = await ctx.dispatch(terminal);
    return { captured: captured.raw.captured };
  },
};
```

`key` and `rowLabel` are `null` when you have none; `rowLabel` names the
capture's row in the report.

A dispatched capture never throws. Input the contract refuses (a bad `key`, a
body over 2 MiB, more than 200 rows) is a failed dispatch with an
`attest.screen.invalid-capture` diagnostic. (Host code that builds the action
with `screenExecutor.actions.capture` gets a thrown error for the same input,
before anything is dispatched.) One that cannot be masked or
rendered is a failed sub-action row with an `attest.screen.render-failed`
warning. Under `--dry-run` nothing is rendered.

Registering `screenExecutor` gives every session a render-only browser: it
draws captures and never navigates, calls a model, or reaches the network. A
`cli` run's `screen: true` draws with it too, so register `screenExecutor`
for those pictures.

Under `--dry-run`, or on a backend that cannot launch a browser, the action
completes with `captured: false`, and no warning says so.

<details><summary>How rendering and masking work</summary>

- The runtime draws the screen in a separate tab of the session's browser. That
  tab runs no script and reaches no network, and the scenario's page is never
  touched.
- What is drawn is masked first: session secrets and credential shapes, as in
  all other evidence, and, in an email, every run of four or more digits. A
  sign-in code shows as bullets, grouped or not (`832 491` becomes `••• •••`).
- An email is masked in the tab, on the text the browser draws: text split
  across tags (`832<b>491</b>`) or one digit per cell is still one run. CSS
  that draws text (`content`, `quotes`, list counters) is removed first.
- If the email cannot be masked, nothing is captured. Images are not read, so
  a code drawn inside an inline image is not masked.
- An email renders 640 px wide at its own height. A terminal renders as a dark
  monospace panel, `columns` by `rows` cells; ANSI escapes are stripped.
- `key` is a lowercase slug (`[a-z0-9-]`, 1 to 64). Without one, the subject is
  slugged, so data in a subject can split one template into several screens.

</details>

## Settled, badge-free web screenshots

Before each web evidence screenshot the executor waits, bounded, for the page
to look finished, and hides development overlays for that screenshot only.

| Waits for | Gives up after |
|---|---|
| `document.readyState === "complete"` and no request in flight for 250 ms | 1.5 s |
| no `busySelectors` match on screen | 2 s |
| every finite animation finished (infinite ones, like a skeleton pulse, are skipped; so is one whose run, after its start delay, lasts over 1 s) | 1 s more |

A capped wait still takes the screenshot and records an
`attest.web.capture-unsettled` info diagnostic naming what was still pending.
An animation skipped for its length is never waited for, but if it is still
running at the screenshot the diagnostic names it as `long-animations`, so a
frame taken mid-celebration never reads as settled. A content fade that lasts
over 1 s is photographed mid-fade.

Both lists are web executor config. A list you set replaces its default, so
spread the default to extend it:

```ts
import { DEFAULT_BUSY_SELECTORS, webExecutor } from "@sageox/attest";

app.registerExecutor(webExecutor, {
  capture: {
    busySelectors: [...DEFAULT_BUSY_SELECTORS, ".animate-pulse"],
    hideSelectors: ["nextjs-portal"],
  },
});
```

Defaults: `busySelectors` is `['[aria-busy="true"]']` and `hideSelectors` is
`["nextjs-portal"]`, the Next.js development badge.
