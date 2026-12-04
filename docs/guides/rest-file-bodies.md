# REST file request bodies

A REST call can send a file inside the [session](glossary.md#session) as raw
bytes. Set `bodyKind: "file"` and put the session path in `body`, then dispatch
through the built-in `rest-api` [executor](glossary.md#executor).
The file must exist inside the session before dispatch. The executor does not read a
host file, copy fixtures, download media, or widen the session's network policy.

## Declare and dispatch

Declare the file as a [session fixture](session-fixtures.md) in your app file.
Attest snapshots the host source and copies it to the declared location:

```ts
const app = createAttestApp({
  // ...project, compiler, personas and evidence settings...
  session: {
    fixtures: [{
      source: new URL('./data/input.bin', import.meta.url),
      location: '/fixtures/media/input.bin',
    }],
    allowHosts: ['api.example.com', 'objects.example.com'],
  },
});
app.registerExecutor(restApiExecutor, { baseUrl: 'https://api.example.com' });
```

The source URL is host configuration only. `location` is a normalized absolute
POSIX path inside the session (`SessionFilePath`), and every executor refers to
the file by that path. Fixtures are read-only, at most 64 MiB per file, 128 MiB
in total and 128 declarations.

In a [driver](glossary.md#driver), send the file by its session path. This verb
takes a signed upload URL from the step's body:

```ts
import type { RestCallAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async upload(ctx: VerbContext, body?: { url?: string }) {
    if (!body?.url) throw new Error("Upload URL is required");
    const action: RestCallAction = {
      executor: "rest-api",
      kind: "call",
      payload: {
        method: "PUT",
        path: body.url,
        headers: { "content-type": "audio/mpeg" },
        query: {},
        bodyKind: "file",
        body: "/fixtures/media/input.bin",
        timeoutMs: null,
        followRedirects: false,
        expectRedirects: null,
      },
    };
    const result = await ctx.dispatch(action);
    return { transport: result.status, status: result.raw.status, ok: result.raw.ok };
  },
};
```

A text upload differs only in its body: `bodyKind: "text"` with the text itself
in `body` (`"WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n"`), and a JSON call uses
`bodyKind: "json"` with the object in `body`. On the host,
`restApiExecutor.actions.call({ method, path, file })` builds the same file
action; a driver cannot import it.

A [RunSpec](glossary.md#runspec) asserts the HTTP result explicitly:

```yaml
operations:
  - call:
      surface: rest-api
      module: upload
      verb: upload
    body:
      url: "$UPLOAD_URL"
    assert:
      - expr: '.data.transport == "completed"'
        check: HTTP interaction completed
      - expr: '.data.status == 200'
        check: object was accepted
```

A 403 or 500 response is a **completed** HTTP interaction with `ok: false`;
the assertion decides pass/fail. Missing files, invalid calls and network errors
are `failed`; aborts and deadlines are `timeout`. A missing or unreadable file is
never replaced with an empty body. An actual empty regular file sends zero bytes.

## Framing, resources and redirects

File calls require an explicit content type (action or configured default).
Attest sets Content-Length from the open file, refuses a conflicting supplied
length, and rejects Transfer-Encoding. Reads use 64 KiB chunks under fetch
backpressure. `maxFileBodyBytes` defaults to 64 MiB; increasing it does not raise
the session-fixture limits. The default per-call deadline is
15 seconds, overridable by `timeoutMs`, and covers file preparation, transmission
and response reading. The invocation abort also stops the call. The executor
closes its descriptor even if the receiver responds early. Session files must
remain immutable for the call; symlink leaves, directories and special files
are refused. Cancellation checks surround each bounded regular-file read;
an already-issued OS read completes before the descriptor closes.

File calls never follow redirects or retry. `followRedirects: true` on a file
call is invalid; 301/302/303/307/308 are returned as completed responses without a second
request, on both same-origin and cross-origin targets. This avoids replaying a
signed upload or converting it into a GET. Dispatch a new call only after
the application has obtained/validated the intended target. JSON and text
calls follow redirects by the `fetch` rule: only a 301/302 answering `POST` or
a 303 answering anything but `GET`/`HEAD` becomes a bodyless `GET`. A
[bytes call](rest-binary-bodies.md) follows the rest of that rule, but returns
those rewriting redirects with an `attest.rest.redirect-not-followed` warning
instead of dropping its upload; read that response yourself.

The executor preserves a URL's query encoding exactly, including duplicate fields,
`%20`, `+`, `~` and percent-escape casing. Extra `query` fields are encoded and
appended independently; supplying extra fields can still invalidate a signature
if the signing service did not authorize them. Cross-origin credential
stripping and the session's network and secret policy apply as for any call.

## Evidence

Each [request-ladder](glossary.md#request-ladder) entry records the actual method, sanitized endpoint, status,
headers (including content type and length), and `requestFile: { path, sizeBytes }`
for a file call. Size is the selected file length, **not a claim that the remote
server accepted all bytes**. A receiver's hash/length acknowledgement supplies
that proof. Request media bytes are never captured. Diagnostics scrub credentials,
URL queries and fragments, including signed URL echoes and transport exceptions.
File-upload response data also scrubs credential echoes. Ordinary JSON/text
response data stays usable for API workflows that return signed upload URLs.
Do not return those URLs in your driver's report data; consume them inside the
verb when chaining initiate → PUT → confirm.

## What a body can be

- `bodyKind: "json"`: objects, arrays and primitives are encoded as JSON. An
  object that happens to contain `file` or `bodyKind` keys is still ordinary JSON.
- `bodyKind: "text"`: a string, sent verbatim.
- `bodyKind: "none"` with `body: null`: no body.
- `bodyKind: "file"`: a session path, as above.
- `bodyKind: "bytes"`: [base64 bytes](rest-binary-bodies.md).

A `bodyKind` that disagrees with the shape of `body`, a malformed file path, or
a live `Buffer`, `Uint8Array`, `Blob` or stream in an action is rejected rather
than serialized by accident. There is no multipart or resumable upload, and no
object-storage SDK.

References: [Node file handles](https://nodejs.org/api/fs.html#class-filehandle),
[Undici streaming fetch](https://github.com/nodejs/undici#requestduplex), and
[Node URL query encoding](https://nodejs.org/api/url.html#urlsearchparams).
