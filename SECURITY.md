# Security Policy

## Reporting a vulnerability

**Please report suspected vulnerabilities privately — do not open a public
issue.** Public issues disclose the problem before a fix is available.

Use **GitHub Security Advisories**: on this repository's **Security** tab, click
**"Report a vulnerability"**. If you can't use that, email
[security@sageox.ai](mailto:security@sageox.ai).

Please include:

- **Affected version** (`attest --version`).
- **Reproduction** — the smallest steps or proof-of-concept that triggers it.
- **Impact** — what an attacker could do.

> Attest captures test evidence — screenshots, DOM snapshots, and network
> traces — so never paste real customer data or secrets into a report; use
> synthetic data to demonstrate the issue.

## Response

We'll acknowledge your report, investigate, and work a fix. We practice
coordinated disclosure: we'll agree on a disclosure timeline with you and credit
you when the fix ships, unless you'd prefer to stay anonymous.

## Supported versions

Attest is pre-1.0, so only the latest released minor receives security fixes.

| Version | Supported          |
| ------- | ------------------ |
| 0.x (latest release) | :white_check_mark: |
| Older 0.x releases   | :x:                |

## Known limits

What Attest protects and where that stops is in the
[threat model](docs/security/threat-model.md). It also explains
[what `npm audit` reports](docs/security/threat-model.md#what-npm-audit-reports-after-installing)
on a fresh install, and why Attest does not reach the affected code.
