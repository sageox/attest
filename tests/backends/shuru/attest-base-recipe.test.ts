import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * A Shuru guest has the host's CPU, so provision.sh must pick the Node tarball
 * and checksum by the guest's `uname -m`. Only one architecture's branch can
 * run for real on any one machine, so both are driven here through the real
 * script with stubs on PATH. The `sha256sum` stub records what it was asked to
 * verify and then fails, which stops the script before it unpacks or installs.
 */

const recipeDir = fileURLToPath(new URL("../../../scripts/attest-base/", import.meta.url));
const provision = join(recipeDir, "provision.sh");

function pinned(): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const line of readFileSync(join(recipeDir, "node-version.env"), "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) pins[match[1]] = match[2];
  }
  return pins;
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function runProvisionAs(guestArch: string) {
  const dir = mkdtempSync(join(tmpdir(), "attest-base-recipe-"));
  scratch.push(dir);
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("uname", `echo "${guestArch}"`);
  stub("curl", `printf '%s\\n' "$@" > "${dir}/curl.args"`);
  stub("sha256sum", `cat > "${dir}/sha256sum.stdin"; exit 1`);

  const result = spawnSync("/bin/sh", [provision, recipeDir], {
    encoding: "utf8",
    env: { PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
  });
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined;
  return {
    status: result.status,
    stderr: result.stderr,
    curlArgs: read("curl.args")?.trim().split("\n"),
    verified: read("sha256sum.stdin"),
  };
}

describe("attest-base recipe: the Node tarball follows the guest's CPU", () => {
  const pins = pinned();
  const version = pins.ATTEST_BASE_NODE_VERSION;

  it("pinsADistinctChecksumForEachArchitecture", () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.ATTEST_BASE_NODE_SHA256_ARM64).toMatch(/^[0-9a-f]{64}$/);
    expect(pins.ATTEST_BASE_NODE_SHA256_X64).toMatch(/^[0-9a-f]{64}$/);
    // One value pasted under both keys would pass the shape checks above.
    expect(pins.ATTEST_BASE_NODE_SHA256_ARM64).not.toBe(pins.ATTEST_BASE_NODE_SHA256_X64);
  });

  it.each([
    { guestArch: "aarch64", nodeArch: "linux-arm64", key: "ATTEST_BASE_NODE_SHA256_ARM64" },
    { guestArch: "x86_64", nodeArch: "linux-x64", key: "ATTEST_BASE_NODE_SHA256_X64" },
  ])("fetchesAndVerifiesTheTarballPinnedFor_$guestArch", ({ guestArch, nodeArch, key }) => {
    const tarball = `node-v${version}-${nodeArch}.tar.xz`;
    const run = runProvisionAs(guestArch);

    // Stopped by the sha256sum stub, not by anything before it.
    expect(run.status).toBe(1);
    expect(run.curlArgs?.at(-1)).toBe(`https://nodejs.org/dist/v${version}/${tarball}`);
    expect(run.verified).toBe(`${pins[key]}  ${tarball}\n`);
  });

  it("refusesAGuestArchitectureWithNoPinnedTarballBeforeDownloadingAnything", () => {
    const run = runProvisionAs("riscv64");

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no Node tarball is pinned for guest architecture riscv64");
    expect(run.curlArgs).toBeUndefined();
    expect(run.verified).toBeUndefined();
  });
});
