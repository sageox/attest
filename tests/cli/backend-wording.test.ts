import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AttestError } from "../../src/app/errors.js";
import { requireKvmAccess, requireShuruBinary } from "../../src/backends/shuru/preflight.js";
import {
  SHURU_INSTALL_COMMAND,
  SHURU_INSTALL_FALLBACK_COMMAND,
  SHURU_KVM_GROUP_COMMAND,
  SHURU_PLATFORM_LIMIT,
} from "../../src/cli/backend-wording.js";
import { diagnosticSchema } from "../../src/contracts/diagnostic.js";

// The CLI restates the bundled backend's install routes and platform limit instead of importing
// them (ADR-004 D1), so this test is the only thing keeping the two copies in agreement. It
// compares the diagnostic a user sees, not the adapter's private constants.

// One row per host the adapter may claim. The guard walks the adapter's actual list against
// this table, so an added platform matches no row and fails.
const HOSTS: { inAdapter: RegExp; inCli: string[] }[] = [
  { inAdapter: /apple silicon/, inCli: ["apple silicon"] },
  { inAdapter: /arm64 linux/, inCli: ["arm64 linux", "/dev/kvm"] },
  { inAdapter: /x86-64 linux/, inCli: ["x86-64 linux", "/dev/kvm"] },
];

function missingBinaryDiagnostic() {
  try {
    requireShuruBinary(() => undefined);
  } catch (err) {
    if (err instanceof AttestError) return diagnosticSchema.parse(err.diagnostics[0]);
    throw err;
  }
  throw new Error("requireShuruBinary must throw when the binary is absent");
}

function adapterPlatforms(): string[] {
  const platforms = z.array(z.string()).parse(missingBinaryDiagnostic().detail?.supportedPlatforms);
  // An empty list would satisfy every "for each platform" assertion below
  // without checking anything.
  expect(platforms.length).toBeGreaterThan(0);
  return platforms;
}

describe("the CLI's copy of the backend wording matches the adapter's diagnostic", () => {
  it("printsTheSameInstallCommandsTheFailedRunHandsBack", () => {
    const diagnostic = missingBinaryDiagnostic();
    expect(diagnostic.detail?.install).toBe(SHURU_INSTALL_COMMAND);
    expect(diagnostic.detail?.installFallback).toBe(SHURU_INSTALL_FALLBACK_COMMAND);
  });

  it("printsTheSameKvmGroupFixTheDeniedBootHandsBack", () => {
    let fix: unknown;
    try {
      requireKvmAccess("linux", () => "denied");
    } catch (err) {
      if (!(err instanceof AttestError)) throw err;
      fix = diagnosticSchema.parse(err.diagnostics[0]).detail?.fix;
    }
    expect(fix).toBe(SHURU_KVM_GROUP_COMMAND);
  });

  it("namesTheSamePlatformsTheAdapterSaysItSupports", () => {
    const platforms = adapterPlatforms();
    // Substring, not equality: the adapter's list is prose, the CLI's is one clause. What must
    // not drift is which hosts each names.
    for (const host of ["Apple Silicon", "ARM64 Linux", "x86-64 Linux", "/dev/kvm"]) {
      expect(SHURU_PLATFORM_LIMIT).toContain(host);
      expect(platforms.join(" ")).toContain(host);
    }
  });

  it("namesEveryPlatformTheAdapterLISTS_includingOneAddedLater", () => {
    const unrepresented: string[] = [];
    const limit = SHURU_PLATFORM_LIMIT.toLowerCase();
    for (const platform of adapterPlatforms()) {
      const host = HOSTS.find((candidate) => candidate.inAdapter.test(platform.toLowerCase()));
      if (host === undefined || !host.inCli.every((phrase) => limit.includes(phrase))) {
        unrepresented.push(platform);
      }
    }
    expect(unrepresented).toEqual([]);
  });
});
