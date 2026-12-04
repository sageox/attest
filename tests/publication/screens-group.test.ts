import { describe, expect, it, vi } from "vitest";

import * as dhash from "../../src/publication/screens/dhash.js";

import { hamming } from "../../src/publication/screens/dhash.js";
import { type GroupableCapture, groupCaptures } from "../../src/publication/screens/group.js";

const BASE = "0000000000000000";

function away(bits: number): string {
  return (2n ** BigInt(bits) - 1n).toString(16).padStart(16, "0");
}

function capture(overrides: Partial<GroupableCapture>): GroupableCapture {
  return { surface: "web", route: "/signup/verify", dhash: BASE, structHash: "", ...overrides };
}

describe("screen grouping rule (contract §4)", () => {
  it("does no distance work for a bucket already joined by structure", () => {
    const distance = vi.spyOn(dhash, "hamming");
    try {
      const captures = Array.from({ length: 1_000 }, (_, index) =>
        capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: index.toString(16).padStart(16, "0") }),
      );
      expect(groupCaptures(captures)).toEqual([captures.map((_, index) => index)]);
      expect(distance).not.toHaveBeenCalled();
    } finally {
      distance.mockRestore();
    }
  });

  it("checks non-root pixel hashes as bridges while skipping joined pairs", () => {
    const distance = vi.spyOn(dhash, "hamming");
    try {
      expect(
        groupCaptures([
          capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: BASE }),
          capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: away(30) }),
          capture({ dhash: away(35) }),
        ]),
      ).toEqual([[0, 1, 2]]);
      expect(distance).toHaveBeenCalledTimes(2);
      expect(distance).not.toHaveBeenCalledWith(BASE, away(30));
    } finally {
      distance.mockRestore();
    }
  });

  it("builds its distances exactly", () => {
    expect(hamming(BASE, away(6))).toBe(6);
    expect(hamming(BASE, away(7))).toBe(7);
  });

  it("merges one screen across personas: equal outline, pixels far apart", () => {
    const groups = groupCaptures([
      capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: BASE }),
      capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: away(30) }),
    ]);
    expect(groups).toEqual([[0, 1]]);
  });

  it("splits Code entry from Wrong code: different outline, pixels past the tolerance", () => {
    const groups = groupCaptures([
      capture({ structHash: "aaaaaaaaaaaaaaaa", dhash: BASE }),
      capture({ structHash: "bbbbbbbbbbbbbbbb", dhash: away(9) }),
    ]);
    expect(groups).toEqual([[0], [1]]);
  });

  it("merges at dHash distance 6 and splits at 7 when no outline decides", () => {
    expect(groupCaptures([capture({}), capture({ dhash: away(6) })])).toEqual([[0, 1]]);
    expect(groupCaptures([capture({}), capture({ dhash: away(7) })])).toEqual([[0], [1]]);
  });

  it("never treats two empty outlines as equal", () => {
    expect(
      groupCaptures([capture({ structHash: "" }), capture({ structHash: "", dhash: away(20) })]),
    ).toEqual([[0], [1]]);
  });

  it("never merges across routes or surfaces, even with identical hashes", () => {
    const same = { structHash: "aaaaaaaaaaaaaaaa", dhash: BASE };
    expect(
      groupCaptures([
        capture(same),
        capture({ ...same, route: "/signup" }),
        capture({ ...same, surface: "tui" }),
      ]),
    ).toEqual([[0], [1], [2]]);
  });

  it("links transitively (single link) and orders groups by first capture", () => {
    // 0 and 3 are 10 bits apart but both within 5 of 2; 1 is another route
    // and becomes its own group, ordered after the group 0 opened.
    const groups = groupCaptures([
      capture({ route: "/a", dhash: BASE }),
      capture({ route: "/b", dhash: BASE }),
      capture({ route: "/a", dhash: away(5) }),
      capture({ route: "/a", dhash: away(10) }),
    ]);
    expect(groups).toEqual([[0, 2, 3], [1]]);
  });
});
