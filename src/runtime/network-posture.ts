// These messages live outside the runner and the orchestrator because the
// runner may import the orchestrator as types only (tests/runtime/topology.test.ts).

/** Refusal for a request declaring both `allowAllHosts` and a non-empty `allowHosts`. */
export function contradictoryNetworkPostureMessage(allowHosts: readonly string[]): string {
  return `this run declares both \`session.allowAllHosts: true\` and a network allowlist (${allowHosts.join(", ")}); the two are mutually exclusive by the portable config schema, and no posture can be chosen for a contradictory declaration — keeping the list re-arms the plain-HTTP silent hang the grant exists to escape, and dropping it silently widens a declared restriction. remedy: declare exactly one — \`session.allowHosts\` for a restricted run, or \`session.allowAllHosts: true\` for unrestricted egress.`;
}

/**
 * Refusal for declared hosts on a backend that cannot restrict the session to
 * them. Proceeding would run with unrestricted egress under a report that lists
 * the declared hosts.
 */
export function networkEnforcementGapMessage(allowHosts: readonly string[]): string {
  return `this run declares a network allowlist (${allowHosts.join(", ")}), but the configured backend adapter does not enforce one (ADR-004 decision 6): it does not declare \`capabilities.enforcesNetworkAllowlist\`, so the sessions it stands up would reach any host the process can reach while the run report listed the declared hosts — a restriction the evidence would imply and the run never had. remedy: either configure a backend that enforces network restriction (the Shuru adapter does), or remove \`session.allowHosts\` and accept unrestricted egress explicitly.`;
}

/**
 * Refusal for `allowAllHosts` on a non-enforcing backend. Its sessions are
 * unrestricted anyway, but the report would record the grant as enforced, a
 * claim such a backend cannot make.
 */
export function allowAllHostsEnforcementGapMessage(): string {
  return "this run declares `session.allowAllHosts: true`, but the configured backend adapter does not enforce a network posture at all (ADR-004 decision 6): it does not declare `capabilities.enforcesNetworkAllowlist`, so its sessions reach whatever the process can reach as an accident of the substrate, not as the enforced grant the run report would record (`network.unrestricted: true` claims the backend applied exactly what was declared). remedy: either configure a backend that enforces network posture (the Shuru adapter does), or remove `session.allowAllHosts` and accept the backend's implicit, unenforced egress explicitly.";
}
