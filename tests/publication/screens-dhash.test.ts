import { readFileSync, readdirSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { dhashLuminance, dhashPng, hamming } from "../../src/publication/screens/dhash.js";
import { decodePngLuminance } from "../../src/publication/screens/png.js";
import { type PngColorType, encodePng, grayPng, pngChunk, rgbPng } from "./png-encode.js";

const GOLDEN_DIR = new URL("./fixtures/dhash/", import.meta.url);

describe("dHash golden parity with the receiving server", () => {
  // Shared with the receiving server; matching hex is the only real
  // proof the two implementations agree, so every expected value comes from
  // the server implementation. Never regenerate expected.json to pass a case.
  // browser-screenshot.png is Chromium's render of browser-screenshot.html, an
  // invented page, so the set holds real anti-aliased pixels and no product UI.
  const expected = z
    .record(z.string(), z.string().regex(/^[0-9a-f]{16}$/))
    .parse(JSON.parse(readFileSync(new URL("expected.json", GOLDEN_DIR), "utf8")));

  it("pins every golden PNG in the directory", () => {
    const pngs = readdirSync(GOLDEN_DIR).filter((name) => name.endsWith(".png"));
    expect(pngs.sort()).toEqual(Object.keys(expected).sort());
    expect(pngs.length).toBeGreaterThanOrEqual(5);
  });

  for (const [name, want] of Object.entries(expected)) {
    it(`reproduces the server hash for ${name}`, () => {
      expect(dhashPng(readFileSync(new URL(name, GOLDEN_DIR)))).toBe(want);
    });
  }
});

// Every expected value is derived by hand from contract §3, not from running
// the implementation (the same cases the receiving server pins).
describe("dHash hand-computed cases", () => {
  const cases: Array<[string, Buffer, string]> = [
    ["brightening left to right sets every bit", grayPng(90, 80, (x) => x * 2), "ffffffffffffffff"],
    [
      "darkening left to right clears every bit",
      grayPng(90, 80, (x) => 250 - x * 2),
      "0000000000000000",
    ],
    ["a flat image has no differences", grayPng(90, 80, () => 128), "0000000000000000"],
    [
      "top half brightens, bottom half darkens",
      grayPng(90, 80, (x, y) => (y < 40 ? x * 2 : 250 - x * 2)),
      "ffffffff00000000",
    ],
    // 18x16 maps every 2x2 block to one cell: dark<light (1), light<dark (0).
    [
      "box averaging maps 2x2 blocks to one cell",
      grayPng(18, 16, (x) => ((x >> 1) % 2 === 0 ? 10 : 200)),
      "aaaaaaaaaaaaaaaa",
    ],
    // Red is luminance 76 and green 149, so red->green rises; a plain channel
    // average would score both 85 and produce zeros.
    [
      "luminance weights distinguish red from green",
      rgbPng(18, 16, (x) => ((x >> 1) % 2 === 0 ? [255, 0, 0] : [0, 255, 0])),
      "aaaaaaaaaaaaaaaa",
    ],
    // 3x2: pixels land in columns 1/4/7 of row 2 and 6; every other box is
    // empty and takes the nearest source pixel, so each row reads
    // 0,0,0,100,100,100,200,200,200 -> bits 00100100.
    [
      "an image smaller than the grid fills empty boxes",
      grayPng(3, 2, (x) => x * 100),
      "2424242424242424",
    ],
  ];
  for (const [name, png, want] of cases) {
    it(name, () => {
      expect(dhashPng(png)).toBe(want);
    });
  }

  it("ignores alpha", () => {
    const samples = new Uint8Array(90 * 80 * 4);
    for (let y = 0; y < 80; y++)
      for (let x = 0; x < 90; x++) samples.set([x * 2, x * 2, x * 2, 0], (y * 90 + x) * 4);
    expect(dhashPng(encodePng({ width: 90, height: 80, colorType: 6, samples }))).toBe(
      "ffffffffffffffff",
    );
  });

  it("floors the box mean rather than rounding it", () => {
    // Column boxes alternate means 100.5 (pixels 100,101) and 100: a rounded
    // mean would read 101 > 100 and set bits that the floored 100 < 100 clears.
    const image = { width: 18, height: 8, luma: new Uint8Array(18 * 8) };
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 18; x++) {
        const box = x >> 1;
        image.luma[y * 18 + x] = box % 2 === 0 ? 100 + (x % 2) : 100;
      }
    expect(dhashLuminance(image)).toBe("0000000000000000");
  });
});

describe("PNG decoding", () => {
  const width = 7;
  const height = 10;
  const gray = (x: number, y: number) => (x * 37 + y * 23) % 256;
  const expectedLuma = Uint8Array.from({ length: width * height }, (_, i) =>
    gray(i % width, Math.floor(i / width)),
  );

  function samplesFor(colorType: PngColorType): { samples: Uint8Array; palette?: number[][] } {
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    const samples = new Uint8Array(width * height * channels);
    const palette: number[][] = [];
    for (let i = 0; i < width * height; i++) {
      const v = expectedLuma[i];
      const pixel =
        colorType === 0
          ? [v]
          : colorType === 2
            ? [v, v, v]
            : colorType === 4
              ? [v, 255 - v]
              : colorType === 6
                ? [v, v, v, 17]
                : [palette.push([v, v, v]) - 1];
      samples.set(pixel, i * channels);
    }
    return colorType === 3 ? { samples, palette } : { samples };
  }

  // Rows cycle through all five filters, so every predictor reconstructs
  // against a real left/up/up-left neighbour in each colour type.
  for (const colorType of [0, 2, 3, 4, 6] as const) {
    it(`reconstructs every filter for colour type ${colorType}`, () => {
      const decoded = decodePngLuminance(
        encodePng({ width, height, colorType, ...samplesFor(colorType) }),
      );
      expect(decoded).not.toBeNull();
      expect(decoded?.width).toBe(width);
      expect(decoded?.height).toBe(height);
      expect(Array.from(decoded?.luma ?? [])).toEqual(Array.from(expectedLuma));
    });
  }

  it("weights RGB channels as 299/587/114 with a floored result", () => {
    const samples = Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]);
    const decoded = decodePngLuminance(encodePng({ width: 4, height: 1, colorType: 2, samples }));
    // 76.245 -> 76, 149.685 -> 149, 29.07 -> 29, (2990+11740+3420)/1000 = 18.15 -> 18
    expect(Array.from(decoded?.luma ?? [])).toEqual([76, 149, 29, 18]);
  });

  const valid = grayPng(9, 8, (x) => x * 20);
  const rejected: Array<[string, () => Buffer]> = [
    ["bytes that are not a PNG", () => Buffer.from("GIF89a")],
    [
      "a 16-bit image",
      () =>
        encodePng({ width: 2, height: 2, colorType: 0, samples: new Uint8Array(8), bitDepth: 16 }),
    ],
    [
      "an interlaced image",
      () =>
        encodePng({ width: 2, height: 2, colorType: 0, samples: new Uint8Array(4), interlace: 1 }),
    ],
    [
      "a corrupted chunk CRC",
      () => {
        // The IDAT chunk's stored CRC sits just before the 12-byte IEND. The
        // pixel data stays intact, so only the CRC check can refuse this.
        const bytes = Buffer.from(valid);
        bytes[bytes.length - 13] ^= 0xff;
        return bytes;
      },
    ],
    ["a stream cut short", () => valid.subarray(0, valid.length - 30)],
    ["a stream with no IEND", () => valid.subarray(0, valid.length - 12)],
    [
      "a palette image with no PLTE",
      () => encodePng({ width: 2, height: 2, colorType: 3, samples: new Uint8Array(4) }),
    ],
    [
      "pixel data shorter than the header promises",
      () => {
        const header = Buffer.alloc(13);
        header.writeUInt32BE(4, 0);
        header.writeUInt32BE(4, 4);
        header[8] = 8;
        header[9] = 0;
        return Buffer.concat([
          valid.subarray(0, 8),
          pngChunk("IHDR", header),
          pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])),
          pngChunk("IEND", Buffer.alloc(0)),
        ]);
      },
    ],
  ];
  for (const [name, build] of rejected) {
    it(`rejects ${name}`, () => {
      expect(decodePngLuminance(build())).toBeNull();
      expect(dhashPng(build())).toBeNull();
    });
  }

  it("accepts the untouched control the rejections are derived from", () => {
    expect(dhashPng(valid)).toBe("ffffffffffffffff");
  });
});

describe("hamming", () => {
  it("counts differing bits across both 32-bit halves", () => {
    expect(hamming("ffffffffffffffff", "0000000000000000")).toBe(64);
    expect(hamming("aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaab")).toBe(1);
    expect(hamming("8000000000000001", "0000000000000000")).toBe(2);
    expect(hamming("0123456789abcdef", "0123456789abcdef")).toBe(0);
  });

  it("never reads a malformed hash as identical", () => {
    expect(hamming("not-hex", "0000000000000000")).toBe(64);
    expect(hamming("", "")).toBe(64);
  });
});
