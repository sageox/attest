---
paths:
  - "**/*.ts"
  - "**/*.tsx"
  - "**/*.py"
  - "**/*.sh"
---

# Inline comments & references — comment the why, cite sparingly

**Scope:** loaded when editing source code (any language).

## Comment the nuance

Any non-obvious nuance gets a terse inline comment explaining the WHY: a tuned
number's tradeoff, a spec-mandated shape, a cross-cutting invariant, a
workaround, a deliberately-rejected obvious alternative. Well-named code carries
the *what*; comments carry the *why*. Never restate obvious code.

## Reference only world-class sources

Add a link/citation **only when the reference is truly world-class at upleveling
a reader or explaining our reasoning** — never to decorate. A reference earns its
place when it is the **authoritative source of a non-obvious shape or decision
the code must honor**:

- a **wire format the code matches exactly** — e.g. the Gherkin grammar,
  Cucumber Messages, RFC 8288 (`Link` header grammar), JSON-RPC 2.0 error
  codes. A future reader changing the code needs the spec to stay correct.
- a **rationale that lives in a canonical doc** — an ADR (`docs/adr/`), a spec,
  a genuinely world-class writeup — where the *why* is deeper than the comment
  can restate.

Skip the reference when:

- the concept is common knowledge (basic HTTP, JSON, a for-loop) — a link is
  noise, not understanding;
- it only names a general area ("see RFC 9110 for content negotiation") without
  pinning the **specific** shape the code depends on;
- it's decorative — restating what the code obviously does.

**One load-bearing reference beats five obligatory ones. Prefer zero references
over citation spam.** The test: *would this link genuinely uplevel a future
reader on why the code is shaped this way?* If not, drop it.
