import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { writeFileAtomic } from "../../src/cli/init.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("writeFileAtomic refuses a pre-created temp path", () => {
  // The entropy parameter is injected only to make the temp name knowable to the attacker
  // this test plays.
  it("aPreCreatedSymlinkAtTheTempPathIsRefusedAndItsTargetSurvives", () => {
    const scaffold = mkdtempSync(join(tmpdir(), "attest-init-atomic-"));
    const outside = mkdtempSync(join(tmpdir(), "attest-init-victim-"));
    tempDirs.push(scaffold, outside);

    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "untouched");

    const entropy = "pinned-by-test";
    const dest = join(scaffold, "attest.config.ts");
    symlinkSync(victim, join(scaffold, `attest.config.ts.${entropy}.tmp`));

    expect(() => writeFileAtomic(dest, "scaffolded content", undefined, entropy)).toThrow(/EEXIST/);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
  });

  it("aFreshEntropySuffixWritesAndRenamesNormally", () => {
    const scaffold = mkdtempSync(join(tmpdir(), "attest-init-atomic-ok-"));
    tempDirs.push(scaffold);
    const dest = join(scaffold, "plain.txt");
    writeFileAtomic(dest, "content");
    expect(readFileSync(dest, "utf8")).toBe("content");
  });
});
