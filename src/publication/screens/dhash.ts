/**
 * The receiving server recomputes this hash and the two must agree bit for
 * bit, so every step is integer arithmetic with an explicit rounding rule;
 * tests/publication/fixtures/dhash holds the shared golden vectors.
 */
import { type LuminanceImage, decodePngLuminance } from "./png.js";

// 9 columns give 8 left/right comparisons per row; 8 rows give 64 bits.
const COLS = 9;
const ROWS = 8;

/**
 * 6 of 64 bits absorbs anti-aliasing and small data differences but splits
 * real state changes such as an error banner. Biased toward splitting: a wrong
 * merge hides a screen, a wrong split costs one keypress. The receiving server
 * uses the same value.
 */
export const SAME_SCREEN_DISTANCE = 6;

/**
 * 1. luminance per pixel (the decoder's job);
 * 2. box-average to 9x8: a source pixel belongs to the box its centre falls in,
 *    the box value is the floored mean, and an empty box (source smaller than
 *    the grid) takes the source pixel nearest the box centre;
 * 3. bit (r, c) = 1 when P[r][c] < P[r][c+1], row-major, most significant first.
 */
export function dhashLuminance(image: LuminanceImage): string {
  const { width, height, luma } = image;
  // floor((x + 0.5) * cols / width) in integers, precomputed per column/row.
  const colOf = new Uint8Array(width);
  for (let x = 0; x < width; x++) colOf[x] = Math.floor(((2 * x + 1) * COLS) / (2 * width));
  const sums = new Float64Array(COLS * ROWS);
  const counts = new Float64Array(COLS * ROWS);
  for (let y = 0; y < height; y++) {
    const base = Math.floor(((2 * y + 1) * ROWS) / (2 * height)) * COLS;
    const rowStart = y * width;
    for (let x = 0; x < width; x++) {
      sums[base + colOf[x]] += luma[rowStart + x];
      counts[base + colOf[x]] += 1;
    }
  }
  const grid = new Array<number>(COLS * ROWS);
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const cell = row * COLS + col;
      if (counts[cell] > 0) {
        grid[cell] = Math.floor(sums[cell] / counts[cell]);
        continue;
      }
      const x = Math.floor(((2 * col + 1) * width) / (2 * COLS));
      const y = Math.floor(((2 * row + 1) * height) / (2 * ROWS));
      grid[cell] = luma[y * width + x];
    }
  }
  let hex = "";
  let nibble = 0;
  let bits = 0;
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS - 1; col++) {
      nibble = (nibble << 1) | (grid[row * COLS + col] < grid[row * COLS + col + 1] ? 1 : 0);
      bits += 1;
      if (bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return hex;
}

export function dhashPng(bytes: Uint8Array): string | null {
  const image = decodePngLuminance(bytes);
  return image === null ? null : dhashLuminance(image);
}

const HEX16 = /^[0-9a-f]{16}$/;

function popcount32(value: number): number {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** 64 when either hash is malformed, so a bad hash never reads as identical (the receiving server's rule too). */
export function hamming(a: string, b: string): number {
  if (!HEX16.test(a) || !HEX16.test(b)) return 64;
  const high = Number.parseInt(a.slice(0, 8), 16) ^ Number.parseInt(b.slice(0, 8), 16);
  const low = Number.parseInt(a.slice(8), 16) ^ Number.parseInt(b.slice(8), 16);
  return popcount32(high >>> 0) + popcount32(low >>> 0);
}
