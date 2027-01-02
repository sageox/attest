import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

import { decodePngLuminance } from "../../../src/publication/screens/png.js";
import { compactScreenshots } from "../../../src/runtime/runner/evidence-compact.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** Stored, not compressed: the extreme of a capture that favors speed. */
function looselyCompressedPng(): Buffer {
  const [width, height] = [100, 80];
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let i = 0; i < rows.length; i++) rows[i] = (i >> 5) & 0xff;
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 2;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("screenshots are recompressed once the run is over", () => {
  it("shrinksThemWithTheSamePixelsAndKeepsSharedFilesShared", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "attest-compact-"));
    tempDirs.push(runDir);
    const web = join(runDir, "scenarios", "one", "alice", "web");
    mkdirSync(web, { recursive: true });
    const original = looselyCompressedPng();
    const broken = original.subarray(0, 9000);
    writeFileSync(join(web, "a.png"), original);
    linkSync(join(web, "a.png"), join(web, "b.png"));
    writeFileSync(join(web, "broken.png"), broken);

    await compactScreenshots(runDir);

    const compacted = readFileSync(join(web, "a.png"));
    expect(compacted.length).toBeLessThan(original.length / 2);
    const pixels = decodePngLuminance(original);
    expect(pixels).not.toBeNull();
    expect(decodePngLuminance(compacted)).toEqual(pixels);
    expect(statSync(join(web, "b.png")).ino).toBe(statSync(join(web, "a.png")).ino);
    // what cannot be decoded stays exactly as captured, and no temp file is left
    expect(readFileSync(join(web, "broken.png"))).toEqual(broken);
    expect(readdirSync(web).sort()).toEqual(["a.png", "b.png", "broken.png"]);
  });

  it("isHarmlessForARunWithNoEvidence", async () => {
    await expect(compactScreenshots(join(tmpdir(), "attest-no-such-run"))).resolves.toBeUndefined();
  });
});
