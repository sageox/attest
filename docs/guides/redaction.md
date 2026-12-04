# What Attest masks in evidence, and what it does not

Attest records evidence for every run: a report, diagnostics, timeline rows,
subprocess logs, HTTP ladders, a browser network log, DOM snapshots and
screenshots. This page states exactly which secrets are masked in that evidence
and where masking stops. **Masking is a safety net, not a guarantee**: keep
secrets out of what the product under test displays, and treat run artifacts as
sensitive unless you have checked them.

Bind the secrets you know in advance, and mark responses that issue
credentials with `sensitiveResponse: true`. Before you share a run, review its
screenshots, logs and recorded request bodies: web screenshots show the page
as captured, and [the evidence table](#what-is-masked-surface-by-surface) says
what each part of a run masks.

## What Attest knows is secret

Attest can only mask a value it knows, or a value with one of the
unmistakable shapes listed [below](#shapes-masked-without-being-told).

| Source | Becomes a secret | When |
|---|---|---|
| `session.secretNames` bound by the backend | the bound value, and the guest's placeholder for it; a real value a bound host echoes back is masked by the host as results and text artifacts leave the session | from session start |
| `session.env` values | the value, in evidence (not in verb `data`) | from session start |
| A `rest-api` call with `sensitiveResponse: true` | the whole body (read in full up to 4 MiB for learning, whatever `bodyCapBytes` is; a larger sensitive body fails the call); every string value in it (not object keys) and every number of 6+ significant digits, also when the body is not valid JSON; each value of a form-encoded body (`access_token=…&scope=…`); response header values of 4+ characters that are not on the ordinary list (for `Location` and `Content-Location`, the target after the origin, unless it is a short plain path; a `Content-Security-Policy` or its report-only form is not learned whole, only the URL parts below, of its `report-uri` targets and of every source with a path, whatever its scheme (`wss://h/socket/<token>`) and with none (`cdn.example.test/<token>/`)); and the parts of a compound header: a cookie's value, the path, long path segments, query values and fragment of a `Location`, `Content-Location` or other embedded URL target (`Refresh: 0; url=…`), and the query values and fragment of each `Link` target (its path is not learned: it is nearly always a paging path). Parts need 8+ characters, or 4+ when their name says they are a credential (`code`, `sid`, `token`…); a part or form value named `token_type` (or `token-type` or `tokentype`, in any letter case) is never learned (in a JSON body a `token_type` value is a string like any other, so it is learned) | from that call on, for the rest of the session |
| A `rest-api` call with `credentials: "browser"` | the value of each browser cookie it sends, and of each cookie its response sets, under the same floor as a cookie in a sensitive response: 8+ characters, or 4+ when the cookie's name says it is a credential (`sid`, `session`, `token`…). A cookie that is not HttpOnly and is listed in `nonSensitiveCookieNames` is not learned at any length. The `Cookie` request header is masked whole whatever it holds | from that call on, for the rest of the session |
| A private export or a credential shared across verbs | the value | from registration on |
| Unmistakable shapes (no registration needed) | the shapes listed in the next section | always, in evidence text |

## Shapes masked without being told

Attest masks every value it knows: bound secrets and values learned from
sensitive reads. Beyond those it masks only shapes that ordinary text does not
have. It does not guess from a name alone, except the few names that are only
ever a credential (`password`, `token`: see [Masking rules](masking-rules.md)), because evidence is read to debug a
failing test: a mask on `nextPageToken`, a form error under `new_password` or
a `cache-key` hides what the reader came for, and reaches the semantic judge's
input too.

**Attest cannot recognise every way an app prints a credential.** A joined
name (`PGPASSWORD=…`), a YAML
block value, a `name:` / `value:` pair, a Python dict repr of a nested value,
a `--password value` argument, `curl -u user:pass` and `"password" => "…"`
are all published unless the value is known. **Bind such a value as a secret,
or read it with `sensitiveResponse: true`, and check the run before you share
it.**

Masked by shape, with no registration:

- `Authorization` and `Proxy-Authorization` values with a recognised scheme
  (`Basic`, `Bearer`, `Digest` and others), and with another scheme or none
  only when the value is one generated-looking token; `Bearer <token>` in any
  text, where `Bearer` starts a word.
- `Cookie` and `Set-Cookie` values, and `session_id` pairs.
- Tokens with a recognised issuer prefix (GitHub, GitLab, Slack, `sk-`, npm, AWS access
  key ids, Stripe live keys), where the prefix starts the token.
- PEM and PGP private key blocks, and tokens in the recognised JWT and compact
  JWE formats.
- Email addresses, and URL userinfo, queries and fragments.
- A **credential pair**: a value after a name ending in `password`, `passwd`,
  `pwd`, `token`, `secret`, `apikey` or `credential(s)`, or in `api`,
  `secret`, `private` or `access` followed by `key` (`AWS_SECRET_ACCESS_KEY`;
  `STRIPE_KEY`, `signing_key`, and cursor and request names such as
  `nextPageToken` and `csrf_token` do not count), when the value looks generated: no spaces, 8+ characters, and a
  digit or 16+ characters. Under an exact name such as `password`, `token` or
  `secret`, any string value is masked unless it reads as prose, a flag or
  status word, or a path.

**These rules publish some real passwords unless they are bound as secrets:**
one under 8 characters, or under 16 with no digit, after a name that is not
one of the exact names (`DB_PASSWORD=hunter2`); an all-lower-case one of up to
16 characters even under `password` or `secret` (`secret=changeme`), except on
a command line; one that does not look generated after `name:` in a sentence
(`login password: hunter2`); a passphrase with spaces in it, under any name;
a number under a quoted name (`{"password":12345678}`); and a generated
value that starts with `/` and holds no `+` or `=`, which is read as a path
(`client_secret=/k3J…`).

A known secret is also masked in common encodings: JSON escapes, HTML
entities, percent and form encoding, and base64 for a secret of 7+ bytes
(standard or URL-safe, also wrapped at 64 or 76 columns). Base64 of UTF-16
text, base64 with spaces in it or wrapped another way (a timestamp on every
line, for example), base64 applied twice, base32 and hex are not masked.

[Masking rules](masking-rules.md) states each rule exactly, with examples of
what is and is not masked, the names and lines the rules get wrong, and how a
recorded request body is masked by field name.

`ctx.state.set` does **not** register a value. Storing a credential in state
gives it no masking.

## What is masked, surface by surface

| Evidence | Known secrets | Credential shapes | Notes |
|---|---|---|---|
| Verb result `data` in the envelope and report | ✅ strings and object keys; a number only if it equals a secret whole and has 6+ significant digits | ❌ | Value-only on purpose: business values stay intact. `env` values are not masked here. |
| Diagnostics, timeline rows, labels, LLM prompts recorded in the report | ✅ | ✅ | |
| Subprocess (CLI) logs and process snapshots | ✅, across chunk boundaries | ✅ | Terminal colour and cursor codes (CSI escape sequences such as `ESC[32m`, `ESC[0m`, `ESC[K`) are removed before masking, so a coloured name, separator or value is read as plain text: **process logs are stored without colour codes**. Other escape sequences (a window title, a hyperlink) stay as written. So does a run of more than 64 characters that only looks like one. An unfinished sequence the stream ends inside (`ESC[3`, a lone `ESC`) is left out of a process snapshot and kept as written at the end of a `run` log. A `run` log keeps the last 2 MiB of each stream. When output was dropped, the first kept line is left out too, since it may be the end of a secret. |
| `rest-api` request ladder | ✅ | ✅ | A sensitive response's body is recorded as `<private-response>`; its status text and headers are dropped. |
| Recorded request body of an operation (the `body:` a step sent, in the run record) | a private export is written as `<private:NAME>`; the runner that writes the record does not hold bound secret values | ✅ on every string value, plus the field names: see [Recorded request bodies](masking-rules.md#recorded-request-bodies) | |
| Browser network log (`web/network.jsonl`) | ✅ | ✅ | Request and response bodies are not recorded at all. |
| DOM snapshots and console logs | ✅ | ✅ | |
| Settled URLs, document responses, page routes | ✅ | ✅ query, fragment and userinfo removed | |
| `web.goto` labels, dispatch messages and failure text | ✅ | ✅ | The target's query and fragment are never recorded (`/keep#t=…` reads `/keep#<redacted>`); token-like query values and fragments (with a digit, or 20+ characters) are also masked where a browser error echoes them. |
| `screen` email screenshots | ✅ on the email's text nodes and drawn attributes | ✅ | Plus every run of 4+ ASCII digits (sign-in codes). Masked in the render tab before the screenshot; an email that cannot be masked is not captured. See the limits below for text the DOM and the screen disagree on. |
| `screen` terminal (`tui`) screenshots | ✅, also when wrapped across lines or split by a tab | ✅ | ANSI escapes are stripped before masking. Digit runs are not masked; invisible characters (zero-width, soft hyphen) inside a secret are not removed. |
| **Web page screenshots** | ❌ | ❌ | Pixels of the live page, captured as shown. |

## What is not masked

- **Web page screenshots.** A secret the page displays, a code the user typed
  into a plain text field, or a token in the address bar is in the PNG.
- **Text inside images.** A code drawn inside an inline image in an email, or
  any image on a web page, is not read.
- **Secrets Attest never learned.** A value the product generates and shows
  (a one-time password on screen, a key in an API answer read without
  `sensitiveResponse: true`) is masked only if it has one of the
  [unmistakable shapes](#shapes-masked-without-being-told), or, in an email
  screenshot, is a run of 4+ digits. A credential printed any other way is
  published.
- **One cookie from a `Cookie` header written as plain text.** A step's
  `Cookie` header is masked whole in that call's request log, but Attest does
  not learn the cookies inside it: one cookie's value that the response
  repeats on its own is published. Bind the cookie's value as a secret of its
  own and build the header from it. An environment value is masked in logs
  but not in a verb's result `data`, so it is not enough for a cookie the
  response repeats.
- **A password written into the test.** An ordinary `fill` value is not
  registered as a secret, since it may be a business fact a later step
  asserts on ([web actions](web-actions.md#deterministic-click-and-fill)). If the page holds it in its
  HTML, a failure DOM snapshot shows it. A value Attest knows (a bound secret,
  an environment value, a private export) is masked there.
- **A shape that does not start a word.** The shape rules read a token only
  where it starts: `v2_eyJ…` (a JWT or JWE after a letter, a digit, `_` or
  `-`) stays, as does an issuer-prefixed token after one.
- **A JSON-escaped line break before a shape.** Inside a JSON string that is
  recorded as text, a line break is the two characters `\n`, and the `n`
  joins the token after it: `"x\nAKIA…"` and `"out":"a\npassword=…"` are not
  masked by shape.
- **Colour codes outside process output.** Escape sequences are removed from
  subprocess logs and process snapshots only. In any other evidence text an
  escape sequence directly before a shape hides it from the shape rules.
- **A known secret split by a colour code, outside process output.** A tool
  that colours part of a secret (`abcESC[33m123ESC[0mdef`, a highlighter
  colouring a digit run) writes it in pieces. In a verb's result `data` or any
  evidence text other than subprocess logs and process snapshots, the pieces
  are published. A secret coloured as one piece is masked.
- **A token directly after an unfinished colour code.** A sequence ends at the
  first letter after its numbers, as a terminal reads it, so `ESC[` written
  directly before a token takes the token's first character (`ESC[ghp_…` is
  stored as `hp_…`, which no shape rule reads). A known secret written as
  registered is not affected: a sequence that runs into it is left in the log
  and the secret is masked whole. One of its encoded spellings (base64,
  percent-encoding, JSON escapes) directly after `ESC[` loses its first
  character the same way, and the rest is published.
- **Escape sequences other than colour and cursor codes.** Only CSI sequences
  that start with `ESC[` are removed. `ESC(B` (which `tput sgr0` writes), an
  OSC sequence (a window title, a hyperlink) and the one-byte C1 form of CSI
  stay in process output. A known secret that one of them splits is published
  in its two parts, and a token directly after one that ends in a letter
  (`ESC(Bghp_…`) is not read by the shape rules.
- **Commands that are not a plain run of assignments.** A Dockerfile
  `RUN API_KEY=… npm ci`, an assignment inside `sh -c '…'`, one after a
  shell-trace `+` or an `env` prefix, a chain whose first name is in lower or
  mixed case, and one after a quoted, `$(…)` or backslash-escaped value with a
  space in it are read as sentences, not as command lines (see [what the pair rule gets
  wrong](masking-rules.md#what-the-pair-rule-gets-wrong)).
- **Authorization under another environment name.**
  `REDIRECT_HTTP_AUTHORIZATION:` and `HTTP_X_AUTHORIZATION:` are not read as
  the header, and neither is `"HTTP_AUTHORIZATION" => "Basic …"` (a Ruby
  `inspect` or PHP `print_r` of the request environment), which has no `:` or
  `=` after the name.
- **Compound names with no confirmation suffix.** `secret_key_base`,
  `tokenValue`, `authCode` and `password12` are not credential names, in text
  or in a recorded body. Nor are `password_2` and `password_confirmed`. In
  text, a suffix in another spelling (`passwordCONFIRM`, `passwordconfirm`)
  is not read either.
- **A JWE that is not one unbroken token.** A compact JWE whose IV, ciphertext
  or tag is under 10 characters, one wrapped across lines, and one whose dots
  are percent-encoded (`%2E`) are not masked by shape.
- **Derived values.** A secret that a driver hashes, slices, hex-encodes,
  base64-encodes twice or upper-cases is a different string. So is the base64
  of a secret under 7 bytes: its encoding is too short to tell from ordinary
  base64. (A secret with text added around it, or in any of the encodings
  above, is still masked.)
- **A changed letter case.** A secret the app echoes back in a different
  letter case (upper-cased, for example) is not masked.
- **Short values.** A numeric credential of fewer than 6 significant digits
  inside a sensitive response is not learned (a body that is only that number
  is, since the body is learned whole), nor is a compound-header part under 8
  characters unless its name says it is a credential. The same floor holds for
  a browser cookie on a `credentials: "browser"` call: a real cookie value
  under 8 characters, under a name that does not say credential (`ref=ab12cd`),
  is masked inside the `Cookie` header, but is not learned from that cookie:
  where an app echoes it on its own it is published, unless Attest knows the
  same value from another source. A bound numeric secret
  with a leading zero (`048291`) that a host echoes back as a JSON number
  (`48291`) is not matched.
- **A bound secret that contains a plain environment value.** If a
  `session.env` value also occurs inside a secret bound to a host (env
  `TIER=pro`, secret `prefix-pro-…`) and that host echoes the secret back,
  the environment value's part is masked and the rest of the secret is
  published ([#6](https://github.com/sageox/attest/issues/6)). Don't pass a piece of a bound secret as a plain
  environment value.
- **A multi-line secret cut by a `run` log's size cap.** A `run` log keeps the
  last 2 MiB of a stream and leaves out the line the cut fell in. A secret of
  several lines (a PEM key) that the cut falls inside keeps its later lines.
- **Cut very short.** A secret a cap cuts to fewer than 8 characters is
  published as that short prefix.
- **Cut in a way Attest does not recognise.** Attest treats the end of the
  text, and `…` before a truncation marker, as a cut. A secret cut short any
  other way (by `...`, a line break, a closing quote with no ellipsis, or in
  the middle of a multi-byte character) may show its leading part.
- **Codes and secrets the DOM and the screen disagree on.** Email captures
  mask the email's text as the DOM holds it. A sign-in code or secret split by
  zero-width characters or soft hyphens, by a hidden or clipped span, or
  between an attribute and the text beside it, a code in non-ASCII digits, and
  CSS that reorders or transforms text (bidi overrides, `text-transform`,
  emphasis marks, selectors that reveal text after masking) can be drawn in
  clear. One-time codes are short-lived test data and such markup has to be
  written on purpose, so these are stated limits.
- **What Attest sends to a model.** `act` and `extract` send the page and your
  instruction to the configured model provider, and that copy is not masked. A
  secret typed into a non-password field (for example an `act` variable)
  appears in the next page snapshot and can reach your model provider. A value
  typed into a password field is not in the snapshot, which shows one bullet
  per character, so its length is. Attest does not enforce this: it is how
  Chromium reports a password field, and
  [`tests/browser/model-snapshot-password.test.ts`](../../tests/browser/model-snapshot-password.test.ts)
  checks it against the Stagehand and Chromium versions in use. A field that a
  show-password control has switched to plain text is a plain field. The `judge` executor sends the compared texts and its
  criterion (or your custom prompt). It masks the approved secret values it
  knows out of those. Two things still reach the model provider: a real value that a
  bound host echoed back into the VM, which the report shows as masked but the
  judge inside the VM cannot recognise, and plain environment values, which are
  sent as they are. Assume a program running in the VM can obtain the real
  value of a secret bound to a host it can reach, and bind only secrets you
  would accept that code using: test-only keys with spending limits, rotated
  after exposure (see the
  [threat model](../security/threat-model.md#must-tier-credentials-and-your-machine-or-ci)).
  `act` and `extract` are not masked this way (see above).
- **Your own writes.** Files a driver writes outside Attest's evidence writer
  are written as given.

## Masking can over-mask

A secret is replaced wherever its text occurs, for the rest of the session. A
short or common string learned from a sensitive response (an id, `public`,
`chunked`) is masked in every later record, including object keys in verb
results. Keep sensitive reads narrow, and expect `<redacted-secret>` where such
a value appears.

A browser cookie learned on a `credentials: "browser"` call is masked the same
way. Short flag cookies (`cc=1`, `lang=en`) are not learned, so they leave
later evidence readable. A longer cookie that is not a credential (a
`theme=solarized` preference) is learned and masked wherever its text occurs;
if it is not HttpOnly, list its name in `nonSensitiveCookieNames` to keep it
readable.

A recorded body is masked by field name, whatever the field holds, so a
validation error echoed under a credential or confirmation name
(`"password_confirmation":["doesn't match Password"]`) is recorded as
`<redacted>` too.

A session that learns thousands of values with the same opening (one sensitive
response listing about 4,300 links on one origin, for example) can also mask
clean values in later results
([#7](https://github.com/sageox/attest/issues/7)).

## Markers

| Marker | Means |
|---|---|
| `<redacted-secret>` | a known secret, or a whole text past the masking work budget |
| `<redacted>`, `<redacted-auth>`, `<redacted-jwt>`, `<email>` | an unmistakable shape |
| `<private-response>` | the body of a `sensitiveResponse: true` call |
| `•` | a masked character in a screenshot |

## Before you share a run

Run reports, screenshots and logs can still hold whatever the product showed.
Review them before attaching them to a public issue, and never publish run
artifacts from real customer data.
