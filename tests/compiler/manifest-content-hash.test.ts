// The emit tests compare manifest hashes to sha256ContentHashForFile, the same
// function, so a wrong but deterministic hash stays green there. These pin it to
// precomputed `shasum -a 256` values.
import { describe, expect, it } from "vitest";

import { sha256ContentHash } from "../../src/compiler/manifest.js";

describe("sha256ContentHash: sha256 content-hash parity (freshness contract)", () => {
  it.each([
    ["", "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["hello", "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"],
    ["hello\n", "sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"],
    ["a\nb\n", "sha256:911169ddaaf146aff539f58c26c489af3b892dff0fe283c1c264c65ae5aa59a2"],
  ])("hashes %j to its shasum -a 256 value", (content, hash) => {
    expect(sha256ContentHash(content)).toBe(hash);
  });

  it("does NOT normalize CRLF — CRLF and LF content produce DIFFERENT hashes", () => {
    const crlf = sha256ContentHash("a\r\nb\r\n");
    const lf = sha256ContentHash("a\nb\n");
    expect(crlf).toBe("sha256:58055bdcc73787eb88c78d36f0b4939e9c5dc1c3ad17e25cc85a6833cf1a0cab");
    expect(lf).toBe("sha256:911169ddaaf146aff539f58c26c489af3b892dff0fe283c1c264c65ae5aa59a2");
    expect(crlf).not.toBe(lf);
  });

  it("hashes a Buffer and its utf8-string equivalent identically", () => {
    expect(sha256ContentHash(Buffer.from("hello", "utf8"))).toBe(sha256ContentHash("hello"));
  });
});
