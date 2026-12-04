import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A minimal valid PCM WAV, built in memory: never a committed binary, never a
 * recording of anyone. The samples are silence.
 *
 * Layout is the canonical 44-byte header (RIFF chunk, `fmt ` chunk with PCM
 * format 1, `data` chunk) followed by 16-bit mono samples, the shape
 * Chromium's `--use-file-for-fake-audio-capture` decodes.
 */
export function syntheticWavBytes(sampleCount = 160, sampleRate = 16_000): Buffer {
  return syntheticWavBytesShaped({ sampleCount, sampleRate });
}

export interface SyntheticWavShape {
  sampleCount?: number;
  sampleRate?: number;
  /** `fmt ` format code. 1 is PCM, 3 is IEEE float. 0xFFFE (EXTENSIBLE) writes
   *  the 40-byte body whose sub-format GUID carries the real code. */
  formatCode?: number;
  /** For `formatCode: 0xfffe`: the format code the sub-format GUID's first two
   *  bytes carry (1 = PCM, 3 = float). Defaults to PCM. */
  extensibleSubFormat?: number;
  channels?: number;
  bitsPerSample?: number;
  omitFmt?: boolean;
  omitData?: boolean;
  /** Size of a `LIST` metadata chunk placed ahead of `fmt `. */
  leadingListChunkBytes?: number;
}

export function syntheticWavBytesShaped(shape: SyntheticWavShape): Buffer {
  const sampleCount = shape.sampleCount ?? 160;
  const sampleRate = shape.sampleRate ?? 16_000;
  const channels = shape.channels ?? 1;
  const bitsPerSample = shape.bitsPerSample ?? 16;
  // Geometry derives from the declared bit depth so byte rate, block align and
  // data size agree for any width.
  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  const blockAlign = bytesPerSample * channels;
  const dataBytes = sampleCount * blockAlign;
  const parts: Buffer[] = [];
  if (shape.leadingListChunkBytes !== undefined) {
    // RIFF chunks are word-aligned: an odd-sized body is followed by one pad
    // byte that the declared size does not count.
    const size = shape.leadingListChunkBytes;
    const list = Buffer.alloc(8 + size + (size % 2));
    list.write("LIST", 0, "latin1");
    list.writeUInt32LE(size, 4);
    list.write("INFO", 8, "latin1");
    parts.push(list);
  }
  if (!shape.omitFmt) {
    const formatCode = shape.formatCode ?? 1;
    // EXTENSIBLE carries a 24-byte extension after the 16-byte PCM body:
    // cbSize (22), valid bits, channel mask, then the 16-byte sub-format GUID
    // whose first two bytes are the real format code.
    const extensible = formatCode === 0xfffe;
    const bodyLength = extensible ? 40 : 16;
    const fmt = Buffer.alloc(8 + bodyLength);
    fmt.write("fmt ", 0, "latin1");
    fmt.writeUInt32LE(bodyLength, 4); // fmt chunk size
    fmt.writeUInt16LE(formatCode, 8); // format code (1 = PCM)
    fmt.writeUInt16LE(channels, 10);
    fmt.writeUInt32LE(sampleRate, 12);
    fmt.writeUInt32LE(sampleRate * blockAlign, 16); // byte rate
    fmt.writeUInt16LE(blockAlign, 20); // block align
    fmt.writeUInt16LE(bitsPerSample, 22);
    if (extensible) {
      fmt.writeUInt16LE(22, 24); // cbSize
      fmt.writeUInt16LE(bitsPerSample, 26); // valid bits per sample
      fmt.writeUInt32LE(0, 28); // channel mask
      // KSDATAFORMAT_SUBTYPE_*: the first two bytes are the WAVE format code,
      // the remaining fourteen are the fixed media-subtype GUID tail.
      fmt.writeUInt16LE(shape.extensibleSubFormat ?? 1, 32);
      Buffer.from("000000001000800000aa00389b71", "hex").copy(fmt, 34);
    }
    parts.push(fmt);
  }
  if (!shape.omitData) {
    // 8-bit PCM is unsigned, so silence is 0x80; wider PCM is signed and silent
    // at zero. A float or foreign code has no PCM layout and keeps the zero fill.
    const resolvedFormat =
      (shape.formatCode ?? 1) === 0xfffe
        ? (shape.extensibleSubFormat ?? 1)
        : (shape.formatCode ?? 1);
    const silence = resolvedFormat === 1 && bitsPerSample === 8 ? 0x80 : 0;
    const data = Buffer.alloc(8 + dataBytes + (dataBytes % 2));
    data.write("data", 0, "latin1");
    data.writeUInt32LE(dataBytes, 4);
    data.fill(silence, 8, 8 + dataBytes);
    parts.push(data);
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "latin1");
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WAVE", 8, "latin1");
  return Buffer.concat([riff, body]);
}

export function writeSyntheticWav(
  dir: string,
  name = "speech.wav",
): { path: string; bytes: Buffer } {
  const bytes = syntheticWavBytes();
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return { path, bytes };
}
