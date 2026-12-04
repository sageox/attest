# ADR-001: Extract Attest as a Standalone BDD Framework (@sageox/attest)

**Status:** Accepted
**Date:** 2026-07-15
**Decision Makers:** Attest maintainers
**Related:** —

## Context

Attest began as SageOx's internal BDD harness. That harness was already a
framework — a generic BDD compiler, runner, orchestrator, session daemon,
dashboard, and interaction executors — but it was hidden inside one product
repository. Its package was marked `private: true` (unpublishable), driver code
was glob-imported from a hardcoded drivers path, package scripts were the user
interface, and Shuru VM behavior, SageOx hosts, and cache paths leaked into the
generic layers.

## Decision

Extract the generic engine into this repo and publish it as the npm package
**`@sageox/attest`** (0.x line). Releases were internal-first while the
extraction seams settled; the product that the harness came from consumes the
package like any other project.

Core architectural commitments:

- A project **app file** (`attest.server.ts` via `createAttestApp`) replaces
  hardcoded paths: explicit surface, driver, executor, and session-provider
  registration.
- **Surfaces** (verb namespaces) are decoupled from **executors** (interaction
  machinery); `ctx.dispatch(action)` routed by static executor id is the only
  execution gateway.
- Clean break to structured **RunSpec v2** (literal `call: {surface, module,
  verb}` addresses), **RunPlan v1**, and a **selectionManifest** freshness gate.
- Host/VM topology: the host imports the app; the session daemon loads only
  the generated runtime bundle from a JSON-serializable
  **ProjectBundleManifest** — never `attest.server.ts`.
- Built-in `web`/`cli`/`rest-api` executors and a generic Shuru backend
  adapter ship in the package; product-specific executors (such as a TUI
  executor), drivers, checkpoint recipes, and allowlists stay with the
  consuming project.
- The `attest` CLI (porcelain + plumbing) replaces package-script UX.

SageOx is the first consumer and the proving ground: v1 is done only when
SageOx's own BDD gates run through Attest and the generic harness code is
removed from the product repository.

## Consequences

### Positive
- Other repos can adopt executable acceptance criteria without importing
  SageOx paths.
- Real package boundary forces the framework/product seams (registration,
  compiler, dispatch, backend, dashboard) to become explicit contracts.
- Versioned schemas (RunSpec v2, RunPlan v1, envelopes, reports) validated at
  trust boundaries.

### Negative
- Two-repo development loop during extraction (pack/link locally; publish at
  milestones — registry publishes are immutable).
- Clean-break RunSpec v2 migration requires codemods and validation across the
  existing SageOx acceptance corpus.

### Constraints
- The package MUST NOT contain SageOx-specific defaults (hosts, `OX_` env,
  checkpoint recipes, Claude/TUI assumptions) outside examples.
- The session daemon MUST NOT import `attest.server.ts`; it loads only the
  generated runtime bundle.
- Session env vars and network access MUST be explicit allowlists.
- Compiled artifacts MUST be deterministic and reviewable; Attest MUST refuse
  to run stale artifacts.

## Alternatives Considered

- **Keep the harness as a workspace package inside the product repo:**
  rejected — it can never prove the boundary; paths, scripts, and VM setup
  keep re-coupling to the repo shape.
- **Public npm from day one:** rejected — 0.x internal-first avoids
  over-promising API stability while the extraction seams settle.
- **Multiple packages (core/web/shuru/dashboard) at extraction time:**
  rejected for v1 — one all-in package keeps install and docs simple; internal
  boundaries preserve the option to split later.
