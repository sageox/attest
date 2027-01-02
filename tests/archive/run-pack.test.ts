import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { constants, crc32, deflateSync, inflateSync, zstdCompressSync } from "node:zlib";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { joinPng, recompressPng, splitPng } from "../../src/archive/png-pixels.js";
import { packRun, unpackRun } from "../../src/archive/run-pack.js";

/** Runs in place of `link`, the first step after a pack has been read back. */
const onLink = vi.hoisted(() => ({
  run: undefined as undefined | ((from: string, to: string) => void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: async (from: string, to: string) => {
      onLink.run?.(from, to);
      return real.link(from, to);
    },
  };
});
afterEach(() => {
  onLink.run = undefined;
});
const noLinks = (): never => {
  throw Object.assign(new Error("links are not supported here"), { code: "ENOTSUP" });
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-pack-"));
  tempDirs.push(dir);
  return dir;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** Scanlines cycle through all five row filters; IDAT is split in two. */
function png(seed: number, options: { level?: number; interlace?: number } = {}): Buffer {
  const [width, height, channels] = [40, 25, 3];
  const rows = Buffer.alloc(height * (width * channels + 1));
  for (let i = 0; i < rows.length; i++) rows[i] = (i * seed * 31) & 0xff;
  for (let y = 0; y < height; y++) rows[y * (width * channels + 1)] = y % 5;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, options.interlace ?? 0], 8);
  const data = deflateSync(rows, { level: options.level ?? 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from("Title\0kept")),
    chunk("IDAT", data.subarray(0, 20)),
    chunk("IDAT", data.subarray(20)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Filtered scanlines and every other chunk, read without the code under test. */
function contentOf(file: Buffer): { rows: string; chunks: string[] } {
  const idat: Buffer[] = [];
  const chunks: string[] = [];
  for (let at = 8; at < file.length; ) {
    const end = at + 12 + file.readUInt32BE(at);
    if (file.toString("latin1", at + 4, at + 8) === "IDAT")
      idat.push(file.subarray(at + 8, end - 4));
    else chunks.push(file.toString("hex", at, end));
    at = end;
  }
  return { rows: inflateSync(Buffer.concat(idat)).toString("hex"), chunks };
}

const REPORT = '{"finalizeStatus":"passed"}\n';
const SHOT = "scenarios/one/alice/web/001-goto.png";
const REPEAT = "scenarios/one/alice/web/002-click.png";

function makeRun(files: Record<string, Buffer | string> = {}): string {
  const runDir = join(scratch(), "run_x");
  const all = {
    "run-report.json": REPORT,
    [SHOT]: png(1),
    [REPEAT]: png(1),
    "scenarios/one/alice/web/empty.log": "",
    ...files,
  };
  for (const [path, bytes] of Object.entries(all)) {
    mkdirSync(dirname(join(runDir, path)), { recursive: true });
    writeFileSync(join(runDir, path), bytes);
  }
  return runDir;
}

/** A pack written by hand, for contents `packRun` would never produce. */
function handmadePack(records: (object | string)[]): string {
  const frames = records.flatMap((record) => {
    if (typeof record === "string") return [Buffer.from(record)];
    const json = Buffer.from(JSON.stringify(record));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    return [length, json];
  });
  const path = join(scratch(), "handmade.attestpack");
  const params = { [constants.ZSTD_c_checksumFlag]: 1 };
  writeFileSync(
    path,
    Buffer.concat([
      zstdCompressSync(Buffer.concat(frames), { params }),
      Buffer.from("attestpack-end\n"),
    ]),
  );
  return path;
}
const opening = (files: number) => ({ kind: "pack", version: 1, runId: "run_x", files });
const textRecord = (path: string, text: string) => [
  {
    kind: "bytes",
    path,
    size: text.length,
    sha256: createHash("sha256").update(text).digest("hex"),
  },
  text,
];

const listing = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();

describe("a PNG split into pixels and joined again", () => {
  it("keepsEveryScanlineFilterAndMetadataChunk", async () => {
    const original = png(3);
    const split = splitPng(original);
    if (split === undefined) throw new Error("a plain screenshot must split");
    expect(contentOf(await joinPng(split.body, split.layout))).toEqual(contentOf(original));
  });

  it("givesBackTheVeryBytesOfAScreenshotTheRunRecompressed", async () => {
    const recompressed = await recompressPng(png(3, { level: 0 }));
    if (recompressed === undefined) throw new Error("an uncompressed PNG must recompress");
    const split = splitPng(recompressed);
    if (split === undefined) throw new Error("a recompressed screenshot must split");
    expect((await joinPng(split.body, split.layout)).equals(recompressed)).toBe(true);
  });

  it("declinesWhatItCouldNotWriteBack: interlaced, damaged, truncated or not a PNG", () => {
    const damaged = png(3);
    damaged[60] = (damaged[60] as number) ^ 1;
    for (const file of [
      png(3, { interlace: 1 }),
      damaged,
      png(3).subarray(0, 90),
      Buffer.from("not an image"),
    ])
      expect(splitPng(file)).toBeUndefined();
  });
});

describe("packing a finished run", () => {
  it("restoresEveryFileAndStoresARepeatOnce", async () => {
    const odd = png(5, { interlace: 1 });
    const runDir = makeRun({ "scenarios/one/alice/web/odd.png": odd });
    const packed = await packRun({ runDir });
    expect(packed.files).toBe(5);

    const into = scratch();
    const restored = await unpackRun({ pack: packed.path, into });
    expect(restored).toBe(join(into, "run_x"));
    expect(listing(restored)).toEqual(listing(runDir));
    expect(readFileSync(join(restored, "run-report.json"), "utf8")).toBe(REPORT);
    expect(readFileSync(join(restored, "scenarios/one/alice/web/empty.log"), "utf8")).toBe("");
    expect(readFileSync(join(restored, "scenarios/one/alice/web/odd.png"))).toEqual(odd);
    expect(contentOf(readFileSync(join(restored, SHOT)))).toEqual(contentOf(png(1)));
    expect(statSync(join(restored, REPEAT)).ino).toBe(statSync(join(restored, SHOT)).ino);
  });

  it("removesTheRunOnlyWhenAsked", async () => {
    const kept = makeRun();
    await packRun({ runDir: kept });
    expect(existsSync(kept)).toBe(true);

    const removed = makeRun();
    const { path } = await packRun({ runDir: removed, remove: true });
    expect(existsSync(removed)).toBe(false);
    expect(listing(await unpackRun({ pack: path }))).toContain(SHOT);
  });

  it("refusesAnUnfinishedRunAnExistingPackAndALink, leaving the run alone", async () => {
    const unfinished = makeRun();
    rmSync(join(unfinished, "run-report.json"));
    await expect(packRun({ runDir: unfinished, remove: true })).rejects.toThrow(
      "only a finished run",
    );

    const taken = makeRun();
    writeFileSync(`${taken}.attestpack`, "someone else's");
    await expect(packRun({ runDir: taken, remove: true })).rejects.toThrow("already exists");
    expect(readFileSync(`${taken}.attestpack`, "utf8")).toBe("someone else's");

    const linked = makeRun();
    symlinkSync("/etc/hosts", join(linked, "hosts"));
    await expect(packRun({ runDir: linked, remove: true })).rejects.toThrow("not a regular file");

    for (const runDir of [unfinished, taken, linked])
      expect(existsSync(join(runDir, SHOT))).toBe(true);
  });

  it("refusesATruncatedOrDamagedPack, and leaves no partial run behind", async () => {
    const { path } = await packRun({ runDir: makeRun() });
    const bytes = readFileSync(path);
    const flipped = Buffer.from(bytes);
    const middle = Math.floor(bytes.length / 2);
    flipped[middle] = (flipped[middle] as number) ^ 0xff;
    for (const broken of [bytes.subarray(0, bytes.length - 40), flipped, Buffer.from("no")]) {
      const dir = scratch();
      writeFileSync(join(dir, "broken.attestpack"), broken);
      await expect(unpackRun({ pack: join(dir, "broken.attestpack") })).rejects.toThrow();
      expect(readdirSync(dir)).toEqual(["broken.attestpack"]);
    }
  });

  it("neverReplacesAnExistingRun", async () => {
    const runDir = makeRun();
    const { path } = await packRun({ runDir });
    writeFileSync(join(runDir, "run-report.json"), "edited since");
    await expect(unpackRun({ pack: path })).rejects.toThrow("already exists");
    expect(readFileSync(join(runDir, "run-report.json"), "utf8")).toBe("edited since");
  });

  it("keepsARunEditedAfterTheReadBack, even when the size did not change", async () => {
    const runDir = makeRun({ "notes.log": "before" });
    onLink.run = () => writeFileSync(join(runDir, "notes.log"), "after!");
    await expect(packRun({ runDir, remove: true })).rejects.toThrow("so it was kept");
    expect(readFileSync(join(runDir, "notes.log"), "utf8")).toBe("after!");
  });

  it("worksWithoutHardLinks, and still never replaces a pack that appeared meanwhile", async () => {
    onLink.run = noLinks;
    const { path } = await packRun({ runDir: makeRun(), remove: true });
    expect(listing(await unpackRun({ pack: path }))).toContain(REPEAT);

    const runDir = makeRun();
    onLink.run = (_from, to) => {
      writeFileSync(to, "someone else's");
      noLinks();
    };
    await expect(packRun({ runDir, remove: true })).rejects.toThrow("already exists");
    expect(readFileSync(`${runDir}.attestpack`, "utf8")).toBe("someone else's");
    expect(existsSync(join(runDir, SHOT))).toBe(true);
  });

  it("refusesAPackClippedAnywhereInItsLastBytesOrCarryingMoreThanItLists", async () => {
    const bytes = readFileSync((await packRun({ runDir: makeRun() })).path);
    for (const missing of [1, 2, 15, 16, 17, 19, 20]) {
      const pack = join(scratch(), "clipped.attestpack");
      writeFileSync(pack, bytes.subarray(0, bytes.length - missing));
      await expect(unpackRun({ pack })).rejects.toThrow("is incomplete");
    }
    const pack = handmadePack([
      opening(1),
      ...textRecord("a.log", "one"),
      { kind: "end", files: 1 },
      "more",
    ]);
    await expect(unpackRun({ pack })).rejects.toThrow("after its last file");
  });

  it("refusesAFileTooLargeToHold, before reading it, in both directions", async () => {
    const size = 512 * 1024 * 1024 + 1;
    const pack = handmadePack([
      opening(1),
      { kind: "bytes", path: "a.log", size, sha256: "0".repeat(64) },
    ]);
    await expect(unpackRun({ pack })).rejects.toThrow("512 MiB");

    const runDir = makeRun({ "huge.log": "" });
    truncateSync(join(runDir, "huge.log"), size);
    await expect(packRun({ runDir, remove: true })).rejects.toThrow("512 MiB");
    expect(existsSync(join(runDir, "huge.log"))).toBe(true);
  });

  it("neverMixesUpFilesWhoseNamesDifferOnlyInCase", async () => {
    const pack = handmadePack([
      opening(3),
      ...textRecord("A.log", "first"),
      ...textRecord("B.log", "second"),
      { kind: "same", path: "a.log", as: "B.log" },
      { kind: "end", files: 3 },
    ]);
    const probe = scratch();
    writeFileSync(join(probe, "X"), "");
    if (existsSync(join(probe, "x"))) {
      await expect(unpackRun({ pack })).rejects.toThrow("same name");
      expect(readdirSync(dirname(pack))).toEqual(["handmade.attestpack"]);
    } else {
      const restored = await unpackRun({ pack });
      expect(readFileSync(join(restored, "A.log"), "utf8")).toBe("first");
      expect(readFileSync(join(restored, "a.log"), "utf8")).toBe("second");
    }
  });
});
