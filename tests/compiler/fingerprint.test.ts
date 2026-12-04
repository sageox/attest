// Determinism tests only prove the OID is stable, which a wrong but consistent
// hash also satisfies. These pin gitBlobOid to precomputed `git hash-object
// --stdin` values, so no git binary is needed at test time.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { gitBlobOid, gitBlobOidForFile } from "../../src/compiler/fingerprint.js";

describe("gitBlobOid: git blob object-id parity (freshness contract)", () => {
  it.each([
    ["", "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"],
    // No trailing newline: the header length is the raw byte count.
    ["hello", "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0"],
    ["hello\n", "ce013625030ba8dba906f756967f9e9ca394464a"],
    ["a\nb\n", "422c2b7ab3b3c668038da977e4e93a5fc623169c"],
  ])("hashes %j to git's blob OID", (content, oid) => {
    expect(gitBlobOid(content)).toBe(oid);
  });

  it("does NOT normalize CRLF — CRLF and LF content produce DIFFERENT OIDs", () => {
    const crlf = gitBlobOid("a\r\nb\r\n");
    const lf = gitBlobOid("a\nb\n");
    expect(crlf).toBe("c30dea8a3641ea99b125d04d599d843712292759");
    expect(lf).toBe("422c2b7ab3b3c668038da977e4e93a5fc623169c");
    expect(crlf).not.toBe(lf);
  });

  it("hashes a Buffer and its utf8-string equivalent identically", () => {
    expect(gitBlobOid(Buffer.from("hello", "utf8"))).toBe(gitBlobOid("hello"));
  });
});

describe("gitBlobOidForFile: dirty-tree file content → blob OID", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-fingerprint-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads on-disk bytes and matches git's blob OID (no index/commit needed)", () => {
    const file = join(dir, "greet.md");
    writeFileSync(file, "hello\n");
    expect(gitBlobOidForFile(file)).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});
