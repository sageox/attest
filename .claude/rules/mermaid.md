---
paths:
  - "**/*.md"
  - ".github/**"
---

# Mermaid Diagrams for GitHub

GitHub renders Mermaid inside ` ```mermaid ` fenced code blocks. Several syntax pitfalls cause silent render failures (the diagram renders as a blank rectangle with no error). **Diagrams that render fine in repo markdown files (`.md`) often FAIL in PR/issue bodies** — the PR-body renderer is stricter. When in doubt, preview the rendered PR body before merging.

## TL;DR for PR / issue descriptions

Rules below are split by Mermaid diagram **type** because they differ. The single most common AI-authored failure mode is applying graph/flowchart node-quoting rules to `sequenceDiagram` participant aliases or message labels, which rejects.

| Diagram type | Quote node/participant labels? | Quote arrow / message text? |
|---|---|---|
| `graph` / `flowchart` | YES when label has `/`, `:`, `(`, `)`, `#`, `&`, `<`, `>`, `{`, `}`, `|`, `@` | YES via `-->|"text"|` |
| `sequenceDiagram` | NO — `participant X as Plain Name` (quotes break the renderer in PR bodies) | NO — message text after `:` is free-form, do not wrap in quotes |
| `stateDiagram-v2` | NO — `state "Plain Name" as X` only when needed | N/A |
| `erDiagram` | N/A (no labels) | NO |

## Graph / flowchart rules

Bare `[]` labels break when they contain `/`, `:`, `(`, `)`, or other special characters because Mermaid interprets them as shape syntax.

```mermaid
%% BAD — /runs/latest is parsed as trapezoid shape delimiters
graph LR
    A[Dashboard] --> B[/runs/latest]

%% GOOD — double-quoted labels are treated as literal text
graph LR
    A["Dashboard"] --> B["/runs/latest"]
```

**Rule: always wrap node labels in double quotes** (`["label"]`) when the label contains any of: `/`, `:`, `(`, `)`, `#`, `&`, `<`, `>`, `{`, `}`, `|`, `@`.

For simple single-word labels with no special characters, bare `[Label]` is fine.

### Common offenders (the recurring AI failure pattern)

The single most common AI mistake is forgetting to quote labels that look like **file paths, URLs, route templates, or qualified identifiers**. These almost always contain `/`, `:`, or `.` and silently break the diagram.

**If the label looks like any of these, quote it:**

| Pattern | Example label | Required form |
|---|---|---|
| File path | `scripts/check-decision-records.py` | `["scripts/check-decision-records.py"]` |
| URL | `https://app.example.test/api` | `["https://app.example.test/api"]` |
| Route template | `/runs/{run_id}/evidence` | `["/runs/{run_id}/evidence"]` |
| Qualified symbol | `app.registerDrivers` | `["app.registerDrivers"]` |
| Host and port | `localhost:4173` | `["localhost:4173"]` |
| Anything with parens | `Recipient (anon)` | `["Recipient (anon)"]` |

**Pre-post checklist** (run mentally before pasting any `flowchart`/`graph` diagram):

1. Scan every `[label]` and `["label"]` token. If the label contains any of `/ : ( ) # & < > { } | @`, it MUST be in double quotes.
2. Scan every `-->|label|`. Same rule for edge labels — quote if it has special chars.
3. If you wrote a file path, URL, or route in any label, quote it. No exceptions.
4. **When in doubt, quote.** Quoting a label that didn't need quotes is harmless. Failing to quote a label that needed it produces a silent blank rectangle.

## sequenceDiagram rules (the AI failure mode)

`sequenceDiagram` participants and message labels are NOT quoted. Wrapping them in quotes — which is the right move in `graph`/`flowchart` — silently breaks the diagram in PR bodies. Message text after `:` is free-form and does not need or want quoting.

```mermaid
%% BAD — quoted participant aliases and quoted message text fail in PR bodies
sequenceDiagram
    participant U as "Recipient (anon)"
    participant API as "app-server"
    U->>API: "GET /api/v1/foo"

%% GOOD — plain participant aliases, plain message text
sequenceDiagram
    participant U as Recipient
    participant API as app-server
    U->>API: GET /api/v1/foo
```

Use `<br/>` inside a participant alias if you want a line break: `participant T as nightly-run<br/>CI schedule (daily)`. That works in both repo markdown and PR bodies.

For long message labels, just write the text plainly: `API->>API: validate returnTo (pre-login guard)`. Parens, slashes, dashes, and arrows-in-text (`->`) inside the message text are fine — Mermaid only parses the prefix `Actor->>Actor:` and treats everything after the `:` as a label.

## Other GitHub Mermaid pitfalls

- **No blank lines inside the fenced block.** GitHub's renderer can split the diagram at blank lines and fail.
- **No HTML entities.** Use quoted labels instead of `&amp;` or `&#35;`.
- **No `%%{init:}%%` directives with `theme` in PR descriptions.** GitHub strips custom themes; they work in repo markdown files but not in issue/PR bodies.
- **Keep diagrams under ~50 nodes.** GitHub has an undocumented size/complexity limit; large diagrams render as a blank block with no error.
- **Subgraph labels need quotes too** if they contain special characters: `subgraph "Auth Flow"`. (This is `graph`/`flowchart` only — sequenceDiagram has no subgraph concept.)
- **Use `---` not `--` for link labels with special chars:** `A -->|"label with /slash"| B`.

## Verification before merging

After updating a PR body or markdown file with a new Mermaid diagram, **open the rendered view in GitHub and confirm the diagram appears**. A blank rectangle inside the fenced block is the failure signature; there is no error message. If it fails:

1. Diff against a known-working diagram of the same type (or a rendered example in GitHub docs).
2. Strip quotes from `participant X as ...` aliases and from message labels in `sequenceDiagram`.
3. Strip blank lines inside the fenced block.
4. If still failing, paste the diagram into <https://mermaid.live/> with `theme: default` to surface the underlying parse error — GitHub swallows it.
