/**
 * Builds the `shuru run` command line (ADR-004 D8). There is no raw-flag
 * passthrough: user configuration could otherwise re-enable network access
 * outside the allowlist or mount outside the resolved file list.
 */

import { AttestError, offense } from "../../app/errors.js";
import type { SessionSpec } from "../../runtime/orchestrator/provider.js";
import type { ResolvedShuruConfig, ShuruSecretBinding } from "./config.js";
import { GUEST_DAEMON_PORT, SHURU_PROXY_CA_PATH } from "./protocol.js";

export interface StagedMount {
  /** Relative to the staging root: Shuru rejects a mount source outside its CWD. */
  source: string;
  /** Absolute guest path. */
  location: string;
}

export interface BuildRunArgsInput {
  spec: Pick<SessionSpec, "allowHosts" | "allowAllHosts" | "secretNames">;
  config: ResolvedShuruConfig;
  mounts: readonly StagedMount[];
  hostPort: number;
  descriptorPath: string;
  entryPath: string;
  /**
   * Always passed: without `--config`, `shuru run` merges `./shuru.json` from
   * its CWD, which can add `:rw` mounts, `allow_host_writes`, network, ports
   * and `secrets[].command` (a host command).
   */
  configPath: string;
}

function configOffense(message: string, subject: string): AttestError {
  return AttestError.of(offense("attest.backend.shuru.config", message, subject));
}

/**
 * A name with no binding is refused, not skipped: a skipped secret surfaces as
 * an authentication error inside the application under test.
 */
export function resolveSecretFlags(
  secretNames: readonly string[],
  bindings: Readonly<Record<string, ShuruSecretBinding>> | undefined,
  allowHosts: readonly string[],
  allowAllHosts = false,
): string[] {
  const flags: string[] = [];
  for (const name of secretNames) {
    const binding = bindings?.[name];
    if (binding === undefined) {
      throw configOffense(
        `session approves secret "${name}" but the Shuru adapter has no binding for it. Add one to the provider config: secrets: { ${name}: { env: "<HOST_ENV_VAR>", hosts: ["<host>"] } }. Attest never carries the value itself (ADR-004 decision 5) — only the adapter can resolve it.`,
        name,
      );
    }
    if (binding.hosts.length === 0) {
      throw configOffense(
        `secret binding "${name}" declares no hosts; Shuru substitutes a secret only into requests for named hosts, so a hostless binding can never apply`,
        name,
      );
    }
    // Secret-host interception is per-host and independent of the allowlist, so
    // a bound host is still substituted into under allow-all.
    if (allowHosts.length === 0 && !allowAllHosts) {
      // Only the empty allowlist is refused. Whether a non-empty one covers the
      // binding's hosts is not checked: that would guess at grammar Shuru owns
      // (ADR-004 D6).
      throw configOffense(
        `secret "${name}" is bound to ${binding.hosts.join(", ")}, but this session's allowHosts is empty, which denies all network access — the secret could never be used. Declare the hosts in the session's allowHosts, or drop the approved secret name.`,
        name,
      );
    }
    flags.push("--secret", `${name}=${binding.env}@${binding.hosts.join(",")}`);
  }
  return flags;
}

/**
 * Refuses a real-mode session in which no approved, bound secret has a host
 * value: the guest's placeholder would reach the provider and fail as a 401
 * inside the VM. None-set rather than any-unset, because the adapter cannot
 * tell which key the model needs. Names variables, never values.
 */
export function refuseUnsetSecretUnderRealMode(
  spec: Pick<SessionSpec, "browser" | "secretNames">,
  bindings: Readonly<Record<string, ShuruSecretBinding>> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // A render-only browser navigates nothing and calls no model.
  if (spec.browser?.mode !== "real") return;
  // An unbound name is resolveSecretFlags' refusal, with its own remedy.
  const bound = (spec.secretNames ?? []).flatMap((name) => {
    const binding = bindings?.[name];
    return binding === undefined ? [] : [{ name, env: binding.env }];
  });
  if (bound.length === 0) return;
  if (bound.some(({ env: variable }) => (env[variable] ?? "") !== "")) return;
  const vars = bound.map(({ env: variable }) => variable);
  throw configOffense(
    `this run drives a real browser, whose model calls need an API key, but none of the session's bound secrets has a value on the host: ${vars.map((v) => `${v} is ${env[v] === undefined ? "not set" : "empty"}`).join(", ")}. The provider would receive a placeholder and answer 401 from inside the VM. remedy: \`export ${vars[0]}=…\` (the key your model uses) in the shell that runs attest exec, or pass --dry-run to run web scenarios through the deterministic simulator.`,
    bound.map(({ name }) => name).join(", "),
  );
}

/**
 * Refuses a real-mode session whose `baseUrl` is loopback: inside the microVM
 * `localhost` is the VM itself. The address is refused, never rewritten, and
 * an unparseable `baseUrl` passes through (ADR-004 D4).
 */
export function refuseLoopbackBaseUrlUnderRealMode(
  spec: Pick<SessionSpec, "baseUrl" | "browser">,
): void {
  // A render-only browser navigates nothing and calls no model.
  if (spec.browser?.mode !== "real") return;
  let hostname: string;
  try {
    hostname = new URL(spec.baseUrl).hostname.toLowerCase();
  } catch {
    return;
  }
  // Two WHATWG serializations survive parsing in a spelling the canonical
  // checks below would miss: a NAME keeps its root-label trailing dot
  // ("localhost." ≠ "localhost"; IPv4 literals re-serialize dotless), and an
  // IPv4-mapped IPv6 literal reads back in hex ("[::ffff:127.0.0.1]" becomes
  // "::ffff:7f00:1") — both are matched explicitly.
  const bare = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const loopback =
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "::1" ||
    // Unspecified addresses: "connect to this machine" spellings that resolve
    // to the VM itself inside the guest, exactly like loopback.
    bare === "0.0.0.0" ||
    bare === "::" ||
    // "[::ffff:0.0.0.0]" after hex serialization — mapped-unspecified.
    bare === "::ffff:0:0" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare) ||
    // IPv4-mapped loopback after hex serialization: high byte 0x7f in the low
    // 32 bits is all of 127/8.
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare);
  if (!loopback) return;
  throw configOffense(
    `session.baseUrl "${spec.baseUrl}" is a loopback address, but this run drives a real browser inside a microVM — and inside the VM, localhost is the VM itself, so the app under test is unreachable and every navigation would fail as an opaque connection error. remedy: address the host-served app by the host's LAN IP — \`session: { baseUrl: "http://<lan-ip>:<port>" }\` (macOS: \`ipconfig getifaddr en0\`; Linux: \`hostname -I\`), make the app listen on 0.0.0.0 rather than 127.0.0.1, and declare network access (an allowHosts entry for an HTTPS app, or \`allowAllHosts: true\` for plain HTTP).`,
    spec.baseUrl,
  );
}

export const BASE_URL_SECRET_BOUND_CODE = "attest.backend.shuru.base-url-secret-bound";

/**
 * Refuses a real-mode session whose `baseUrl` host has an approved secret
 * bound to it: Shuru's proxy presents its own certificate on that connection
 * and the guest's Chromium refuses it (stagehand-launch.ts).
 *
 * Doubtful cases pass, because a missed refusal still fails closed in the
 * browser while a wrong one turns away a working session: only `https:` on
 * the default port is refused, and `*.suffix` does not cover the bare suffix.
 * Unapproved bindings are never passed to Shuru, so only approved names count.
 */
export function refuseSecretBoundBaseUrlUnderRealMode(
  spec: Pick<SessionSpec, "baseUrl" | "browser" | "secretNames">,
  bindings: Readonly<Record<string, ShuruSecretBinding>> | undefined,
): void {
  // A render-only browser navigates nothing and calls no model.
  if (spec.browser?.mode !== "real") return;
  let hostname: string;
  try {
    const url = new URL(spec.baseUrl);
    // WHATWG drops a scheme's default port, so "" is 443 here.
    if (url.protocol !== "https:" || url.port !== "") return;
    hostname = url.hostname;
  } catch {
    return;
  }
  // Compared as DNS names: case-insensitive, and the root-label trailing dot
  // WHATWG keeps on a name ("app.example.com.") names the same host.
  const canonical = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");
  const host = canonical(hostname);
  if (host === "") return;
  for (const name of spec.secretNames ?? []) {
    const pattern = bindings?.[name]?.hosts.find((entry) => {
      const bound = canonical(entry);
      if (bound === "*") return true;
      return bound.startsWith("*.") ? host.endsWith(bound.slice(1)) : host === bound;
    });
    if (pattern === undefined) continue;
    throw AttestError.of(
      offense(
        BASE_URL_SECRET_BOUND_CODE,
        `session.baseUrl "${spec.baseUrl}" is on a host that secret "${name}" is bound to (${pattern}), and this run drives a real browser. Pages in the session's browser cannot use a bound secret: the browser refuses the connection that would carry it, so the app under test would fail to load with a certificate error. remedy: take that host out of the secret's \`hosts\` in the backend's \`secrets\` config, or serve the app from a host no secret is bound to and send the secret from server-side code (a REST step or the app's own backend) instead of from the page.`,
        name,
        { host, pattern },
      ),
    );
  }
}

/**
 * Two absences are deliberate: no `--allow-net` when `allowHosts` is empty
 * (deny-all is Shuru's default), and never `--allow-host-writes`, which would
 * let a `:rw` mount write to the host filesystem (ADR-004 D9).
 */
export function buildRunArgs(input: BuildRunArgsInput): string[] {
  const { spec, config, mounts, hostPort, descriptorPath, entryPath, configPath } = input;
  const args = ["run", "--config", configPath, "--from", config.checkpoint];

  if (config.cpus !== undefined) args.push("--cpus", String(config.cpus));
  if (config.memoryMb !== undefined) args.push("--memory", String(config.memoryMb));
  // `diskSizeMb` is not forwarded: `run --from <checkpoint>` ignores
  // `--disk-size` yet echoes it in the boot banner as though honoured.

  // Port forwarding needs no network grant.
  args.push("-p", `${hostPort}:${GUEST_DAEMON_PORT}`);

  for (const mount of mounts) {
    // `:ro` is spelled out rather than left to Shuru's default so a future
    // default change cannot silently hand a session a writable host mount.
    args.push("--mount", `${mount.source}:${mount.location}:ro`);
  }

  if (spec.allowAllHosts === true && spec.allowHosts.length > 0) {
    // The schema makes the two mutually exclusive. The adapter does not pick one:
    // keeping the list re-arms the SNI trap below, dropping it widens a declared
    // restriction.
    throw configOffense(
      `session declares both allowAllHosts and allowHosts (${spec.allowHosts.join(", ")}); the two are mutually exclusive by the portable config schema, so this spec was not produced by the core — refusing rather than choosing a network posture`,
      "allowAllHosts",
    );
  }

  if (spec.allowAllHosts === true) {
    // Bare --allow-net with no --allow-host: the per-host allowlist matches TLS
    // SNI, so one --allow-host beside the grant makes plain HTTP hang silently.
    // Secret-bound hosts stay individually intercepted.
    args.push("--allow-net");
  } else if (spec.allowHosts.length > 0) {
    // Shuru grants no network at all without --allow-net; --allow-host then
    // narrows that grant to exactly the declared hosts.
    args.push("--allow-net");
    for (const host of spec.allowHosts) args.push("--allow-host", host);
  }

  args.push(
    ...resolveSecretFlags(
      spec.secretNames ?? [],
      config.secrets,
      spec.allowHosts,
      spec.allowAllHosts === true,
    ),
  );

  // Set unconditionally: with a `--secret` binding, TLS to the bound host is
  // signed by the proxy's per-boot CA, and Node reads this variable only at
  // process start. Node ignores a path that does not exist.
  args.push(
    "--",
    "env",
    `NODE_EXTRA_CA_CERTS=${SHURU_PROXY_CA_PATH}`,
    "node",
    entryPath,
    descriptorPath,
  );
  return args;
}
