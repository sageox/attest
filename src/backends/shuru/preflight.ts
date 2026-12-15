/**
 * Attest never installs Shuru; it hands back the exact command. The only
 * version check is {@link MIN_SHURU_VERSION}.
 */

import { constants, accessSync } from "node:fs";
import * as path from "node:path";

import { AttestError, offense } from "../../app/errors.js";

export const SHURU_BINARY = "shuru";

/**
 * The CLI prints the same commands from its own copy
 * (`src/cli/backend-wording.ts`): ADR-004 D1 forbids it importing an adapter
 * module, so `tests/cli/backend-wording.test.ts` holds the copies together.
 * The formula is fully qualified because Homebrew 6+ refuses a short name from
 * an untrusted tap (https://docs.brew.sh/Tap-Trust).
 */
export const INSTALL_COMMAND = "brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru";
export const INSTALL_FALLBACK_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh";

const SUPPORTED_PLATFORMS = [
  "macOS 14 (Sonoma) or later on Apple Silicon",
  "ARM64 Linux with /dev/kvm (experimental upstream, install script only)",
  "x86-64 Linux with /dev/kvm (experimental upstream, install script only)",
] as const;

/** Injected so tests need not mutate the process-wide PATH. */
export type BinaryLookup = (name: string) => string | undefined;

/** No PATHEXT handling: both supported platforms are POSIX. */
export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not there, or not executable by us — keep scanning.
    }
  }
  return undefined;
}

function missingBinaryError(): AttestError {
  const message = [
    `The Shuru backend requires the \`${SHURU_BINARY}\` binary, which is not on PATH.`,
    "Attest does not install it for you. Install it yourself:",
    "",
    `  ${INSTALL_COMMAND}`,
    "",
    "or, without Homebrew:",
    "",
    `  ${INSTALL_FALLBACK_COMMAND}`,
    "",
    `Shuru runs on ${SUPPORTED_PLATFORMS.slice(0, -1).join(", on ")}, and on ${SUPPORTED_PLATFORMS.at(-1)}.`,
    "There is no build for Intel Macs or Windows — on those hosts, use a different backend.",
  ].join("\n");

  return AttestError.of(
    offense("attest.backend.shuru.binary-missing", message, SHURU_BINARY, {
      install: INSTALL_COMMAND,
      installFallback: INSTALL_FALLBACK_COMMAND,
      supportedPlatforms: [...SUPPORTED_PLATFORMS],
    }),
  );
}

export const KVM_DEVICE = "/dev/kvm";

/**
 * The usual fix for a denied device: most distributions give it to a `kvm`
 * group. The CLI prints the same line from its own copy, like the install
 * commands above.
 */
export const KVM_GROUP_COMMAND = 'sudo usermod -aG kvm "$USER"';

/** What opening the KVM device for a VM would meet. */
export type KvmAccess = "usable" | "denied" | "missing";

/**
 * `access(2)` answers for this process's credentials, which is what a boot
 * gets: a group joined since this login does not count yet.
 */
export function probeKvmAccess(device: string = KVM_DEVICE): KvmAccess {
  try {
    accessSync(device, constants.R_OK | constants.W_OK);
    return "usable";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "denied";
  }
}

/**
 * Refuses before staging anything: without it, a Linux host that cannot open
 * the device fails only when Shuru boots the VM, in Shuru's words. macOS boots
 * through Virtualization.framework and has no such device.
 */
export function requireKvmAccess(
  platform: NodeJS.Platform = process.platform,
  probe: () => KvmAccess = probeKvmAccess,
): void {
  if (platform !== "linux") return;
  const access = probe();
  if (access === "usable") return;
  if (access === "denied") {
    throw AttestError.of(
      offense(
        "attest.backend.shuru.kvm-denied",
        [
          `The Shuru backend boots each session in a KVM microVM, and this user cannot open ${KVM_DEVICE} for reading and writing.`,
          "On most distributions a `kvm` group owns it (`ls -l /dev/kvm` shows the owner here). Join it, then log out and back in, because a group applies only to new logins:",
          "",
          `  ${KVM_GROUP_COMMAND}`,
        ].join("\n"),
        KVM_DEVICE,
        { fix: KVM_GROUP_COMMAND },
      ),
    );
  }
  throw AttestError.of(
    offense(
      "attest.backend.shuru.kvm-missing",
      [
        `The Shuru backend boots each session in a KVM microVM, and this host has no ${KVM_DEVICE}.`,
        "Enable hardware virtualization (in the firmware, or nested virtualization for a VM), or run outside a container that hides the device.",
        "On a host without KVM, register a session backend of your own.",
      ].join("\n"),
      KVM_DEVICE,
    ),
  );
}

export function requireShuruBinary(lookup: BinaryLookup = findExecutableOnPath): string {
  const resolved = lookup(SHURU_BINARY);
  if (resolved === undefined || resolved === "") throw missingBinaryError();
  // Absolute, so the version probe and the launch (which runs from the run
  // root) execute the same file even when PATH holds a relative entry.
  return path.resolve(resolved);
}

/**
 * Below 0.7.0 Shuru's proxy replaces a secret's placeholder anywhere in the
 * guest-to-upstream stream, request bodies included. Page text carrying a
 * placeholder, which Stagehand ships to the model provider in a request body,
 * would have the real API key swapped in. From 0.7.0 only the request line
 * and header values are substituted (ADR-005 network channels).
 */
export const MIN_SHURU_VERSION = "0.7.0";

function parseVersion(
  text: string,
): { core: [number, number, number]; prerelease: boolean } | undefined {
  // Anchored to shuru's own "shuru X.Y.Z" line, so another component's version
  // elsewhere in the output can never stand in for it.
  // The whole SemVer token, up to a space or the end: `0.7.0-` (a truncated
  // suffix) is no version at all, while `+build` metadata is allowed.
  const match =
    /^\s*(?:shuru\s+)?v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?=\s|$)/.exec(
      text,
    );
  if (match === null) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  };
}

function meetsMinimumShuruVersion(answer: string): boolean {
  const floor = parseVersion(MIN_SHURU_VERSION)?.core as [number, number, number];
  const parsed = parseVersion(answer);
  if (parsed === undefined) return false;
  const found = parsed.core;
  if (found[0] !== floor[0]) return found[0] > floor[0];
  if (found[1] !== floor[1]) return found[1] > floor[1];
  if (found[2] !== floor[2]) return found[2] > floor[2];
  // SemVer orders 0.7.0-rc.1 BELOW 0.7.0: a prerelease of the floor itself may
  // predate the fix the floor exists for. Later prereleases (0.7.1-rc.1) pass.
  return !parsed.prerelease;
}

/**
 * `answer` is the raw `shuru --version` output, or `undefined` when the probe
 * failed. Fails closed: this gate protects bound secrets.
 */
export function requireSupportedShuruVersion(
  answer: string | undefined,
  binary: string,
): asserts answer is string {
  if (answer === undefined) {
    throw AttestError.of(
      offense(
        "attest.backend.shuru.version-unavailable",
        `Cannot verify that \`${binary}\` is shuru ${MIN_SHURU_VERSION} or later: \`${binary} --version\` did not answer. Check that \`${binary} --version\` runs, then retry.`,
        binary,
        { minimumVersion: MIN_SHURU_VERSION },
      ),
    );
  }
  if (meetsMinimumShuruVersion(answer)) return;
  throw AttestError.of(
    offense(
      "attest.backend.shuru.version-unsupported",
      [
        `The Shuru backend requires shuru ${MIN_SHURU_VERSION} or later, and \`${binary} --version\` says "${answer}".`,
        "Older Shuru can substitute a bound secret into request bodies a page under test can influence.",
        "Upgrade it:",
        "",
        "  brew upgrade shuru",
        "",
        "or, without Homebrew:",
        "",
        `  ${INSTALL_FALLBACK_COMMAND}`,
        "",
        "A Shuru upgrade can change the checkpoint format: rebuild the attest-base image afterwards if a session then fails to boot.",
      ].join("\n"),
      binary,
      { minimumVersion: MIN_SHURU_VERSION },
    ),
  );
}
