# Browser sign-in for REST calls

Set `credentials: "browser"` on a REST call to borrow the session browser's
cookies for the selected REST origin. The request is sent by the built-in
`rest-api` [executor](glossary.md#executor) itself and produces the usual
[request ladder](glossary.md#request-ladder). It does not run `fetch` in the
page or expose the cookie jar to the [driver](glossary.md#driver).

```ts
import type { RestCallAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async readProtected(ctx: VerbContext) {
    const action: RestCallAction = {
      executor: "rest-api",
      kind: "call",
      payload: {
        target: "app",
        credentials: "browser",
        method: "GET",
        path: "/protected",
        headers: {},
        query: {},
        bodyKind: "none",
        body: null,
        timeoutMs: null,
        followRedirects: true,
        expectRedirects: null,
      },
    };
    const response = await ctx.dispatch(action);
    return { status: response.raw.status };
  },
};
```

Register `app` under the executor's `targets`; see [REST targets](rest-targets.md).
Navigate the session's browser to that origin and complete your application's
login first, with the web executor registered as usual. This option does not
launch a browser or widen network permissions. With no browser, a closed
browser, or under `--dry-run`, the action fails.

The browser's current page, selected target and request must share an HTTP(S)
origin (scheme, hostname and port). Absolute foreign first hops and cross-origin
redirects fail **before transmission**; they never select another target or borrow
that destination's cookies. An explicit `Cookie` header cannot be combined with
browser credentials. Other REST calls keep their own target defaults.
A missing applicable cookie does not invent authentication: the server can return
401, and the driver must check HTTP status as usual.

Chromium selects cookies for each URL, including HttpOnly, host-only/domain,
path, Secure and expiry rules. Same-origin redirects reread the jar, so response
`Set-Cookie` changes apply to the next hop and subsequent browser work. Cookie
rotation and deletion update the same jar. Domain-scoped response cookie updates
require HTTPS: a scoped cookie read cannot safely check sibling hosts for Secure
cookies that an insecure Domain update could shadow. Plain-HTTP host-only updates
are supported and cannot overwrite applicable Secure cookies. Cookies are never copied to another
session. Cookie reads, writes, transmission and response reads share the call's
abort signal and deadline. Cancellation discards late cookie reads; an already
submitted cookie write may have been applied by Chromium, just as response
headers received before cancellation may already have updated a browser cookie.

SameSite is deliberately conservative: these calls represent same-origin
requests from the current top-level page, not top-level navigations or third-party
subresources. Thus Strict/Lax cookies can apply without inventing a cross-site
initiator. Cross-site authentication and partitioned cookies are unsupported;
a selected partitioned cookie or `Partitioned` response cookie fails explicitly.
Concurrent browser navigation can make a call fail its origin check. It cannot
switch the credential source to the new page's origin.

## Preserve non-sensitive business cookie values

By default, values read from browser cookies or accepted from REST `Set-Cookie`
responses are registered as session secrets. This also masks matching text in
verb results and exports. A value under 8 characters is not registered (under 4
when the cookie's name says it is a credential, such as `sid` or `token`), so
a flag cookie like `cc=1` does not mask `1` everywhere; see
[what Attest masks](redaction.md#what-attest-knows-is-secret). If an application stores ordinary business data in a
cookie, declare its exact, case-sensitive name in that REST scope's config:

```ts
const restConfig = {
  baseUrl: { fromEnv: "APP_BASE_URL" },
  nonSensitiveCookieNames: ["last_workspace"],
  targets: {
    app: {
      baseUrl: { fromEnv: "APP_BASE_URL" },
      nonSensitiveCookieNames: ["last_workspace"],
    },
  },
};
```

The list applies only to the resolved `baseUrl` origin (scheme, hostname and
port), including same-origin redirects. Named targets have independent lists;
they do not inherit the primary list, even at the same origin. Declare the list
on whichever scope your calls select. This preserves a team ID inside a returned
invite URL without changing the cookies sent to the server.

Only explicitly listed, non-HttpOnly cookies qualify. HttpOnly cookies and
undeclared cookies remain protected; JavaScript access alone does not establish
that a cookie is non-sensitive. Cookie and Set-Cookie headers remain masked in
evidence. The declaration only skips learning that cookie value: it cannot undo
protection from a secret binding, another credential cookie, or a
`sensitiveResponse`. Classify cookies before the session starts; previously
learned values remain protected for the rest of that session.

## Consume issued credentials inside a driver

The engine does not know token endpoints, application schemas, JWTs, refresh
rules, polling or recording operations. Mark a credential-issuing response with
`sensitiveResponse: true`. Its body and response headers are suppressed in the
ladder, while ordinary `raw.body`/`raw.json` remain available inside the verb
(file uploads still redact their raw result). Its string
values are added to the session's value masking so a newly issued opaque token
is protected even though it was never an approved environment secret. Private
response values can over-mask later business text; use the option for credential
responses, not every ordinary API response. A bounded session masking registry
refuses further private values on exhaustion rather than evicting old secrets.

Here is a complete driver for an application whose token endpoint returns
`{ token: string }`:

```ts
import type { RestCallAction, RestCallRaw, VerbContext } from "@sageox/attest";

async function call(
  ctx: VerbContext,
  input: Partial<RestCallAction["payload"]> & { path: string },
): Promise<RestCallRaw> {
  const action: RestCallAction = {
    executor: "rest-api",
    kind: "call",
    payload: {
      target: "app", method: "GET", headers: {}, query: {},
      bodyKind: "none", body: null, timeoutMs: null,
      followRedirects: false, expectRedirects: null,
      ...input,
    },
  };
  const result = await ctx.dispatch(action).catch(() => {
    // Transport errors can contain credentials or private response details.
    throw new Error("Application request failed");
  });
  if (result.status !== "completed" || result.raw.status !== 200)
    throw new Error("Application request failed");
  if (result.raw.truncated) throw new Error("Application response was truncated");
  return result.raw;
}

export const verbs = {
  async readStatus(ctx: VerbContext) {
    const issued = await call(ctx, {
      path: "/api/auth/token",
      credentials: "browser",
      sensitiveResponse: true,
    });
    const body = issued.json;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        typeof body.token !== "string" || body.token.length === 0)
      throw new Error("Token response schema mismatch");

    const response = await call(ctx, {
      path: "/api/status",
      headers: { Authorization: `Bearer ${body.token}` },
    });
    const status = response.json;
    if (!status || typeof status !== "object" || Array.isArray(status) ||
        Object.keys(status).length !== 1 || typeof status.ready !== "boolean")
      throw new Error("Status response schema mismatch");
    return { ready: status.ready };
  },
};
```

Validate response schemas without embedding payloads in thrown errors. Return
business summaries, not raw credentials, responses or copies of the cookie jar.
Do not place credentials in browser DOM, URLs or action labels: pixel evidence
cannot be text-redacted. Session masking protects exact learned strings, not
arbitrary encodings or fragments that a driver derives from them.

Evidence retains actual method, safe destination, HTTP status and per-hop
`credentialScope: { source: "browser", origin, cookieAttached }`. Refused hops
have status zero and `failure: "refused"`; no HTTP request reached that destination.
Transport failures retain the attempted hop. Private response bodies appear as
`<private-response>`. Cookie/authorization values are redacted before emission.

## Share issued credentials across verbs

Keep the credential in session state and export only a non-secret reference.

**Exports** carry a verb's returned scalar data into the inputs of later
operations, in the same or another [step definition](glossary.md#step-definition).
The [runner](glossary.md#runner) reads them from the already-redacted
[envelope](glossary.md#envelope), so returning a secret
does not provide a way to export its original value. **Session state** keeps JSON
values inside the live session for later verbs to read through `ctx.state.get`.
It is separate from returned data and is not automatically included in envelopes.
Use exports for the reference and safe validation results; use state for the
credential and its owning origin/team.

### Two verbs, one session

This driver starts with the same `call` helper as the one above. Save it as
`tokens/team-token.ts` under the `web` surface's driver root, which makes its
address `web / tokens/team-token`. In this generic application, `app` must target the
same origin as `ctx.session.baseUrl`; the browser is already signed in there.
The authored mint endpoint returns HTTP 200 with exactly
`{ token: string, teamId: string }`, and the status endpoint returns HTTP 200
with exactly `{ ready: boolean }`. Adapt these checks to your real API contract.

```ts
import type { RestCallAction, RestCallRaw, VerbContext } from "@sageox/attest";

async function call(
  ctx: VerbContext,
  input: Partial<RestCallAction["payload"]> & { path: string },
): Promise<RestCallRaw> {
  const action: RestCallAction = {
    executor: "rest-api",
    kind: "call",
    payload: {
      target: "app", method: "GET", headers: {}, query: {},
      bodyKind: "none", body: null, timeoutMs: null,
      followRedirects: false, expectRedirects: null,
      ...input,
    },
  };
  const result = await ctx.dispatch(action).catch(() => {
    // Transport errors can contain credentials or private response details.
    throw new Error("Application request failed");
  });
  if (result.status !== "completed" || result.raw.status !== 200)
    throw new Error("Application request failed");
  if (result.raw.truncated) throw new Error("Application response was truncated");
  return result.raw;
}

const STATE_PREFIX = "web/tokens/team-token/";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applicationOrigin(ctx: VerbContext): string {
  try {
    const url = new URL(ctx.session.baseUrl ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error();
    return url.origin;
  } catch {
    throw new Error("Token flow requires the declared application origin");
  }
}

function teamInput(input: unknown): string {
  if (!object(input) || typeof input.teamId !== "string" || !input.teamId.trim())
    throw new Error("Token flow requires a team id");
  return input.teamId;
}

function tokenReference(value: unknown): number {
  // Exports are stringified; accept canonical decimals without coercing
  // booleans, whitespace, leading zeros or exponential notation into handles.
  const reference = typeof value === "string" && /^[1-9][0-9]*$/.test(value) &&
      String(Number(value)) === value
    ? Number(value) : value;
  if (typeof reference !== "number" || !Number.isSafeInteger(reference) || reference <= 0)
    throw new Error("Token reference must be a positive safe integer");
  return reference;
}

function resolveToken(ctx: VerbContext, reference: number, teamId: string): string {
  const stored = ctx.state.get(`${STATE_PREFIX}${reference}`);
  if (!object(stored) || Object.keys(stored).length !== 3 ||
      typeof stored.token !== "string" || !stored.token.trim() ||
      typeof stored.origin !== "string" || typeof stored.teamId !== "string")
    throw new Error("Token reference is unavailable in this session");
  if (stored.origin !== applicationOrigin(ctx))
    throw new Error("Token reference belongs to a different application origin");
  if (stored.teamId !== teamId)
    throw new Error("Token reference belongs to a different team");
  return stored.token;
}

export const verbs = {
  async mint(ctx: VerbContext, input: unknown) {
    const teamId = teamInput(input);
    const origin = applicationOrigin(ctx);
    const counter = ctx.state.get(`${STATE_PREFIX}counter`) ?? 0;
    // Stay within exact integer arithmetic so a new reference cannot round
    // back to an existing one and overwrite its credential.
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) ||
        counter < 0 || counter >= Number.MAX_SAFE_INTEGER)
      throw new Error("Token reference counter is unavailable");

    const issued = await call(ctx, {
      method: "POST",
      path: `/api/teams/${encodeURIComponent(teamId)}/tokens`,
      credentials: "browser",
      sensitiveResponse: true,
    });
    const body = issued.json;
    if (!object(body) || Object.keys(body).length !== 2 ||
        typeof body.token !== "string" || !body.token.trim() ||
        typeof body.teamId !== "string" || body.teamId !== teamId)
      throw new Error("Token response schema or owning team mismatch");

    const reference = counter + 1;
    // The daemon serializes verbs in a session. Keep allocation in this verb;
    // detached background work must not race this read/increment/store sequence.
    ctx.state.set(`${STATE_PREFIX}${reference}`, { token: body.token, origin, teamId });
    ctx.state.set(`${STATE_PREFIX}counter`, reference);
    return { reference, tokenValid: true, teamMatches: true };
  },

  async readStatus(ctx: VerbContext, input: unknown) {
    const teamId = teamInput(input);
    if (!object(input)) throw new Error("Token reference input is required");
    const token = resolveToken(ctx, tokenReference(input.reference), teamId);
    const response = await call(ctx, {
      path: `/api/teams/${encodeURIComponent(teamId)}/status`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const status = response.json;
    if (!object(status) || Object.keys(status).length !== 1 ||
        typeof status.ready !== "boolean")
      throw new Error("Status response schema mismatch");
    return { ready: status.ready };
  },
};
```

The minting verb validates the real response before storing anything or returning
success. Here `tokenValid` means a nonblank token string passed the authored
schema; it does not prove the server will accept it. `readStatus` separately
checks use of that credential. Both verbs use fixed, bounded error messages
without echoing inputs, stored records or response payloads.

The mint business action exports the reference and can also export validation results:

```yaml runspec=fast
version: 2
source: {kind: action, id: mint-team-token}
operations:
  - call: {surface: web, module: tokens/team-token, verb: mint}
    body:
      teamId: $TEAM_ID
    exports:
      TOKEN_REFERENCE: .data.reference
      TOKEN_VALID: .data.tokenValid
      TOKEN_TEAM_MATCHES: .data.teamMatches
    assert:
      - expr: .status == "completed"
        check: the mint request completed
      - expr: .data.tokenValid == true
        check: the issued credential passed the response schema
      - expr: .data.teamMatches == true
        check: the response belongs to the requested team
```

A later verification passes the reference as ordinary input:

```yaml runspec=verification
version: 2
source: {kind: verification, id: read-team-status}
operations:
  - call: {surface: web, module: tokens/team-token, verb: readStatus}
    body:
      teamId: $TEAM_ID
      reference: $TOKEN_REFERENCE
    assert:
      - expr: .status == "completed"
        check: the credential-backed request completed
      - expr: .data.ready == true
        check: the team is ready
```

These are the [RunSpec](glossary.md#runspec) fences only; put each in a step
definition with its aliases (see [Getting started](getting-started.md#6-how-one-step-works-under-the-hood)
and [`examples/scorekeeper/acceptance/verifications/displayed-score.md`](../../examples/scorekeeper/acceptance/verifications/displayed-score.md)).
An earlier step supplies `$TEAM_ID`. Bind both steps to the **same persona** in
the same scenario instance. The validation booleans expose the checked facts
without exposing the underlying credential.

### Why the reference is numeric

`sensitiveResponse: true` learns every string value in the parsed response,
including ordinary names, ids and scope text, every number of six or more
significant digits, the response body and its response header values. Its status text is not learned, nor are ordinary
headers such as `Content-Type`, `Date` and `X-Request-Id`, or values too short to
be a credential. Empty/whitespace-only values are ignored. A string reference such
as `"acceptance-token"` can collide with a returned name and be masked before it
can be exported. Return the reference as a small JSON number (fewer than six
significant digits): value masking replaces a number only when it equals a
secret exactly and is credential-length, so a small numeric reference is never
masked. Keep it numeric until it is exported.

Exports stringify scalars: `.data.reference` equal to `1` exports as `"1"`,
and a later `reference: $TOKEN_REFERENCE` supplies that **string** to the verb.
Likewise `true` exports as `"true"`. Substitution replaces whole-string `$NAME`
leaves, not placeholders embedded inside larger strings. The parser above accepts
both a direct numeric input and the exported canonical decimal string, then checks the
positive safe-integer range before looking up the state key.

Numeric references avoid string-value collisions, not all over-masking. The
daemon also masks returned object keys: a sensitive response string equal to
`"reference"` can mask that field name and make `.data.reference` unavailable.
Safe business strings can also be masked. This pattern works within
redaction; it is not an exemption from it.

### State lifetime and secrecy limits

`ctx.state` is ordinary **plaintext process memory**, shared by all driver verbs
in the same live session, including verbs in different modules or surfaces. It
is not a vault, persistent storage or an authorization boundary. Namespaced keys
avoid accidental collisions; origin/team checks catch inappropriate reuse, but
other driver code in that session can read or replace the same values. The
application server still owns authorization.

The runner creates a separate session for each distinct persona in a scenario
instance. Exports are shared across those personas; their `ctx.state` maps are
not. Passing a reference to another persona does not transfer the credential.
The same number can even identify a different record in that other session, so
a local lookup is not proof of cross-session identity. Cross-session/persona
secret sharing, cross-scenario reuse and recovery after session disposal or a
daemon restart are unsupported by this pattern (for another persona, see
[private exports](#hand-a-credential-to-another-persona-private-exports)). A new
session has new state.

**`ctx.state.set` does not register a value for redaction.** Storage and sensitivity
declarations are separate. In this example the REST mint call learns the
secret through `sensitiveResponse: true` before the driver stores it. Merely
putting an unrelated credential in state gives it no learned-secret masking.

Keep credentials out of returned data, diagnostic text (including logs, errors
and timeline entries), URLs, labels and captured UI. Use them only inside the
consuming verb's credential-bearing request fields. Text masking does not protect
screenshot pixels or arbitrary transformed secrets, encodings or fragments.
The learned-value registry is session-local and bounded; it refuses additions
on capacity exhaustion rather than dropping previously learned secrets. State
storage neither changes that bound nor turns off export redaction.

For the related pattern of retaining a session-owned process handle between
verbs, see [CLI commands that keep running](live-cli-processes.md).

## Hand a credential to another persona: private exports

When another persona must USE the credential (a guest joining with the host's
room token), hand it over privately. The producing verb calls
`ctx.exportPrivate(key, value)` and returns only business data:

```ts
async readInvitation(ctx: VerbContext) {
  const issued = await call(ctx, { path: "/api/rooms/current", sensitiveResponse: true });
  const token = parseJoinToken(issued.json); // your schema check
  ctx.exportPrivate("joinToken", token);
  return { invited: true };
}
```

The RunSpec binds the key to a scenario name, and a later step of any persona
uses it in its body like any export:

```yaml
operations:
  - call: { surface: web, module: room, verb: readInvitation }
    exports:
      JOIN_TOKEN: { private: joinToken }
```

```yaml
operations:
  - call: { surface: web, module: phone, verb: join }
    body: { joinToken: $JOIN_TOKEN }
```

What the engine guarantees:

| Where the value could go | What happens |
|---|---|
| The producing verb's envelope, report, events | Never there: it leaves beside the envelope. It is a secret of the producing session from the call on, so a copy the verb also returns or logs is masked. |
| The run's exports bag | Never there. The runner keeps private exports in host memory for the scenario instance only. |
| The consuming step's recorded body | `<private:JOIN_TOKEN>` where the value went. The verb receives the real value. |
| The consuming session's output | The value is registered as that session's secret before the verb runs, so its envelope, diagnostics, logs and captured text mask it. |
| An assertion | Refused before dispatch: a substituted assertion is recorded verbatim. |
| Masking itself | The value crosses no value-masking pass on its way, so another secret's text inside it cannot rewrite it. |

A private value must be a single line: live process logs are framed line by
line, so `exportPrivate` and the consuming session both refuse a value with a
line break rather than risk writing it out in fragments.

Limits are the same as for every learned secret: text masking does not reach
screenshot pixels, and it matches the exact string, not encodings or fragments
derived from it. Output a session captured before `exportPrivate` was called is
not masked, which is why the read above is `sensitiveResponse: true`.

Where this lives in the source: [`SessionState`](../../src/app/dispatch.ts),
[daemon state and envelope redaction](../../src/runtime/daemon.ts),
[learned-secret masking](../../src/runtime/session-secrets.ts),
[exports and substitution](../../src/runtime/runner/assertion-eval.ts), and
[persona session routing](../../src/runtime/runner/runner.ts).

## A complete example

[`tests/fixtures/browser-rest-app`](../../tests/fixtures/browser-rest-app) in
this repository is a complete project. It logs in through real
Chromium, reads `/protected` with browser credentials, validates an
`{ issued: string }` token response, and uses that Bearer token on the named
`app` target while `mail` keeps its own authentication. No model is called.
It does not run on its own:
[`tests/backends/shuru/browser-rest.tier1.test.ts`](../../tests/backends/shuru/browser-rest.tier1.test.ts)
starts the app and mail receivers it talks to, and passes their URLs, the mail
token and a placeholder model key in the environment.
