# What `web.*` actions guarantee

Web support is **experimental**. This page says what a `completed` web action
proves, what it does not, and what Attest reports when it cannot tell. The rule
behind every row: within the supported subset, a web action never reports
`completed` for something that did not happen. When Attest cannot confirm an
action, it reports `failed` or `timeout` instead, with a message that says why.

The deterministic actions (`click`, `fill`, `press`, `goto`, `waitFor`,
`waitForURL`, `inspect`, `setInputFiles`) make no model calls. `act` and
`extract` are model-driven and carry weaker guarantees.

## Supported subset

- One Chromium page driven by the local guest browser. A tab or popup the page
  opens is not followed: actions stay on the page Attest leased.
- Targets named by **one native CSS selector** that matches exactly one element
  in the page's **main document**. Frames, shadow roots, XPath and text
  selectors are outside the subset.
- Left-button single clicks; `fill` on `textarea` and text-like `input` types
  (`text`, `search`, `email`, `url`, `tel`, `password`).

## What `completed` means

| Action | `completed` proves | It does not prove |
|---|---|---|
| `click` | The target was the only match, visible, enabled and stable for two frames; the press was hit-tested on it and landed on it; no other control got the press; no control that was already showing and taking pointer events when the press landed got the release; and the target's own `click` event fired, unless the press itself handed the release on (it opened a menu or listbox over the point, held pointer capture at the release, took pointer events from the target, or removed the target). | That the application acted on the click. Assert the outcome with a following read. |
| `fill` | The target was the only match, editable and focused when typing started, and the target itself received the input (a trusted keydown, beforeinput or input event on it, or a change in its value). With `verifyValue` (the default), the control also holds exactly the requested value afterwards. | With `verifyValue: false`, that the value stayed in the control (an input handler may spread or clear it). |
| `press` | The browser accepted one trusted key press on whatever had focus. | Which element had focus, or what the key did. |
| `goto` | The main frame navigated to the URL and settled; with `documentHeaders`, the reported status and headers belong to the settled main document. | That the page is ready for interaction. Use `waitFor`. |
| `waitFor` / `waitForURL` | The condition held in the live page within the deadline. A condition that never held is reported as a `timeout`. | Anything after the moment it held. |
| `inspect` | The reported facts were read from the live page. | — |
| `setInputFiles` | The file input holds the one named file. | That a form submitted or an upload finished. |
| `act` / `extract` | The model reported the step done, or returned data that matches the schema. A model can be wrong: `act` reports `failed` when the model says it failed, but a model that claims success wrongly is not detected. | Correctness. Follow model steps with a deterministic read before relying on them. |

## When Attest reports a failure instead

A click fails loudly, naming only the element's tag, id, role and test id (never
page text), when:

- the press would land on another element, or a frame takes it;
- the release lands on another control that was already showing when the press
  landed (a menu item that slid under the pointer, for example). That control's
  pointerup and click are cancelled before its own handlers run, so it does not
  act, unless a page listener already on `window` in the capture phase acts on
  it first;
- the target's click never fires (its press disabled it, it slid away, its
  content was swapped mid-press), or a same-selector node replaced it during the
  press;
- the page navigated away before the press was seen to reach the target;
- the target kept moving after ten corrective pointer moves.

A fill fails loudly when the target never received its text ("browser fill text
did not reach the target").

A target that is not there yet, or is hidden, disabled, covered or moving, is
waited for until the action deadline, then reported as a `timeout`. A target that
was found and then disappears, is replaced, or gains a second match fails at
once ("browser interaction missing", "replaced" or "ambiguous").

## Known limits

- **Not atomic.** The page can change between the last check and an input
  command already sent to the browser. The checks above catch the cases listed;
  others can still slip through, and the next step's own check is the backstop.
- A control that **streams in or is shown** under the pointer between a click's
  press and its release counts as something the press opened, so its release is
  allowed and, if it acts on pointerup, it acts.
- A page listener already registered on `window` in the capture phase that stops
  pointer or click events hides them from Attest. The click then **fails** even
  though the target got it; it never reports a false success.
- A fill whose text went elsewhere (a navigation replaced the target's document
  just before typing) fails, but the text has already reached that other
  document's focused control. Attest reports it; it cannot take it back.
- **Pages cannot use or read back a bound secret.** This is how the bundled
  Shuru backend runs the browser. The session's browser does
  not trust the proxy that carries secrets, so it refuses the connection that
  would carry one: a page's HTTPS navigation, `fetch`, WebSocket or worker
  request on that connection, to a host named in a secret binding, fails with a
  certificate error (`net::ERR_CERT_AUTHORITY_INVALID`). A page may still
  connect to a bound host in other ways (for example plain HTTP, another port
  or the host's IP address), but never with the secret attached. An app whose
  browser code needs a bound host with its secret fails at that call. Either take the host out
  of the binding, or make the call from the server side: your app's backend, or
  a [REST step](rest-targets.md), which runs outside the page and still reaches
  bound hosts. A session whose `baseUrl` is HTTPS on the default port and is itself on a bound host is refused
  before it starts, with a message that names the secret (see the
  [threat model](../security/threat-model.md#1-system-under-test--the-browser-and-model-in-the-vm)).
- Attest's checks run in the page's own JavaScript world. Page code written to
  deceive a test, for example by patching `window.addEventListener` or
  `Node.prototype.contains`, can make a missed click read as completed. Attest
  tests your own application; it does not defend against a page built to fool it.

For the mechanics and every failure message, see
[Web actions → Deterministic click and fill](web-actions.md#deterministic-click-and-fill).
