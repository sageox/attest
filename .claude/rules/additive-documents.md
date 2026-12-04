---
paths:
  - "src/contracts/**"
  - "src/publication/**"
  - "src/**/*schema*.ts"
---

# Documents grow additively; nothing waits on a deploy order

**Scope:** any document this package writes that another program reads
(`screens.json`, `run.json`, the report, an export another release may open),
and any reader here of a document another release wrote.

## The rule

- **Writers add, never repurpose.** Within a schema version, a change may only
  add optional fields. Changing a field's meaning, or requiring a new one,
  bumps the version.
- **Writers stay strict.** Validate what you emit with a strict schema, so a
  typo or stray field never leaves this package.
- **Readers of another release's documents ignore unknown fields** and validate
  the ones they know: `z.object` (strips), not `z.strictObject` or `.strict()`.
  Human-authored config may stay strict, to catch typos.
- **No deploy ordering.** If a change "needs the server to deploy first", the
  server's reader is wrong. Fix the reader to tolerate the new fields; don't
  sequence the release.

## Why (2026-10-28)

`screens.json` gained `steps`, `origin` and `source`. The server read it
strictly, so the release notes said the server had to ship first.

That note was the bug. The server now ignores unknown fields, so the next
added field needs no ordering at all.

## The tests

- **Writer:** a fixture regenerated from real output, checked by the server's
  producer-fixture test, so a field the server can't read fails there first.
- **Reader of a cross-release document:** feed it the real fixture plus an
  unknown field at every level. It must decode and give the same result. Then
  make the reader strict and watch the test fail.
