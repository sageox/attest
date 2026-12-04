<!-- ox:prime-check -->
Run `ox agent prime` at session start to load SageOx team context — it's fine to read the user's request first.

# Agent Instructions

Instructions for AI coding agents (and humans) working on **Attest**
(`@sageox/attest`), a BDD test framework: declarative app registration,
fixtures, and evidence capture, with an explicit backend seam for isolated
execution (ADR-004). Architecture decisions live in [`docs/adr/`](docs/adr/README.md);
contribution terms in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Build & Test

```bash
pnpm install                              # install deps (pnpm 10 defers postinstall builds)
pnpm typecheck && pnpm lint && pnpm test  # quality gates (tsc --noEmit, Biome, Vitest)
pnpm build                                # emit ESM + .d.ts to dist/
npm pack                                  # prepack (pnpm build) + produce the publishable tarball
```

## Repo rules

`.claude/rules/` holds the detailed rules (Claude Code loads them automatically;
other agents should read the one for the area they touch):
[test coverage](.claude/rules/meaningful-test-coverage.md),
[code comments and references](.claude/rules/code-comments-references.md),
[PR descriptions](.claude/rules/pr-descriptions.md),
[Mermaid](.claude/rules/mermaid.md),
[additive documents](.claude/rules/additive-documents.md),
[decision records](.claude/rules/adr/decision-records.md).

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var

## Code Comments (ENFORCED)

**Document any non-obvious nuance with inline code comments.** Comments explain *why*, not *what* — well-named identifiers handle the what. Capture the WHY behind a decision, hidden constraints, subtle invariants, workarounds for specific bugs, and behavior that would surprise a future reader.

**Always document:**
- Tuned numbers (timeouts, thresholds, buffer sizes) — what tradeoff drove the value, so a reviewer doesn't tighten/loosen it without thinking through the consequences.
- Design choices that contradict an obvious alternative — why the obvious approach was rejected.
- Cross-cutting invariants that aren't enforced by types — what callers must guarantee, what this code guarantees in return.
- Workarounds — link to the upstream bug or incident; mark them so they can be removed when the cause is fixed.
- Non-obvious side effects, ordering requirements, or concurrency assumptions.

**Don't:**
- Restate what the code does (`// increment counter` above `counter++`).
- Reference the current task / PR / caller (those belong in the commit or PR description and rot fast).
- Write multi-paragraph docstrings or multi-line comment blocks for routine code.

If removing a comment wouldn't confuse a future reader, don't write it. If keeping it would, write it tersely. References dimension (when to cite specs/ADRs): [`.claude/rules/code-comments-references.md`](.claude/rules/code-comments-references.md).

## Search Before Building (ENFORCED)

Before designing any solution — public API shape, CLI UX, schema formats, build tooling, or anything where someone has likely solved a similar problem — **stop and search first.**

1. `"{thing you're about to build} best practice {current year}"`
2. `"how does {best-in-class product} handle {this problem}"` (for this repo: how do FastAPI, Playwright, Vitest, Cucumber handle app registration, fixtures, config, plugin APIs)
3. Check runtime/framework docs and competitor implementations
4. Check [`docs/adr/README.md`](docs/adr/README.md) for an existing architecture decision before proposing new architecture

### Three Layers of Knowledge

| Layer | What It Is | Action |
|-------|-----------|--------|
| **Layer 1: Tried and True** | Battle-tested patterns, established conventions. | Verify assumptions haven't drifted. Conventional wisdom might be *wrong*. |
| **Layer 2: New and Popular** | Fresh ideas with hype and early adopters. | **Search required.** Validate before adopting. |
| **Layer 3: First Principles** | Original observations contradicting both layers. | **Most valuable.** Emerges from searching Layers 1+2, then reasoning from first principles. |

You cannot skip to Layer 3. Search → Reason → Discover. When you find a Layer 3 insight, call it out explicitly.

## Quality Gates (REQUIRED before every commit / push)

**Run before every `git commit`, not just before PRs.** CI will run identical checks — catching issues locally saves expensive human review cycles.

```bash
pnpm typecheck && pnpm lint && pnpm test
```

- `pnpm typecheck` — `tsc --noEmit` over `src` + `tests`.
- `pnpm lint` — Biome (`biome check .`); `pnpm format` writes fixes.
- `pnpm test` — Vitest (`vitest run`); a `pretest` hook runs `pnpm build` first so the pack guard inspects real artifacts.

Before publishing or when touching packaging, also run:

```bash
pnpm build   # emit ESM + .d.ts to dist/
npm pack     # runs prepack (pnpm build), then produces the tarball; inspected by tests/pack.test.ts
```

**ADR changes:**

```bash
python3 scripts/check-decision-records.py --dir docs/adr --prefix ADR \
    --rule-file .claude/rules/adr/decision-records.md
```

Ends with a single `READY:` or `BLOCKED:` line. Non-zero exit = do not push.

## Branching Strategy

- Feature branches (`<name>/feature-x`); `main` is the integration branch. Never commit directly to `main`, never force-push a shared branch.
- **Commit messages:** One line only. `type(scope): summary` or plain imperative, max ~72 chars.
- **PR descriptions (ENFORCED):** Read [`.claude/rules/pr-descriptions.md`](.claude/rules/pr-descriptions.md) BEFORE writing the body. Reviewers must grok the change in 30 seconds. Mermaid diagrams only when they reduce cognitive load — read [`.claude/rules/mermaid.md`](.claude/rules/mermaid.md) BEFORE authoring; GitHub PR-body Mermaid is stricter than repo-markdown Mermaid.
- Squash related commits before PRs.

## Tests: JSON payload assertions (ENFORCED)

**Substring matching on any wire-shaped JSON blob is forbidden.** Tests that assert on envelopes, reports, manifests, or CLI JSON output MUST `JSON.parse` into a strict Zod schema (`.strict()`) and assert on field values from the parsed result. Substring matching accepts any payload that happens to contain the text — flat vs nested, wrong casing, extra or missing fields all silently pass. Full test doctrine: [`.claude/rules/meaningful-test-coverage.md`](.claude/rules/meaningful-test-coverage.md).

<!-- ox:prime --> Run SageOx `ox agent prime` on session start, after compaction, or clear. (DO NOT REMOVE)
