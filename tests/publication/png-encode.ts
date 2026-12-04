/**
 * Test-only PNG encoder, deliberately independent of src/publication/screens/png.ts
 * (its own CRC table and filter code), so a decoder bug cannot cancel itself out
 * against a shared helper. Each row can use any of the five PNG filters.
 */
import { deflateSync } from "node:zlib";

export type PngColorType = 0 | 2 | 3 | 4 | 6;

const CHANNELS: Record<PngColorType, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const TABLE = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([length, body, sum]);
}

function predictor(filter: number, left: number, up: number, upLeft: number): number {
  switch (filter) {
    case 1:
      return left;
    case 2:
      return up;
    case 3:
      return (left + up) >> 1;
    case 4: {
      const p = left + up - upLeft;
      const pa = Math.abs(p - left);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - upLeft);
      if (pa <= pb && pa <= pc) return left;
      return pb <= pc ? up : upLeft;
    }
    default:
      return 0;
  }
}

export interface EncodeOptions {
  width: number;
  height: number;
  colorType: PngColorType;
  /** Raw samples, row-major, `CHANNELS[colorType]` bytes per pixel. */
  samples: Uint8Array;
  /** RGB triples for colour type 3. */
  palette?: number[][];
  /** Filter for row `y`; defaults to cycling through all five. */
  filterFor?: (y: number) => number;
  bitDepth?: number;
  interlace?: number;
}

export function encodePng(options: EncodeOptions): Buffer {
  const { width, height, colorType, samples } = options;
  const channels = CHANNELS[colorType];
  const stride = width * channels;
  const filtered = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const filter = options.filterFor?.(y) ?? y % 5;
    filtered[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const at = (row: number, col: number) =>
        row < 0 || col < 0 ? 0 : samples[row * stride + col];
      const value = samples[y * stride + i];
      const left = at(y, i - channels);
      const up = at(y - 1, i);
      const upLeft = at(y - 1, i - channels);
      filtered[y * (stride + 1) + 1 + i] = (value - predictor(filter, left, up, upLeft)) & 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = options.bitDepth ?? 8;
  header[9] = colorType;
  header[12] = options.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    ...(options.palette ? [pngChunk("PLTE", Buffer.from(options.palette.flat()))] : []),
    pngChunk("IDAT", deflateSync(filtered)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function rgbPng(
  width: number,
  height: number,
  at: (x: number, y: number) => [number, number, number],
  filterFor?: (y: number) => number,
): Buffer {
  const samples = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) samples.set(at(x, y), (y * width + x) * 3);
  return encodePng({ width, height, colorType: 2, samples, ...(filterFor ? { filterFor } : {}) });
}

export function grayPng(width: number, height: number, at: (x: number, y: number) => number) {
  return rgbPng(width, height, (x, y) => {
    const v = at(x, y);
    return [v, v, v];
  });
}
