# Agent Instructions

Instructions for AI coding agents (and humans) working on
**`@sageox/attest-driver-tui`**, an Attest executor that drives terminal
programs in a real PTY. It reuses `@sageox/attest`'s public API (status reader,
screen capturer, status-wait semantics) and re-implements none of it.

## Build & Test

A workspace package of the Attest repo: `@sageox/attest` is `workspace:*`, so build the root first.

```bash
pnpm install && pnpm build                        # at the repo root; this package reads its dist/
cd packages/driver-tui
pnpm typecheck && pnpm lint && pnpm test          # CI runs these for every package under packages/
pnpm build                                        # emit ESM + .d.ts to dist/
```

## Layout

| Path | Owns |
|---|---|
| `src/index.ts` | `tuiExecutor` (host-side registration and action constructors) |
| `src/executor.ts` | `createTuiExecutor`, the session factory the daemon loads |
| `src/session.ts` | one program: waits, stop, flow control |
| `src/screen-model.ts` | xterm headless screen and the OSC 7501 query reply |
| `src/pty/` | the backend seam: node-pty and `script(1)` |
| `src/schema.ts` | config, payload and result contract (zod) |

## Conventions

- **Comments explain why**, never what: tuned numbers, rejected alternatives, invariants, workarounds (with the upstream link). Same rule as the repo's root AGENTS.md.
- **Biome** formats and lints (`biome check .`); **Vitest** tests; strict TypeScript.
- **Stream handlers never throw.** A fault is recorded and reported on the next action.
- **Memory stays bounded:** one screen per session (no scrollback), flow control on PTY output, a cap on retained finished sessions.
- **Raw is unmasked; evidence is masked.** Anything drawn goes through Attest's capturer.

## Tests

- **Real PTYs only** for behavior: small Node programs in `tests/fixtures`, run on both backends via `describe.each(BACKENDS)`.
- **node-pty is optional.** The workspace runs no install scripts and node-pty has no Linux prebuild, so `skipUnlessLoads` reports its suites skipped there; `script(1)` runs everywhere.
- **No sleeps to synchronize.** Wait on a condition: screen text, a status report, or the program exiting.
- **Red-first:** break the behavior, watch the named test fail, restore it, watch it pass.
- One exception to real PTYs: `tests/eviction.test.ts` uses a scripted backend, because only one chunk can make the eviction case deterministic.

## Git

- Never commit to `main` directly in shared work; never force-push.
- Commit messages: one line, `type(scope): summary`.
