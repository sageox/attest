# Session fixtures

A [session fixture](glossary.md#session-fixture) is a host file that Attest
copies, read-only, into every [session](glossary.md#session), so a driver can
upload it, pass it to a command or select it in a browser. Declare fixtures in
your app file:

```ts
const app = createAttestApp({
  // project, compiler, personas, evidence, etc.
  session: {
    fixtures: [
      {
        source: new URL("./data/sample.mp3", import.meta.url),
        location: "/fixtures/media/sample.mp3",
      },
      {
        source: new URL("./data/sample.mp4", import.meta.url),
        location: "/fixtures/media/sample.mp4",
      },
    ],
  },
});
```

`source` is a host-only `file:` URL. `new URL(relative, import.meta.url)` resolves
against the declaring configuration module, including when `--app` is used from
another working directory. Plain strings, HTTP URLs, URL queries and fragments
are rejected. There is no implicit fetch, directory walk, glob, credential lookup
or fixture repository integration. An explicitly declared external file URL is
also allowed. Fixtures should contain test data, not credentials.

`location` is how everything inside the session refers to the file: a normalized
absolute POSIX path **inside the session**. Its type is `SessionFilePath`
(schema: `sessionFilePathSchema`). A [driver](glossary.md#driver) passes it to
an executor like any other string:

```ts
import type { CliRunAction, SessionFilePath, VerbContext } from "@sageox/attest";

export const verbs = {
  async importSample(ctx: VerbContext) {
    const input: SessionFilePath = "/fixtures/media/sample.mp3";
    const run: CliRunAction = {
      executor: "cli",
      kind: "run",
      payload: {
        command: "my-importer",
        args: [input],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: null,
      },
    };
    const outcome = await ctx.dispatch(run);
    return { exitCode: outcome.raw.exitCode };
  },
};
```

The web executor's [file selection](web-actions.md#select-a-declared-file-in-the-browser)
and the REST executor's [file bodies](rest-file-bodies.md) take the same path.
A fixture is a path in the session, not a host path and not a URL. Attest copies
the file into the session before any driver runs.

## Lifecycle and reproducibility

1. `attest compile` snapshots each declared file and fingerprints its destination,
   byte count and SHA-256 in the selection manifest's `appConfigHash`. Host source
   paths do not enter this identity. Identical inputs in another checkout remain
   identical. Reordering declarations does not change identity.
2. `attest exec` snapshots fixtures **before freshness verification**. The gate
   compares these snapshot identities to the compiled manifest. A changed fixture
   makes the corpus stale and requires recompilation, like other compile inputs.
3. Bundle generation writes those same buffered bytes into content-addressed binary
   blobs and records metadata in `ProjectBundleManifest.fixtures`. Resolution checks
   each blob's size and SHA-256 before building `SessionSpec.files`. Undeclared or
   stale blobs left in the cache are excluded.
4. Every session receives the same checked bytes before driver execution. Changes
   to source files after the snapshot do not change the run. Corrupt bundle blobs
   fail before provisioning. Warm-up and visible execution share the snapshot.
5. `run-report.json` records `engine.fixtures`, an array of `{ location, size,
   sha256 }`, derived from the staged bytes. It contains neither source URLs nor
   binary bodies. The event journal carries the same metadata into the final report.
   With freshness explicitly disabled, the report still records the actual fixture
   identities even if the compiled corpus identity is stale.

Snapshots are per-file reads, not a transactional snapshot of a directory. Finish
preparing inputs before compiling or running. Symlinks (including parent-directory
symlinks) are followed to a regular file when it is opened; only its bytes are
transferred, never the link. A dangling link, unreadable source, directory or other
non-regular source fails. A file changing size during its read fails. Sources can
be deleted or links retargeted after the execution snapshot without changing it.

## Paths, access and resource limits

- Paths reject traversal, empty or dot segments, trailing separators, backslashes
  and control characters. Duplicate destinations and file/descendant overlaps fail.
  One source may be explicitly copied to multiple distinct destinations.
- `/attest` is reserved for Attest's own files in the session. Project fixtures
  cannot land anywhere there. Files must have a containing directory; `/file` is rejected.
  `/fixtures/media/...` is supported. Use a dedicated fixture directory: Shuru
  mounts the containing directory read-only, so it replaces that guest directory's
  existing contents for the session. A backend may reserve further locations; a
  fixture declared there fails before a driver runs.
- All project fixtures are read-only. There is no `writable` config escape hatch
  and no guest write access to host sources. Shuru stages copies in its own
  disposable tree and remounts their guest overlays read-only before loading project
  code. Shuru `:ro` alone protects the host but permits guest overlay writes
  ([Shuru documentation](https://github.com/superhq-ai/shuru#directory-mounts)).
  Remount failure refuses the session.
- At most **128 files**, **64 MiB per file**, **128 MiB total** (decoded bytes).
  Empty files count toward the declaration limit; repeated sources count toward
  the byte limit at each destination. Attest may hold several copies of a
  fixture in memory while it prepares a session, which is why the caps are low.
  Files larger than the limit fail; they are never truncated or silently streamed
  through another service. No fixture bodies are embedded in JSON reports.

## For backend authors

Attest hands a [backend](glossary.md#backend) each fixture as
`{ role: "fixture", location, content: { kind: "bytes", bytes }, writable: false }`,
so a remote backend can upload the bytes without access to the host filesystem
([ADR-004](../adr/004-backend-adapters-are-swappable-behind-one-contract.md)).
`role` also distinguishes a fixture named `manifest.json` from the generated
boot manifest.

A backend declares `capabilities.supportsSessionFixtures: true` only if it
places every declared file at its exact path, read-only, before returning a
usable session. Without that declaration, `attest exec` refuses a project that
declares fixtures before it provisions anything. The bundled Shuru backend
declares support.
