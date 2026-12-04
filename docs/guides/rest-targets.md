# Multiple authenticated REST origins

Register the built-in `rest-api` [executor](glossary.md#executor) once. Its
primary `baseUrl` is the scope for calls that name no target. Add `targets` for
independently authenticated services, and select a target on each call that
uses that service.

In your [app file](glossary.md#app-file):

```ts
import { restApiExecutor } from "@sageox/attest";

app.registerExecutor(restApiExecutor, {
  baseUrl: MAIL_URL,
  targets: {
    mail: { baseUrl: MAIL_URL },
    app: { baseUrl: APP_URL },
  },
});
```

In a [driver](glossary.md#driver), a REST call is a typed
[action](glossary.md#action) literal. A driver may import types only, so it
cannot call `restApiExecutor.actions.call(...)`; a small helper that fills the
unset fields keeps each call short:

```ts
import type { RestCallAction, VerbContext } from "@sageox/attest";

type Call = Pick<RestCallAction["payload"], "method" | "path"> &
  Partial<RestCallAction["payload"]>;

// Every field a call leaves out gets the value that means "not set".
const rest = (call: Call): RestCallAction => ({
  executor: "rest-api",
  kind: "call",
  payload: {
    headers: {},
    query: {},
    bodyKind: "none",
    body: null,
    timeoutMs: null,
    followRedirects: true,
    expectRedirects: null,
    ...call,
  },
});

export const verbs = {
  async startUpload(ctx: VerbContext, body: { mailToken: string; sessionCookie: string }) {
    // Credentials reach a verb through the step's body, session state or an
    // approved secret binding; they are never written into the driver.
    await ctx.dispatch(
      rest({
        target: "mail",
        method: "GET",
        path: "/messages",
        headers: { Authorization: `Bearer ${body.mailToken}` },
      }),
    );

    const tokenResponse = await ctx.dispatch(
      rest({
        target: "app",
        method: "GET",
        path: "/api/auth/token",
        headers: { Cookie: body.sessionCookie },
        followRedirects: false,
        // It issues a credential: learn it as a secret, keep it out of evidence.
        sensitiveResponse: true,
      }),
    );
    // Validate tokenResponse.raw.json against your application's response
    // schema before using it.
    const json = tokenResponse.raw.json;
    const appToken =
      json !== null && typeof json === "object" && !Array.isArray(json) ? json.token : null;
    if (typeof appToken !== "string") throw new Error("Token response schema mismatch");

    const initiated = await ctx.dispatch(
      rest({
        target: "app",
        method: "POST",
        path: "/uploads",
        headers: { Authorization: `Bearer ${appToken}` },
        bodyKind: "json",
        body: { contentType: "audio/mpeg" },
      }),
    );
    return { status: initiated.raw.status };
  },
};
```

`bodyKind` says how `body` is sent: `"json"` for an object, array or other JSON
value, `"text"` for a string sent verbatim, `"file"` for a
[session file path](rest-file-bodies.md), `"bytes"` for
[base64 bytes](rest-binary-bodies.md), and `"none"` with `body: null` for no
body.

Use the application's actual paths and payloads. `target: 'app'` also works
with an absolute `${APP_URL}/api/auth/token` path. It explicitly scopes the
Cookie to APP_URL's origin even though the primary base points at the mail service.
Calls omitting `target` still use the mail service's primary scope; an absolute APP_URL
path alone does **not** select the app credentials.

**Redirects stay on declared origins.** A followed redirect may stay on its
current origin or move to the primary `baseUrl`'s or any target's origin. A
redirect anywhere else is refused, and the call fails with the origin named.
If a service legitimately redirects to another host (object storage answering
an upload with a 307, say), declare that host as a target. Set
`followRedirects: false` to read the redirect yourself. A call whose `path` is
itself an absolute URL, such as a presigned download link, goes there
directly; only redirects are checked.

Each target accepts `baseUrl`, `defaultHeaders` and `nonSensitiveCookieNames`. Its headers start from
its own bag, empty by default; primary headers are not inherited. Per-call
headers override that bag case-insensitively. Response caps, redirect limits,
file limits and default timeouts are executor-wide. Targets do not change
`session.allowHosts`, `session.allowAllHosts`, secret approvals, or backend
secret-host bindings. Declare every destination host, including signed
object-storage destinations, in the session network policy.

A base URL can come from an approved environment name:

```ts
app.registerExecutor(restApiExecutor, {
  baseUrl: { fromEnv: 'MAIL_URL' },
  targets: { app: { baseUrl: { fromEnv: 'APP_URL' } } },
});
```

Declare plain addresses in `session.env`, or approve secret names in
`session.secretNames` and bind them in the backend configuration. Resolution
happens once at session boot against the approved environment. Merely exporting
a host variable does not approve it. Header defaults are literal strings;
there is no header interpolation and no credential store.

## Chaining calls

Consume issued tokens and signed URLs inside the verb; return verification
results rather than credentials in report data. For an initiate → signed PUT → confirm
upload flow, select `app` for authenticated initiation and confirmation; send
presigned binary PUTs with a [file body](rest-file-bodies.md) and text PUTs with
a text `body`. File bodies are never replayed, and a signed URL's query encoding
is preserved exactly. The mail service stays available for later
`target: "mail"` calls in that same session.

## Scope boundaries and validation

- Origin means scheme, host and port. Paths within a base do not narrow its
  credential scope. Relative paths follow the standard URL constructor rules,
  but a path with no scheme must stay on its base's origin: `//host/x` is
  refused as `attest.rest.invalid-call`.
- An absolute foreign first hop strips credential headers,
  even if that destination is another declared target. It does not load that
  target's defaults. Other headers are forwarded.
- Same-origin redirects keep credentials. Cross-origin redirects strip them,
  never switch profiles, and never restore credentials on a return hop.
- Headers with credential-like names and headers carrying an approved secret
  value are both stripped. A literal credential in an unrecognized custom header cannot be
  identified automatically; route custom secrets through approved bindings.
- Target names match `[a-z][a-z0-9-]*`; reserved object keys are refused. Each
  name selects exactly one base. Two names may explicitly share an origin and
  have different defaults; there is no ambiguous automatic origin lookup.
- Named bases must be absolute HTTP(S) URLs without userinfo, query or fragment.
  Literal declaration faults fail at finalization; unresolved or invalid bound
  URLs fail at session boot. Unknown call targets fail as
  `attest.rest.invalid-call` before opening a file or contacting a receiver.
- The primary `baseUrl` is required, even when every call names a
  target. If left at its built-in default it requires `ATTEST_BASE_URL`.

## Evidence

The executor id in reports stays `rest-api`. A call that names a target adds an
`attest.rest.target` diagnostic with `{ name, origin }` describing the selected
credential scope. The [request ladder](glossary.md#request-ladder) records each
actual destination separately: a signed upload to another origin still carries
the selected app scope and the object destination in its ladder. Scope evidence
is emitted on failed calls too, once a known target is selected. Unknown names
never claim a valid scope. Origins pass through ordinary redaction, which can
normalize a root URL with a trailing slash or mask a URL supplied as an approved
environment value.

A complete example is
[`tests/fixtures/rest-targets-app`](../../tests/fixtures/rest-targets-app): a
flow that goes Cookie → token → Bearer initiation → signed binary PUT → text
PUT → confirmation, then authenticates to the mail service again. It does not
run on its own:
[`tests/backends/shuru/rest-targets.tier1.test.ts`](../../tests/backends/shuru/rest-targets.tier1.test.ts)
starts the two local receivers it calls, passes their URLs in the environment
and writes its binary input file. Registering targets grants no network
access; that fixture reaches its plain-HTTP receivers on the local network by
setting `allowAllHosts: true`, and the report records that posture.

Design reference: [Playwright's API request contexts](https://playwright.dev/docs/api/class-apirequest)
provide independent defaults and origin-scoped HTTP credentials. Attest
additionally strips credentials on cross-origin request hops.

For credentials obtained by logging into the session browser, use
[`credentials: "browser"`](browser-authenticated-rest.md). Token exchanges
are written in your driver; mark issuing responses `sensitiveResponse: true` before
using the result with a named target.
When later verbs need the credential, [keep it in session state and export only
a non-secret reference](browser-authenticated-rest.md#share-issued-credentials-across-verbs).
