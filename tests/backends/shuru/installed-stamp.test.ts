import { linkSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installedStamp } from "../../../src/backends/shuru/staging.js";

/** A cached guest runtime is reused between runs, so it must notice an in-place dependency patch. */
describe("the stamp of an installed package in the guest runtime's cache key", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-stamp-"));
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "export const a = 1;");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("staysTheSameForAnUntouchedInstall", () => {
    expect(installedStamp(dir)).toBe(installedStamp(dir));
  });

  it("changesWhenAFileIsPatchedInPlace_evenToTheSameSize", () => {
    const file = join(dir, "dist", "index.js");
    utimesSync(file, 1_000, 1_000);
    const before = installedStamp(dir);
    writeFileSync(file, "export const a = 2;");
    expect(installedStamp(dir)).not.toBe(before);
  });

  it("staysTheSameWhenAnotherProjectHardLinksTheSameFile", () => {
    const before = installedStamp(dir);
    const other = mkdtempSync(join(tmpdir(), "attest-stamp-other-"));
    try {
      linkSync(join(dir, "dist", "index.js"), join(other, "index.js"));
      expect(installedStamp(dir)).toBe(before);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("leavesNestedInstallsToTheirOwnStamp", () => {
    const before = installedStamp(dir);
    mkdirSync(join(dir, "node_modules", "other"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "other", "index.js"), "1");
    expect(installedStamp(dir)).toBe(before);
  });
});
