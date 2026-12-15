import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AttestError } from "../../../src/app/errors.js";
import {
  KVM_DEVICE,
  type KvmAccess,
  SHURU_BINARY,
  findExecutableOnPath,
  probeKvmAccess,
  requireKvmAccess,
  requireShuruBinary,
} from "../../../src/backends/shuru/preflight.js";
import { diagnosticSchema } from "../../../src/contracts/diagnostic.js";

/**
 * The lookup is injected because mutating process.env.PATH would race every
 * other suite in the run. The install instruction is asserted as an exact
 * command string so it stays copy-pasteable.
 */

const INSTALL_COMMAND = "brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru";
const INSTALL_FALLBACK_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh";
const KVM_GROUP_COMMAND = 'sudo usermod -aG kvm "$USER"';

function captureFailure(): AttestError {
  try {
    requireShuruBinary(() => undefined);
  } catch (err) {
    if (err instanceof AttestError) return err;
    throw err;
  }
  throw new Error("requireShuruBinary must throw when the binary is absent");
}

describe("shuru preflight: missing binary fails fast", () => {
  it("throwsOneStructuredDiagnosticBlamingTheBinary", () => {
    const err = captureFailure();
    expect(err.diagnostics).toHaveLength(1);

    const diagnostic = diagnosticSchema.parse(err.diagnostics[0]);
    expect(diagnostic.severity).toBe("error");
    expect(diagnostic.code).toBe("attest.backend.shuru.binary-missing");
    expect(diagnostic.detail?.offender).toBe(SHURU_BINARY);
  });

  it("carriesCopyPasteableInstallCommandsInMessageAndDetail", () => {
    const diagnostic = diagnosticSchema.parse(captureFailure().diagnostics[0]);

    expect(diagnostic.detail?.install).toBe(INSTALL_COMMAND);
    expect(diagnostic.detail?.installFallback).toBe(INSTALL_FALLBACK_COMMAND);
    expect(diagnostic.message).toContain(INSTALL_COMMAND);
    expect(diagnostic.message).toContain(INSTALL_FALLBACK_COMMAND);
  });

  it("namesThePlatformLimitSoAnUnsupportedHostDoesNotInstallForNothing", () => {
    const diagnostic = diagnosticSchema.parse(captureFailure().diagnostics[0]);

    expect(diagnostic.detail?.supportedPlatforms).toEqual([
      "macOS 14 (Sonoma) or later on Apple Silicon",
      "ARM64 Linux with /dev/kvm (experimental upstream, install script only)",
      "x86-64 Linux with /dev/kvm (experimental upstream, install script only)",
    ]);
    expect(diagnostic.message).toContain("Apple Silicon");
    expect(diagnostic.message).toContain("ARM64 Linux");
    expect(diagnostic.message).toContain("x86-64 Linux");
    // An Intel Mac and Windows are the hosts left out; the message must not tell
    // an x86-64 Linux user, who can now run Shuru, that no x86 build exists.
    expect(diagnostic.message).toContain("no build for Intel Macs or Windows");
    expect(diagnostic.message).not.toContain("no x86 build");
  });

  it("statesThatAttestDoesNotInstall", () => {
    expect(captureFailure().message).toContain("Attest does not install it for you");
  });
});

describe("shuru preflight: present binary", () => {
  it("looksUpExactlyTheBackendBinaryAndReturnsItsPath", () => {
    const asked: string[] = [];
    const resolved = requireShuruBinary((name) => {
      asked.push(name);
      return "/opt/homebrew/bin/shuru";
    });

    expect(asked).toEqual([SHURU_BINARY]);
    expect(resolved).toBe("/opt/homebrew/bin/shuru");
  });

  it("makesNoVersionComparison: any resolved path passes, whatever it points at", () => {
    // The lookup makes no version comparison: a path that could not answer
    // `--version` still passes. The minimum-version check is a separate gate.
    expect(requireShuruBinary(() => "/nonexistent/shuru")).toBe("/nonexistent/shuru");
  });

  it("treatsAnEmptyLookupResultAsMissing", () => {
    expect(() => requireShuruBinary(() => "")).toThrow(AttestError);
  });
});

describe("findExecutableOnPath", () => {
  let dir: string;
  let other: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-preflight-"));
    other = mkdtempSync(join(tmpdir(), "attest-preflight-empty-"));
    writeFileSync(join(dir, SHURU_BINARY), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, SHURU_BINARY), 0o755);
    writeFileSync(join(dir, "not-executable"), "");
    chmodSync(join(dir, "not-executable"), 0o644);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  });

  it("findsAnExecutableInTheFirstMatchingPathEntry", () => {
    const env = { PATH: [other, dir].join(delimiter) };
    expect(findExecutableOnPath(SHURU_BINARY, env)).toBe(join(dir, SHURU_BINARY));
  });

  it("skipsNonExecutableFilesAndEmptyPathEntries", () => {
    const env = { PATH: ["", dir].join(delimiter) };
    expect(findExecutableOnPath("not-executable", env)).toBeUndefined();
  });

  it("returnsUndefinedWhenPathIsUnsetOrHasNoMatch", () => {
    expect(findExecutableOnPath(SHURU_BINARY, {})).toBeUndefined();
    expect(findExecutableOnPath(SHURU_BINARY, { PATH: other })).toBeUndefined();
  });
});

describe("the shuru binary is resolved to an absolute path", () => {
  it("absolutizesARelativePathEntrySoTheProbeAndTheLaunchRunTheSameFile", () => {
    // A `.` or relative PATH entry would otherwise name a different file once
    // the launch changes directory to the run root.
    const resolved = requireShuruBinary(() => "bin/shuru");
    expect(isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(resolve("bin/shuru"));
  });
});

describe("shuru preflight: the KVM device a Linux boot needs", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-kvm-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("probeAnswersMissingUsableOrDeniedForThisUser", () => {
    expect(probeKvmAccess(join(dir, "absent"))).toBe("missing");
    writeFileSync(join(dir, "open"), "");
    chmodSync(join(dir, "open"), 0o600);
    expect(probeKvmAccess(join(dir, "open"))).toBe("usable");
    // Root passes access(2) whatever the mode, so only a non-root run can see a denial.
    if (process.getuid?.() !== 0) {
      writeFileSync(join(dir, "closed"), "");
      chmodSync(join(dir, "closed"), 0o400);
      expect(probeKvmAccess(join(dir, "closed"))).toBe("denied");
    }
  });

  function refusal(access: KvmAccess) {
    try {
      requireKvmAccess("linux", () => access);
    } catch (err) {
      if (err instanceof AttestError) return diagnosticSchema.parse(err.diagnostics[0]);
      throw err;
    }
    return undefined;
  }

  it("letsAUsableDeviceThrough", () => {
    expect(refusal("usable")).toBeUndefined();
  });

  it("refusesADeniedDeviceWithTheGroupFixBeforeAnyBoot", () => {
    const diagnostic = refusal("denied");
    expect(diagnostic?.code).toBe("attest.backend.shuru.kvm-denied");
    expect(diagnostic?.detail?.offender).toBe(KVM_DEVICE);
    expect(diagnostic?.detail?.fix).toBe(KVM_GROUP_COMMAND);
    expect(diagnostic?.message).toContain(`  ${KVM_GROUP_COMMAND}`);
    expect(diagnostic?.message).toContain("log out and back in");
  });

  it("refusesAMissingDeviceWithoutSendingTheUserToAGroupThatCannotHelp", () => {
    const diagnostic = refusal("missing");
    expect(diagnostic?.code).toBe("attest.backend.shuru.kvm-missing");
    expect(diagnostic?.detail?.offender).toBe(KVM_DEVICE);
    expect(diagnostic?.message).not.toContain("usermod");
  });

  it("neverProbesOnMacOS_whereTheVmBootsWithoutKvm", () => {
    let probed = false;
    requireKvmAccess("darwin", () => {
      probed = true;
      return "missing";
    });
    expect(probed).toBe(false);
  });
});
