import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BaselineEntry, baselineFileSchema } from "../../src/contracts/inventory.js";
import {
  BASELINE_FILENAME,
  BaselineError,
  baselinePathIn,
  canonicalBaseline,
  readBaseline,
  serializeBaseline,
  shrinkBaseline,
  writeBaseline,
} from "../../src/devices/baseline.js";

const entry = (
  device: "desktop" | "phone",
  page: string,
  name: string,
  container = "main",
  role: BaselineEntry["role"] = "button",
): BaselineEntry => ({ device, page, container, role, name });

const POOL: BaselineEntry[] = [
  entry("phone", "/lists/:id", "Reason", "form /lists/:id/delete", "textbox"),
  entry("phone", "*", "Menu", "banner"),
  entry("desktop", "/lists/:id", "Delete", "main", "menuitem"),
  entry("desktop", "/settings", "Save"),
  entry("phone", "/settings", "Save"),
  entry("phone", "/Settings", "Save"),
  entry("phone", "/settings", "save"),
  entry("phone", "/settings", "Save", ""),
];

/** Mulberry32: a seeded PRNG so a failing shuffle reproduces. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function subset<T>(items: readonly T[], random: () => number): T[] {
  return items.filter(() => random() < 0.6);
}

describe("the canonical baseline", () => {
  // Red-first risk 9a: the writer must not depend on discovery order.
  it("writesIdenticalBytesForEveryOrderingAndDuplicationOfTheSameGaps", () => {
    const random = prng(7);
    const expected = serializeBaseline(canonicalBaseline(POOL));
    for (let round = 0; round < 200; round++) {
      const input = shuffled([...POOL, ...subset(POOL, random)], random);
      expect(serializeBaseline(canonicalBaseline(input))).toBe(expected);
    }
  });

  it("sortsByDeviceDisplayOrderThenPageContainerRoleNameByCodePoint", () => {
    const file = canonicalBaseline(POOL);
    expect(file.uncovered.map((e) => `${e.device} ${e.page} ${e.container} ${e.name}`)).toEqual([
      "desktop /lists/:id main Delete",
      "desktop /settings main Save",
      "phone * banner Menu",
      "phone /Settings main Save",
      "phone /lists/:id form /lists/:id/delete Reason",
      "phone /settings  Save",
      "phone /settings main Save",
      "phone /settings main save",
    ]);
  });

  it("writesTheSchemaShapeWithATrailingNewline", () => {
    const text = serializeBaseline(canonicalBaseline(POOL));
    expect(text.endsWith("}\n")).toBe(true);
    expect(baselineFileSchema.parse(JSON.parse(text)).uncovered).toHaveLength(POOL.length);
    expect(Object.keys(JSON.parse(text).uncovered[0])).toEqual([
      "device",
      "page",
      "container",
      "role",
      "name",
    ]);
  });
});

describe("shrinkBaseline", () => {
  it("adoptsEveryGapWhenNoFileExists", () => {
    expect(shrinkBaseline(undefined, POOL)).toEqual({
      file: canonicalBaseline(POOL),
      newGaps: [],
    });
  });

  // Red-first risk 9b: whatever the run found, the result is a subset of the old file.
  it("neverGrowsAnExistingFileWhateverTheRunFound", () => {
    const random = prng(11);
    for (let round = 0; round < 200; round++) {
      const old = canonicalBaseline(subset(POOL, random));
      const found = shuffled(subset(POOL, random), random);
      const { file, newGaps } = shrinkBaseline(old, found);
      const oldKeys = new Set(old.uncovered.map((e) => JSON.stringify(e)));
      for (const kept of file.uncovered) expect(oldKeys.has(JSON.stringify(kept))).toBe(true);
      expect(file.uncovered.length).toBeLessThanOrEqual(old.uncovered.length);
      // old ∩ found, and the rest of found is reported, not added
      const foundKeys = new Set(
        found.map((e) => JSON.stringify(canonicalBaseline([e]).uncovered[0])),
      );
      expect(file.uncovered.every((e) => foundKeys.has(JSON.stringify(e)))).toBe(true);
      expect(newGaps.every((e) => !oldKeys.has(JSON.stringify(e)))).toBe(true);
      expect(file.uncovered.length + newGaps.length).toBe(foundKeys.size);
    }
  });

  it("dropsAFixedGapAndReportsANewOne", () => {
    const old = canonicalBaseline([POOL[0] as BaselineEntry, POOL[1] as BaselineEntry]);
    const { file, newGaps } = shrinkBaseline(old, [
      POOL[1] as BaselineEntry,
      POOL[2] as BaselineEntry,
    ]);
    expect(file.uncovered).toEqual([POOL[1]]);
    expect(newGaps).toEqual([POOL[2]]);
  });
});

describe("reading and writing the file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-baseline-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("roundTripsThroughDisk", () => {
    const path = baselinePathIn(dir);
    expect(path.endsWith(BASELINE_FILENAME)).toBe(true);
    expect(readBaseline(path)).toBeUndefined();
    writeBaseline(path, canonicalBaseline(POOL));
    expect(readBaseline(path)).toEqual(canonicalBaseline(POOL));
    expect(readFileSync(path, "utf8")).toBe(serializeBaseline(canonicalBaseline(POOL)));
  });

  it.each([
    ["not json", "{"],
    ["an unknown key", JSON.stringify({ version: 1, uncovered: [], note: "x" })],
    ["a wrong version", JSON.stringify({ version: 2, uncovered: [] })],
    [
      "unsorted entries",
      JSON.stringify({
        version: 1,
        uncovered: [entry("phone", "/b", "B"), entry("desktop", "/a", "A")],
      }),
    ],
    [
      "duplicate entries",
      JSON.stringify({
        version: 1,
        uncovered: [entry("phone", "/b", "B"), entry("phone", "/b", "B")],
      }),
    ],
  ])("refuses %s", (_label, text) => {
    const path = baselinePathIn(dir);
    writeFileSync(path, text);
    expect(() => readBaseline(path)).toThrow(BaselineError);
  });
});
