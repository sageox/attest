# ADR-005: Real-browser sessions widen the network only by declared, reported channels

**Status:** Accepted
**Date:** 2026-08-24
**Decision Makers:** Attest maintainers
**Related:** [ADR-004](004-backend-adapters-are-swappable-behind-one-contract.md) (D4 verbatim baseUrl, D5 secrets, D6 allowlists), [ADR-002](002-session-resources-port-fixed-daemon-behavior-def.md) (dry-run stub), [ADR-006](006-chromium-ships-in-the-attest-base-image.md)

## Context

A real-browser session needs two network paths a simulated
session never has: Stagehand's act/extract must reach an LLM provider host, and the browser
must reach the app under test. Both collide with ADR-004 D6's posture that a session
reaches nothing by default and the report never claims a boundary the run did not have.

The substrate facts that shape the decision, verified live against shuru 0.6.3 on
2026-08-23/24:

1. Shuru's per-host allowlist (`--allow-host`) is enforced at the DNS level and, for
   HTTPS, matched on TLS SNI — so it governs HTTPS only, and a plain-HTTP request to an
   allowlisted host silently hangs (also verified in the original harness). A plain-HTTP app therefore cannot
   coexist with an armed allowlist.
2. `--allow-net` with no `--allow-host` entries (allow-all) passes both plain HTTP and
   HTTPS at the Node layer. With a `--secret` binding present, only the bound
   host's TLS is intercepted by shuru's substitution proxy; other HTTPS is untouched
   The original harness's code claims the *browser* cannot reach HTTPS hosts under
   allow-all — contradicted by these Node-level probes and left to an in-browser spike
   to settle.
3. Shuru's `--secret` machinery delivers credentials as guest-side placeholders substituted
   host-side on TLS to bound hosts (ADR-004 D5); the original harness has proven Stagehand's
   provider SDKs work through that substitution.

The original harness reaches its app under test at the host's LAN IP (never localhost) with the
allowlist armed for HTTPS benches, and drops the allowlist entirely
(`BDD_VM_ALLOW_ALL_HOSTS=1` ⇒ bare `--allow-net`) for plain-HTTP local stacks. A hidden
shuru flag (`--expose-host`) that could replace LAN-IP addressing was probed and works, but
it was deferred as additional complexity; this ADR records the posture carried over from
the original harness.

## Decision

Real-browser sessions widen the network only through channels the user declared, and the
report names the posture that actually held.

1. **LLM egress is user-declared; Attest ships no provider default.** The user puts the
   provider's API host in `allowHosts` — or, when the session runs under `allowAllHosts`
   (Decision 3, schema-exclusive with `allowHosts` entries), the blanket grant covers it —
   and the provider's key env var in `secretNames`; the
   Shuru adapter binds it via the existing `--secret NAME=ENV@hosts`. The model string
   lives in the web executor's config with no default. Stagehand is constructed with
   `disableAPI: true` so no inference can route through Stagehand's hosted API. One
   documented pitfall: a `--secret` binding whose hosts omit the model provider's host
   leaves the guest placeholder unsubstituted — it surfaces as a provider 401 on the first
   act (hinted at by the executor), not as anything a preflight can detect.
2. **The app under test is addressed by its real, guest-reachable name** — the host's LAN
   IP for a host-served app, or an external hostname — with an `allowHosts` entry when it
   is HTTPS. No URL is rewritten anywhere (ADR-004 D4); documentation and the `attest init`
   scaffold carry the LAN-IP recipe.
3. **Plain-HTTP local apps use an explicit escape hatch:** `session.allowAllHosts: true`
   in portable config, mapped by the adapter to bare `--allow-net` with no `--allow-host`
   flags. It is mutually exclusive with `allowHosts` entries by schema, because adding even
   one entry re-arms the SNI trap. The existing rejection of `*` inside `allowHosts`
   stands: an allow-all is not an allowlist, so it gets a named field, not a wildcard.
4. **Hazardous configurations are refused, not allowed to hang.** A loopback baseUrl under
   real mode is a provisioning refusal naming the LAN-IP recipe (localhost inside the VM is
   the VM itself). A plain-HTTP target under an armed allowlist is a preflight refusal
   naming the two ways out (HTTPS, or `allowAllHosts`); `webConfig.timeoutMs` is the net
   under any residual hang.
5. **The report states the posture that held.** `RunReport.network` gains
   `unrestricted: boolean` beside `allowHosts`/`enforced` — an allow-all run reads
   `{allowHosts: [], enforced: true, unrestricted: true}`, distinguishable from deny-all.
   `RunReport.browser: {mode}` records real vs simulated. The provider records
   `shuru --version` in the session's provisioning diagnostics.
6. **Real mode is a declared backend capability** (`supportsRealBrowser`, mirroring
   `enforcesNetworkAllowlist`): the orchestrator refuses real mode before provisioning on
   any backend that does not declare it. Silence is never credited.
7. **Evidence-capture privacy posture:** DOM capture is the most PII-dense evidence
   channel (precedent from the original harness) and is **off by default on all paths, including failure**;
   a project enables it via `webConfig.evidence.dom: true`, and `dom` EvidenceRefs are
   emitted only when capture is enabled (refs follow capture). Screenshots and console are
   on by default. All fixtures and smokes shipped by Attest itself use synthetic data
   (`.claude/rules/hard/pii-and-privacy.md`).

## Consequences

### Positive
- Zero new secret machinery: the LLM key path is ADR-004 D5 verbatim, so the guest never
  holds the credential unprompted and redaction covers the placeholder.
- `--dry-run` reproduces today's no-network posture exactly; simulation remains available
  everywhere with zero configuration.
- The report cannot conflate an allow-all run with a deny-all run — the D6 honesty
  invariant survives the escape hatch.
- The whole guest-to-app path is the original harness's production-proven pattern; nothing rests
  on undocumented shuru behavior.

### Negative
- A bound host that echoes the credential (an error page quoting the `Authorization`
  header) returns the real value to the guest, whose redactor knows only the placeholder.
  The host masks resolved values in successful envelopes and text artifacts as they leave
  the session; screenshot pixels and frames cannot be masked, and under
  `allowAllHosts` page script could send the echoed value on.
- LAN-IP addressing couples test config to the machine's network (DHCP lease changes break
  baseUrls), and an HTTPS-app allowlist entry admits the whole host, not one port. Both are
  the price of deferring `--expose-host`, which remains open for revisiting.
- `allowAllHosts` is a genuinely wide grant. It is explicit, schema-isolated, and reported,
  but a user who reaches for it routinely has no narrower option for plain-HTTP apps until
  the expose-host investigation lands.
- Whether Chromium (unlike Node) needs relaxed certificate checking under proxy
  interception or allow-all is unverified until the in-browser spike; launch args stay conservative
  (CA-gated `--ignore-certificate-errors`) until it reports.

### Constraints
- Attest MUST NOT ship any provider host or model as a default; both MUST come from user
  config (ADR-001 no-defaults).
- Core and adapter MUST NOT rewrite baseUrl or executor step targets (ADR-004 D4).
- `allowAllHosts` and non-empty `allowHosts` MUST be mutually exclusive at the schema
  level, and `allowAllHosts` MUST be refused on backends not declaring
  `enforcesNetworkAllowlist`.
- `RunReport.network.unrestricted` MUST be written on every run; `true` exactly when the
  session ran allow-all.
- Stagehand MUST be constructed with `disableAPI: true` on the real path.
- Real mode MUST be refused before provisioning on any backend that does not declare
  `supportsRealBrowser`.
- The secret-binding refusal for "no declared network" MUST accept `allowAllHosts` as a
  usable posture (substrate fact 2: secret-host interception is independent of the
  allowlist).
- The provider-host preflight MUST accept `allowAllHosts` as satisfying LLM egress, since
  it is schema-exclusive with `allowHosts` entries (Decisions 1 and 3 compose, not conflict).

## Alternatives Considered

### Shuru's hidden `--expose-host` channel instead of LAN-IP addressing
Probed and working (host port reachable at `host.shuru.internal`, exempt from an armed
allowlist). Deferred as additional complexity resting on an undocumented flag; left open
for a later decision.

### A wildcard `*` entry in `allowHosts` instead of a named `allowAllHosts` field
Rejected: ADR-004 D6 already rejects it — an allow-all is not an allowlist, and hiding the
posture change inside a list meant to narrow makes the report's `allowHosts` unreadable.

### Shipping `api.anthropic.com` (or any provider) as a default allowlist entry
Rejected: the exact `shuru.json` sin ADR-004 names; it would also smuggle a provider choice
into a neutral framework (ADR-001).

### An Attest-owned forwarding proxy inside the guest
Rejected: duplicates what shuru's proxy already does, adds a component to every session, and
would have to re-solve TLS trust and secret substitution that `--secret` already solves.

## References
- ADR-004 D4/D5/D6; ADR-001; ADR-002
