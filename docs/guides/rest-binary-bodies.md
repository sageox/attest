# REST binary bodies

Some protocols carry bytes that are built at run time and are not text: a git
smart-HTTP push (a packfile), a Git-LFS or object-store `PUT`, or a download
whose exact bytes a test must prove. The `rest-api` [executor](glossary.md#executor) sends and receives
those bytes without decoding them. Actions and results are JSON, so the bytes
travel as base64.

For a body that already exists as a session file, use a
[file body](rest-file-bodies.md) instead: it streams from disk and never enters
the action.

## Send bytes

Set `bodyKind: "bytes"` and put the bytes in `body` as base64. A driver may
import types only, so it writes the [action](glossary.md#action) as a typed literal:

```ts
import type { RestCallAction, VerbContext } from "@sageox/attest";

export const verbs = {
  async putObject(ctx: VerbContext, body: { objectUrl: string; text: string }) {
    const bytes = Buffer.from(body.text, "utf8");
    const action: RestCallAction = {
      executor: "rest-api",
      kind: "call",
      payload: {
        method: "PUT",
        path: body.objectUrl,
        headers: { "content-type": "application/octet-stream" },
        query: {},
        bodyKind: "bytes",
        body: bytes.toString("base64"),
        timeoutMs: null,
        followRedirects: true,
        expectRedirects: null,
      },
    };
    const put = await ctx.dispatch(action);
    return { status: put.raw.status, sizeBytes: bytes.length };
  },
};
```

On the host, `restApiExecutor.actions.call({ method, path, bytes })` takes a
`Uint8Array` and does the base64 encoding; a driver cannot import it.

- `body` must be canonical padded base64. Whitespace, URL-safe characters,
  missing padding or stray bits before the padding are refused, because a
  lenient decoder would send different bytes.
- A `content-type` is required, from the call or the executor's
  `defaultHeaders`; with a JSON default configured, set the binary type on the
  call. Attest sets `Content-Length` from the bytes, refuses a supplied length
  that disagrees, and rejects `Transfer-Encoding`.
- `GET` and `HEAD` cannot carry bytes.
- The decoded size is capped by `binaryBodyCapBytes` (default 16 MiB). An
  oversized call fails as `attest.rest.invalid-call` before anything is sent.
- Redirects follow the `fetch` rule, with the usual cross-origin credential
  stripping: 307 and 308 replay the method and bytes, and so does a 301 or 302
  answering anything but `POST`. The two redirects `fetch` turns into a bodyless
  `GET` (a 301 or 302 answering `POST`, and a 303 answering anything but `GET`
  or `HEAD`) are **returned instead of followed**, with an
  `attest.rest.redirect-not-followed` warning: following one would report a
  completed call for an upload that never happened.

## Receive bytes

Add `responseBody: "bytes"` to any call's payload. The final response then arrives as:

```ts
raw.bytes: { base64: string; sha256: string; sizeBytes: number } | null
```

`raw.body` is empty and `raw.json` is `null`, so no lossy text decode happens.
`sha256` is the hex digest of exactly the bytes in `base64`, and `sizeBytes` is
their count.

A bytes call sends `accept-encoding: identity` unless the call or the
executor's defaults set `accept-encoding`. `fetch` otherwise offers gzip and
returns the decoded body, whose digest and size match neither the stored object
nor its `content-length`. With identity, comparing `sizeBytes` with the
`content-length` header proves the whole advertised body arrived. If a server
answers with a `content-encoding` anyway, `raw.bytes` is the decoded view and
`raw.headers` shows the coding.

`raw.bytes` is never a partial body. A body larger than `binaryBodyCapBytes`
gives `bytes: null` with `truncated: true`, and a call that got no response
(network error, timeout) gives `bytes: null` too. Redirect hops that are
followed are read as ordinary capped text. Only the body the caller receives
is read as bytes.

`responseBody: "bytes"` cannot be combined with a file body (whose result data
is scrubbed for signed-URL echoes) or with `sensitiveResponse` (whose body is
never returned).

## What a verb returns

Return `sha256` and `sizeBytes` from a verb, not `base64`. A verb's result is
journaled with the run, and the daemon masks session secrets in it by matching
their text, which base64 hides. Decode and parse the bytes inside the verb.

## Evidence

The [request ladder](glossary.md#request-ladder) is journaled with every run, so it never carries the bytes.
A hop that sent bytes records `requestBytes: { sizeBytes, sha256 }`, and the
final hop of a bytes response records `responseBytes: { sizeBytes, sha256 }`
with an empty `body`. Like a file body's `requestFile`, `requestBytes` describes
what was sent. It does not show that the receiver accepted it; the response
(a git `report-status`, a storage acknowledgement) is that proof.
