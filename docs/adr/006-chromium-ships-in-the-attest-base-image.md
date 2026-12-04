# ADR-006: Chromium ships in the attest-base image

**Status:** Accepted
**Date:** 2026-08-24
**Decision Makers:** Attest maintainers
**Related:** [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (D10 base image, D9 no host mounts), [ADR-005](005-real-browser-sessions-widen-the-network-only-by-.md)

## Context

Real browser runs need Chromium inside the session VM. The
question is where it lives: in the one base image every session boots (`attest-base`,
today deliberately Node-only), or in an optional browser tier layered on top. The choice is
hard to reverse — it fixes the provenance model, the staleness gating, users' layering
recipes, and the image cost every session pays.

The harness Attest was extracted from has run Stagehand against Debian's apt `chromium`
package inside shuru VMs for months, on the same Debian 13 trixie aarch64 rootfs shuru
ships. Stagehand 3.3's LOCAL mode drives any CDP-serving Chromium via `chrome-launcher`;
Playwright is an optional dependency it does not need. Attest is pre-launch: no user layers
exist in the field, so a base-image revision bump is nearly free today.

An earlier draft of this ADR proposed a second adapter-owned tier (`attest-web`) with its
own provenance file and handshake field; the maintainers rejected it on 2026-08-24 in favor of
the simpler single-image posture recorded here.

## Decision

Chromium ships in `attest-base` itself. There is no browser tier.

1. **Recipe:** `scripts/attest-base/provision.sh` gains
   `apt-get install --no-install-recommends chromium fonts-noto-color-emoji`;
   `build.sh` allowlists the Debian mirrors beside `nodejs.org`. No `chromium-sandbox`
   (the VM is the isolation boundary; launch args carry `--no-sandbox`). Playwright's
   bundled browser is never downloaded. The recipe's "No Chromium" comments are rewritten
   in the same commit — that exclusion was recipe policy, and this ADR records its
   reversal.
2. **Provenance rides the existing machinery.** The recipe edit re-derives
   `ATTEST_BASE_REVISION`; the host pin bumps in the same commit
   (`base-staleness.test.ts` enforces the coupling). `base-release` gains
   `ATTEST_BASE_CHROMIUM_VERSION` (`chromium --version` at provision time) so the browser
   build is machine-readable. If a later evaluation lands on baking Stagehand's node_modules into
   the image, its version pin folds into the revision hash too.
3. **No new handshake field.** A real-browser session needs no image demand beyond the
   existing base-release judgment: a current base has a browser by construction, and a
   pre-Chromium image is stale by revision and refused by the existing gate.
4. **Build and distribution stay local:** no registry, no `checkpoint push/pull` (they
   exist upstream but are unused and unevaluated — distribution is future work, tracked
   separately). CI adoption (shuru install + image build on the ARM64 runner) is a
   follow-up.
5. **Budgets are measured and recorded** in the recipe README as part of acceptance:
   size delta over the 292 MB Chromium-free base, cold build time, boot delta (base boots
   0.44–0.65 s today), first-navigation latency, and the memory floor — the one floor the
   adapter owns; its default must meet the browser workload's budget. Disk is NOT such a
   floor: measured on shuru 0.6.3, `--disk-size` sizes the
   rootfs on a FRESH boot only and `run --from <checkpoint>` ignores it (asking for
   512 MB still yields the built 4096 MB), so the session disk is fixed once by
   `scripts/attest-base/build.sh` at build time and no provider default can meet or raise
   it. *(Corrected 2026-08-24: as ratified, this item claimed shuru refuses to boot a
   checkpoint on a smaller disk than its build used; in-guest measurement disproved the
   refusal — the flag is silently ignored, which moves the entire disk decision into the
   build script.)*

## Consequences

### Positive
- One image, one provenance story: no second recipe, no second release file, no
  `webRelease` handshake field, no staleness-gate twin.
- Users layer on a base that always has a browser — no tier-selection decision in their
  recipes.
- apt `chromium` pulls its own dependency closure — no hand-maintained 20-package list —
  and the variant is production-proven on this exact rootfs.
- Stamping the Chromium version closes a provenance gap the original harness has.

### Negative
- Every session pays the browser's image size and boot-time delta, including
  subprocess-only projects that never launch it. Accepted by the maintainers; the measured
  budgets make the price visible, and the launch itself remains gated on a web executor
  being present (ADR-002 amendment).
- Chromium's apt version is not pinned to an exact build; two machines building a week
  apart can hold different Chromium builds. The stamp makes the difference visible but
  does not prevent it.
- Every developer rebuilds the base locally after the recipe change (minutes,
  network-dependent), and again on future Chromium-motivated bumps.

### Constraints
- The recipe change and the host revision pin MUST land in the same commit
  (`base-staleness.test.ts` enforces this).
- `base-release` MUST carry `ATTEST_BASE_CHROMIUM_VERSION` from this revision onward.
- Evidence MUST travel over the daemon artifact routes; this decision creates no writable
  host mounts (ADR-004 D9).
- The real launch MUST remain gated on the session requesting real mode AND the project
  declaring a web executor — the image carrying a browser never by itself causes a launch.

## Alternatives Considered

### A second adapter-owned tier (`attest-web` layered on attest-base)
The earlier draft of this ADR. Rejected by the maintainers: a second recipe, provenance file,
handshake field, and staleness gate are real ongoing machinery, purchased to spare
non-browser sessions an image-size cost the maintainers chose to accept instead — especially
cheap to accept pre-launch, when no user layers exist to invalidate.

### Playwright's bundled Chromium (or `chrome-headless-shell`)
Rejected: duplicates ~150 MB beside a system browser, requires hand-maintaining the native
dependency list, and headless-shell is the deprecated older variant on Debian trixie.
Stagehand does not need Playwright at runtime.

### Fold the resolved Chromium build into `ATTEST_BASE_REVISION` (or pin a Debian snapshot)
Raised in review: identical recipe bytes can resolve different Chromium builds under one
revision, and the stamp only reports the difference. Rejected deliberately. The provenance
model's load-bearing property is that the **host computes the expected revision from recipe
bytes alone, without building** — folding build-resolved package metadata into the hash
breaks that (the host could no longer judge a hello against a pinned value), and pinning a
Debian snapshot adds mirror and allowlist machinery for a reproducibility level nothing
currently needs. `ATTEST_BASE_CHROMIUM_VERSION` makes drift visible and attributable; if
exact browser reproducibility becomes a real requirement, snapshot pinning is the revisit
path.

### Ship the image through a registry now
Deferred, not rejected: `shuru checkpoint push/pull` exist upstream but are unevaluated;
local build keeps the launch surface small. Future work, tracked separately.

## References
- ADR-004 D9/D10; `scripts/attest-base/README.md` (measured base budgets)
