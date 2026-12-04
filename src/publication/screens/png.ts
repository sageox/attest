/**
 * Must decode bit-identically to the receiving server's PNG decoder. Supports
 * bit depth 8, colour types 0, 2, 3, 4 and 6, non-interlaced: every PNG a
 * Chromium screenshot produces. Anything else decodes to `null`.
 */
import { inflateSync } from "node:zlib";

export interface LuminanceImage {
  width: number;
  height: number;
  /** Row-major `Y = (299R + 587G + 114B) / 1000`, floored; alpha ignored. */
  luma: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * A viewport screenshot is ~1-4 MP (DPR 2 included); 32 MP admits full-page
 * captures while bounding the synchronous inflate at ~128 MiB for RGBA.
 */
const MAX_PIXELS = 1 << 25;

const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function luminance(r: number, g: number, b: number): number {
  return Math.floor((299 * r + 587 * g + 114 * b) / 1000);
}

/** The Paeth predictor (PNG spec §9.4): the neighbour nearest `a + b - c`. */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function decodePngLuminance(bytes: Uint8Array): LuminanceImage | null {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < SIGNATURE.length || !data.subarray(0, 8).equals(SIGNATURE)) return null;
  let offset = 8;
  let header: { width: number; height: number; colorType: number } | undefined;
  let palette: Uint8Array | undefined;
  const idat: Buffer[] = [];
  let idatClosed = false;
  let ended = false;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > data.length) return null;
    const body = data.subarray(offset + 8, offset + 8 + length);
    // The server's decoder verifies every chunk CRC; a capture the server cannot
    // decode must not get a client hash either.
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(end - 4))
      return null;
    offset = end;
    if (header === undefined && type !== "IHDR") return null;
    if (type === "IHDR") {
      if (header !== undefined || length !== 13) return null;
      const width = body.readUInt32BE(0);
      const height = body.readUInt32BE(4);
      const [bitDepth, colorType, compression, filter, interlace] = body.subarray(8, 13);
      if (width === 0 || height === 0 || width * height > MAX_PIXELS) return null;
      if (bitDepth !== 8 || CHANNELS[colorType] === undefined) return null;
      if (compression !== 0 || filter !== 0 || interlace !== 0) return null;
      header = { width, height, colorType };
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0 || length > 768 || idat.length > 0) return null;
      palette = new Uint8Array(256);
      for (let i = 0; i < length / 3; i++)
        palette[i] = luminance(body[3 * i], body[3 * i + 1], body[3 * i + 2]);
      // Indices past the palette read as opaque black, as libpng and the server's decoder do.
    } else if (type === "IDAT") {
      // Image data must be one consecutive run; decoders ignore IDATs after it.
      if (!idatClosed) idat.push(body);
    } else if (type === "IEND") {
      ended = true;
      break;
    } else if (idat.length > 0) {
      idatClosed = true;
    }
  }
  if (header === undefined || idat.length === 0 || !ended) return null;
  if (header.colorType === 3 && palette === undefined) return null;
  const { width, height, colorType } = header;
  const channels = CHANNELS[colorType];
  const stride = width * channels;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch {
    return null;
  }
  if (raw.length !== expected) return null;

  const luma = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1) + 1;
    const priorStart = rowStart - (stride + 1);
    const filterType = raw[rowStart - 1];
    // Unfilter in place: each row's predictors read the already-reconstructed
    // left neighbour and prior row (PNG spec §9.2; bpp = channels at depth 8).
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? raw[rowStart + i - channels] : 0;
      const up = y > 0 ? raw[priorStart + i] : 0;
      const upLeft = y > 0 && i >= channels ? raw[priorStart + i - channels] : 0;
      let predicted: number;
      switch (filterType) {
        case 0:
          predicted = 0;
          break;
        case 1:
          predicted = left;
          break;
        case 2:
          predicted = up;
          break;
        case 3:
          predicted = (left + up) >> 1;
          break;
        case 4:
          predicted = paeth(left, up, upLeft);
          break;
        default:
          return null;
      }
      raw[rowStart + i] = (raw[rowStart + i] + predicted) & 0xff;
    }
    const out = y * width;
    for (let x = 0; x < width; x++) {
      const p = rowStart + x * channels;
      switch (colorType) {
        case 0:
        case 4:
          luma[out + x] = raw[p];
          break;
        case 3:
          luma[out + x] = palette?.[raw[p]] ?? 0;
          break;
        default:
          luma[out + x] = luminance(raw[p], raw[p + 1], raw[p + 2]);
      }
    }
  }
  return { width, height, luma };
}
