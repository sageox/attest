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
 */
export const INSTALL_COMMAND = "brew tap superhq-ai/tap && brew install shuru";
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
