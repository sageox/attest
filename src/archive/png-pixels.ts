/**
 * Splits a PNG into plain pixels and everything needed to write it back. A PNG
 * is already deflated, so a general compressor finds nothing in it; its plain
 * pixels expose what a run's screenshots share with each other.
 *
 * Joining gives back the same pixels, row filters and metadata chunks. Only the
 * deflate stream can differ, because its bytes depend on the zlib that wrote it.
 */

import { promisify } from "node:util";
import { crc32, deflate, inflate, inflateSync } from "node:zlib";

const inflateAsync = promisify(inflate);
const deflateAsync = promisify(deflate);

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Bounds the inflate: 64 MP covers a tall full-page capture. */
const MAX_PIXELS = 1 << 26;

/**
 * Shared by the recompression at the end of a run and by unpacking, so a
 * screenshot this package recompressed usually unpacks to the very same bytes.
 * Level 9 saved 1% more on real screenshots for three times the time.
 */
const DEFLATE = { level: 6, memLevel: 9 } as const;

export interface PngLayout {
  width: number;
  height: number;
  channels: number;
  /** Bytes before the first IDAT chunk, signature included. */
  head: number;
  /** Bytes after the last IDAT chunk. */
  tail: number;
}

export interface SplitPng {
  layout: PngLayout;
  /** `head`, one filter byte per row, the pixels, then `tail`. */
  body: Buffer;
}

interface PngParts {
  width: number;
  height: number;
  channels: number;
  head: number;
  /** Offset just past the last IDAT chunk. */
  idatEnd: number;
  deflated: Buffer;
  /** Bytes the scanlines inflate to: a filter byte and the pixels of each row. */
  expected: number;
}

/** `undefined` for any file that could not be written back faithfully. */
function readParts(file: Buffer): PngParts | undefined {
  if (file.length < 33 || !file.subarray(0, 8).equals(SIGNATURE)) return undefined;
  if (file.toString("latin1", 12, 16) !== "IHDR") return undefined;
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const channels = CHANNELS[file[25] ?? -1];
  if (file[24] !== 8 || channels === undefined || file[28] !== 0) return undefined;
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) return undefined;

  const idat: Buffer[] = [];
  let head = 0;
  let idatEnd = 0;
  let offset = 8;
  while (offset + 12 <= file.length) {
    const end = offset + 12 + file.readUInt32BE(offset);
    if (end > file.length) return undefined;
    // A damaged chunk would come back repaired, which is not the same file.
    if (crc32(file.subarray(offset + 4, end - 4)) !== file.readUInt32BE(end - 4)) return undefined;
    if (file.toString("latin1", offset + 4, offset + 8) === "IDAT") {
      if (idat.length === 0) head = offset;
      else if (idatEnd !== offset) return undefined;
      idat.push(file.subarray(offset + 8, end - 4));
      idatEnd = end;
    }
    offset = end;
  }
  if (idat.length === 0) return undefined;

  const stride = width * channels;
  const expected = height * (stride + 1);
  return { width, height, channels, head, idatEnd, deflated: Buffer.concat(idat), expected };
}

/** `undefined` for any file this cannot write back faithfully; store it as is. */
export function splitPng(file: Buffer): SplitPng | undefined {
  const parts = readParts(file);
  if (parts === undefined) return undefined;
  const { width, height, channels, head, idatEnd, deflated, expected } = parts;
  const stride = width * channels;
  let rows: Buffer;
  try {
    const inflated = inflateSync(deflated, {
      maxOutputLength: expected,
      info: true,
    }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    // Bytes after the zlib stream would be lost on the way back.
    if (inflated.engine.bytesWritten !== deflated.length) return undefined;
    rows = inflated.buffer;
  } catch {
    return undefined;
  }
  if (rows.length !== expected) return undefined;

  const tail = file.length - idatEnd;
  const body = Buffer.allocUnsafe(head + expected + tail);
  file.copy(body, 0, 0, head);
  file.copy(body, head + expected, idatEnd);
  const filters = body.subarray(head, head + height);
  const pixels = body.subarray(head + height, head + expected);
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1);
    const filter = rows[from] as number;
    if (filter > 4) return undefined;
    filters[y] = filter;
    rows.copy(pixels, y * stride, from + 1, from + 1 + stride);
    if (filter !== 0) unfilterRow(pixels, y, stride, channels, filter);
  }
  return { layout: { width, height, channels, head, tail }, body };
}

/** Deflates on zlib's thread pool, so several images can be joined at once. */
export async function joinPng(body: Buffer, layout: PngLayout): Promise<Buffer> {
  const { width, height, channels, head, tail } = layout;
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (body.length !== head + expected + tail) throw new Error("packed image has the wrong length");
  const filters = body.subarray(head, head + height);
  const pixels = body.subarray(head + height, head + expected);
  const rows = Buffer.allocUnsafe(expected);
  for (let y = 0; y < height; y++) {
    const filter = filters[y] as number;
    rows[y * (stride + 1)] = filter;
    filterRow(pixels, rows, y, stride, channels, filter);
  }
  const data = await deflateAsync(rows, DEFLATE);
  return Buffer.concat([body.subarray(0, head), idatChunk(data), body.subarray(head + expected)]);
}

function idatChunk(data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write("IDAT", 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  return chunk;
}

/**
 * The same image deflated harder, or `undefined` when that is not possible or
 * saves under 5%. Scanlines and metadata are unchanged, so no pixel work runs on
 * the event loop; zlib does the rest on its thread pool.
 */
export async function recompressPng(file: Buffer): Promise<Buffer | undefined> {
  const parts = readParts(file);
  if (parts === undefined) return undefined;
  let data: Buffer;
  try {
    const rows = await inflateAsync(parts.deflated, { maxOutputLength: parts.expected });
    if (rows.length !== parts.expected) return undefined;
    data = await deflateAsync(rows, DEFLATE);
  } catch {
    return undefined;
  }
  const smaller = Buffer.concat([
    file.subarray(0, parts.head),
    idatChunk(data),
    file.subarray(parts.idatEnd),
  ]);
  return smaller.length < file.length * 0.95 ? smaller : undefined;
}

/** The PNG spec's Paeth predictor (§9.4). */
function paeth(left: number, up: number, upLeft: number): number {
  const pa = Math.abs(up - upLeft);
  const pb = Math.abs(left - upLeft);
  const pc = Math.abs(left + up - 2 * upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

// One loop per filter: choosing the filter for every byte made this step most of
// a pack's time. `bpp` equals the channel count at depth 8. Writes to a Buffer
// wrap at 256, which is the arithmetic the filters are defined in.

function unfilterRow(pixels: Buffer, y: number, stride: number, bpp: number, filter: number): void {
  const start = y * stride;
  const end = start + stride;
  // The row above the first is all zeros, and so is the pixel left of each row.
  const above = y > 0 ? pixels.subarray(start - stride, start) : Buffer.alloc(stride);
  const at = (index: number) => pixels[index] as number;
  if (filter === 1) {
    for (let i = start + bpp; i < end; i++) pixels[i] = at(i) + at(i - bpp);
  } else if (filter === 2) {
    for (let i = 0; i < stride; i++) pixels[start + i] = at(start + i) + (above[i] as number);
  } else if (filter === 3) {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? at(start + i - bpp) : 0;
      pixels[start + i] = at(start + i) + ((left + (above[i] as number)) >> 1);
    }
  } else if (filter === 4) {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? at(start + i - bpp) : 0;
      const upLeft = i >= bpp ? (above[i - bpp] as number) : 0;
      pixels[start + i] = at(start + i) + paeth(left, above[i] as number, upLeft);
    }
  }
}

function filterRow(
  pixels: Buffer,
  rows: Buffer,
  y: number,
  stride: number,
  bpp: number,
  filter: number,
): void {
  const start = y * stride;
  const out = y * (stride + 1) + 1;
  const above = y > 0 ? pixels.subarray(start - stride, start) : Buffer.alloc(stride);
  const at = (index: number) => pixels[index] as number;
  if (filter === 0) {
    pixels.copy(rows, out, start, start + stride);
  } else if (filter === 1) {
    for (let i = 0; i < stride; i++)
      rows[out + i] = at(start + i) - (i >= bpp ? at(start + i - bpp) : 0);
  } else if (filter === 2) {
    for (let i = 0; i < stride; i++) rows[out + i] = at(start + i) - (above[i] as number);
  } else if (filter === 3) {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? at(start + i - bpp) : 0;
      rows[out + i] = at(start + i) - ((left + (above[i] as number)) >> 1);
    }
  } else {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? at(start + i - bpp) : 0;
      const upLeft = i >= bpp ? (above[i - bpp] as number) : 0;
      rows[out + i] = at(start + i) - paeth(left, above[i] as number, upLeft);
    }
  }
}
