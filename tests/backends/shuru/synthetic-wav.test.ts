import { describe, expect, it } from "vitest";

import { syntheticWavBytesShaped } from "./synthetic-wav.js";

describe("syntheticWavBytesShaped", () => {
  const RIFF_HEADER = 12;
  const FMT_CHUNK = 8 + 16;
  const DATA_HEADER = 8;

  it("encodes8BitPcmSilenceAsTheUnsignedMidpoint_notZero", () => {
    // 8-bit PCM is unsigned: 0x80 is silence, 0x00 is full negative swing.
    const wav = syntheticWavBytesShaped({ bitsPerSample: 8, sampleCount: 4 });
    const firstSample = RIFF_HEADER + FMT_CHUNK + DATA_HEADER;
    expect(wav[firstSample]).toBe(0x80);
    expect(wav.subarray(firstSample, firstSample + 4)).toEqual(Buffer.alloc(4, 0x80));
    const wide = syntheticWavBytesShaped({ bitsPerSample: 16, sampleCount: 2 });
    expect(wide.subarray(firstSample, firstSample + 4)).toEqual(Buffer.alloc(4, 0));
  });

  it("resolvesTheExtensibleSubFormatBeforeChoosing8BitSilence", () => {
    // EXTENSIBLE carries a 40-byte `fmt ` body, so the data starts 24 bytes
    // later. A float sub-format has no PCM layout and keeps the zero fill.
    const EXT_FMT_CHUNK = 8 + 40;
    const firstSample = RIFF_HEADER + EXT_FMT_CHUNK + DATA_HEADER;
    const pcm = syntheticWavBytesShaped({ formatCode: 0xfffe, bitsPerSample: 8, sampleCount: 2 });
    expect(pcm[firstSample]).toBe(0x80);
    const float = syntheticWavBytesShaped({
      formatCode: 0xfffe,
      extensibleSubFormat: 3,
      bitsPerSample: 8,
      sampleCount: 2,
    });
    expect(float[firstSample]).toBe(0);
  });

  it("padsAnOddDataBodyToWordAlignmentWithoutCountingThePadInTheChunkSize", () => {
    // A 1-byte data body needs a pad byte that the chunk's size field does not
    // count and the RIFF form size does.
    const wav = syntheticWavBytesShaped({ bitsPerSample: 8, sampleCount: 1 });
    const dataStart = RIFF_HEADER + FMT_CHUNK;
    expect(wav.toString("latin1", dataStart, dataStart + 4)).toBe("data");
    expect(wav.readUInt32LE(dataStart + 4)).toBe(1);
    expect(wav.length).toBe(dataStart + DATA_HEADER + 1 + 1);
    expect(wav[wav.length - 1]).toBe(0);
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  });

  it("derivesGeometryFromTheDeclaredBitDepthAndChannelCount", () => {
    const wav = syntheticWavBytesShaped({ bitsPerSample: 24, channels: 2, sampleRate: 48_000 });
    const fmtBody = RIFF_HEADER + 8;
    const blockAlign = wav.readUInt16LE(fmtBody + 12);
    expect(blockAlign).toBe(3 * 2);
    expect(wav.readUInt32LE(fmtBody + 8)).toBe(48_000 * blockAlign);
    expect(wav.readUInt16LE(fmtBody + 14)).toBe(24);
  });
});
