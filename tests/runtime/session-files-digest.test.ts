import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SessionFile } from "../../src/index.js";
import { sessionFilesDigest } from "../../src/runtime/session-files.js";

// The digest is a cache key for a loaded module tree, so it must be injective.
// Each pair below is first shown to collide under a weaker encoding: two
// ordinary different lists would not detect a regression.

function file(location: string, text: string, writable?: boolean): SessionFile {
  return {
    location,
    content: { kind: "text", text },
    ...(writable === undefined ? {} : { writable }),
  };
}

// NUL-separated fields with no length prefix.
function legacyDigest(files: readonly SessionFile[]): string {
  const hash = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.location < b.location ? -1 : 1))) {
    hash.update(f.location);
    hash.update("\0");
    hash.update(f.content.kind === "text" ? f.content.text : f.content.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

// A NUL is a legal byte in file content, so one file's content can spell out a
// second file's separator, location and content.
const ABSORBED = file("/a/one.js", "x\0/a/two.js\0y");
const SPLIT_A = file("/a/one.js", "x");
const SPLIT_B = file("/a/two.js", "y");

// NUL framing plus the entry count and flags. It still collides on the pair
// below, which pins the length prefix specifically.
function framedNulDigest(files: readonly SessionFile[]): string {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => (a.location < b.location ? -1 : 1));
  const part = (bytes: Uint8Array | string): void => {
    hash.update(bytes);
    hash.update("\0");
  };
  part(String(sorted.length));
  for (const f of sorted) {
    part(f.location);
    part(f.content.kind);
    part(f.content.kind === "text" ? f.content.text : f.content.bytes);
    part(f.writable === true ? "rw" : "ro");
  }
  return hash.digest("hex");
}

// Fields shift by one boundary; entry count, kinds and writability are equal, so
// only the length prefix can tell these apart.
const SHIFTED_LEFT: SessionFile[] = [file("/a", "p"), file("/b", "q\0ro\0/c\0text\0r")];
const SHIFTED_RIGHT: SessionFile[] = [file("/a", "p\0ro\0/b\0text\0q"), file("/c", "r")];

describe("sessionFilesDigest is an injective encoding of the resolved list", () => {
  it("theCollisionPairIsRealUnderTheOldEncoding: the premise, proven rather than assumed", () => {
    // If this stops being equal the pair no longer tests what it claims: rebuild
    // the case, do not delete it.
    expect(legacyDigest([ABSORBED])).toBe(legacyDigest([SPLIT_A, SPLIT_B]));
  });

  it("distinguishesTheCollisionPair: a one-file list is not a two-file list", () => {
    expect(sessionFilesDigest([ABSORBED])).not.toBe(sessionFilesDigest([SPLIT_A, SPLIT_B]));
  });

  it("neverSharesACacheEntryForTheCollisionPair: the consequence the digest exists to prevent", () => {
    const loaded = new Map<string, string>();
    loaded.set(sessionFilesDigest([ABSORBED]), "modules of the one-file list");
    loaded.set(sessionFilesDigest([SPLIT_A, SPLIT_B]), "modules of the two-file list");
    expect(loaded.size).toBe(2);
    expect(loaded.get(sessionFilesDigest([SPLIT_A, SPLIT_B]))).toBe("modules of the two-file list");
  });

  it("keepsEveryAdversarialPairDistinct: the boundary between fields is never ambiguous", () => {
    const pairs: Array<[SessionFile[], SessionFile[]]> = [
      [[ABSORBED], [SPLIT_A, SPLIT_B]],
      [[file("/a/x", "\0y")], [file("/a/x\0", "y")]],
      [[file("/ab", "c")], [file("/a", "bc")]],
      [[file("/a/x", "y")], [file("/a/x", "y", true)]],
      [
        [file("/a/x", "hi")],
        [{ location: "/a/x", content: { kind: "bytes", bytes: Buffer.from("hi", "utf8") } }],
      ],
      [[file("/a/q", "y")], [file("/a/q", "y"), file("/a/z", "")]],
    ];
    const digests = new Set<string>();
    for (const [left, right] of pairs) {
      expect(sessionFilesDigest(left)).not.toBe(sessionFilesDigest(right));
      digests.add(sessionFilesDigest(left));
      digests.add(sessionFilesDigest(right));
    }
    expect(digests.size).toBe(pairs.length * 2);
  });

  it("lengthPrefixesAreWhatSeparateTheFields: framing the entries is not enough", () => {
    // Premise: with NUL framing plus count and flags these two lists still share
    // a hash.
    expect(framedNulDigest(SHIFTED_LEFT)).toBe(framedNulDigest(SHIFTED_RIGHT));
    expect(sessionFilesDigest(SHIFTED_LEFT)).not.toBe(sessionFilesDigest(SHIFTED_RIGHT));
  });

  it("stillIgnoresListORDER: reuse must survive a re-sorted list", () => {
    expect(sessionFilesDigest([SPLIT_A, SPLIT_B])).toBe(sessionFilesDigest([SPLIT_B, SPLIT_A]));
  });
});
