/**
 * Packs a finished run directory into one file and restores it.
 *
 * Everything goes through a single zstd stream with a long window, so a
 * screenshot is stored as its difference from the ones before it and repeated
 * response bodies cost almost nothing. Text comes back byte for byte; a PNG
 * comes back with the same pixels and metadata (see `png-pixels.ts`).
 *
 * Stream: `<u32 header length><header JSON><body>` per record. The first record
 * describes the pack, the last one closes it, so a truncated pack is refused
 * instead of restoring fewer files. The file ends with `TRAILER`, uncompressed.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, constants as fsConstants } from "node:fs";
import {
  appendFile,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { z } from "zod";

import { pathSegmentSchema, relativePathSchema } from "../contracts/json.js";
import { RUN_REPORT_FILENAME } from "../events/report-file.js";
import { joinPng, splitPng } from "./png-pixels.js";

export const RUN_PACK_EXTENSION = ".attestpack";

/** Working directories beside the runs; the sweep clears any a crash left behind. */
export const STAGING_PREFIX = ".unpack-";
export const DISCARDED_PREFIX = ".packed-";

/**
 * 2^27 = 128 MiB, the largest window zstd decoders accept by default, and the
 * memory packing and unpacking need. It spans about 48 plain 1288x711
 * screenshots, so a repeat further back than that is stored again.
 */
const WINDOW_LOG = 27;

/** A record header is a path and a few numbers. */
const MAX_HEADER_BYTES = 64 * 1024;

/**
 * Each file is held in memory whole, and a pack states its own sizes, so this is
 * what stops a few crafted kilobytes from claiming all of it. Far above any
 * evidence file seen; packing refuses the same size, so every pack unpacks.
 */
const MAX_FILE_BYTES = 512 * 1024 * 1024;

/** Files rebuilt at once while unpacking: twice zlib's four threads keeps them busy. */
const MAX_WRITES = 8;
/** Bounds what those files hold in memory; one larger file still goes alone. */
const MAX_HELD_BYTES = 128 * 1024 * 1024;

/**
 * The last bytes of every complete pack. Node 22 reports no error for a zstd
 * stream that lost its final bytes, and its checksum with them.
 */
const TRAILER = Buffer.from("attestpack-end\n", "latin1");

const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const packSchema = z.object({
  kind: z.literal("pack"),
  version: z.literal(1),
  runId: pathSegmentSchema,
  files: count,
  /** When the run finished. Without it, unpacking would make an old run the newest. */
  finishedAtMs: z.number().nonnegative().optional(),
});
const recordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bytes"), path: relativePathSchema, size: count, sha256: digest }),
  z.object({
    kind: z.literal("png"),
    path: relativePathSchema,
    size: count,
    /** Over the split body: pixels, filters and metadata, not the deflate bytes. */
    sha256: digest,
    layout: z.object({ width: count, height: count, channels: count, head: count, tail: count }),
  }),
  /** The same file as an earlier record's. */
  z.object({ kind: z.literal("same"), path: relativePathSchema, as: relativePathSchema }),
  z.object({ kind: z.literal("end"), files: count }),
]);
type PackRecord = z.infer<typeof recordSchema>;

export class RunPackError extends Error {
  override readonly name = "RunPackError";
}

export interface PackRunResult {
  path: string;
  files: number;
  /** Bytes of the run's files as listed; hard-linked files count once. */
  sourceBytes: number;
  packedBytes: number;
}

export interface PackRunOptions {
  runDir: string;
  /** Default: `<runDir>.attestpack`, beside the run. */
  out?: string;
  /** Delete the run directory once the pack has been read back and matches. */
  remove?: boolean;
  /** Write over an existing pack, once the new one has been read back and matches. */
  replace?: boolean;
  /** Accept a run that never wrote its report. Only for one known to be dead. */
  unfinished?: boolean;
  /**
   * Directory time the caller chose this run by. A run opened since then is left
   * alone; without this, only one opened after packing began would be.
   */
  openedAtMs?: number;
  /** zstd level, default 3. 19 packs screenshots about a quarter smaller and is far slower. */
  level?: number;
}

export async function packRun(opts: PackRunOptions): Promise<PackRunResult> {
  const runDir = resolve(opts.runDir);
  const out = resolve(opts.out ?? `${runDir}${RUN_PACK_EXTENSION}`);
  if (out.startsWith(`${runDir}/`))
    throw new RunPackError("write the pack outside the run it packs");
  if (opts.replace !== true && (await exists(out))) throw new RunPackError(`${out} already exists`);
  // The report is written last (ADR-007). Without it something may still be
  // writing here, and a pack would freeze a partial run.
  const report = await lstat(join(runDir, RUN_REPORT_FILENAME)).catch(() => undefined);
  if (report === undefined && opts.unfinished !== true)
    throw new RunPackError(
      `${runDir} has no ${RUN_REPORT_FILENAME}: only a finished run can be packed`,
    );

  const files = await listFiles(runDir);
  const opened = await openedAt(runDir);
  if (opts.openedAtMs !== undefined && opts.openedAtMs !== opened)
    throw new RunPackError(`${runDir} was opened or changed since it was chosen`);
  const tmp = `${out}.${randomUUID()}.tmp`;
  try {
    await pipeline(
      Readable.from(writeRecords(runDir, files, report?.mtimeMs)),
      createZstdCompress({
        params: {
          [constants.ZSTD_c_compressionLevel]: opts.level ?? 3,
          [constants.ZSTD_c_windowLog]: WINDOW_LOG,
          [constants.ZSTD_c_enableLongDistanceMatching]: 1,
          [constants.ZSTD_c_checksumFlag]: 1,
        },
      }),
      createWriteStream(tmp, { flags: "wx" }),
    );
    await appendFile(tmp, TRAILER);
    // Read back before anything is published or deleted.
    await verifyAgainst(tmp, runDir, files);
    if (opts.replace === true) {
      await flush(tmp);
      await rename(tmp, out);
    } else await publish(tmp, out);
  } finally {
    await rm(tmp, { force: true });
  }
  if (opts.remove === true) {
    // The read-back may have come from the OS cache. The pack is about to be the
    // only copy, so it must survive a power cut first.
    await flush(out);
    await flush(dirname(out));
    await removePacked(runDir, files, opened);
  }
  return {
    path: out,
    files: files.length,
    sourceBytes: uniqueBytes(files),
    packedBytes: (await lstat(out)).size,
  };
}

/** Never replaces a file that appeared at `out` while the pack was being written. */
async function publish(tmp: string, out: string): Promise<void> {
  await linkOrCopy(tmp, out).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "EEXIST" ? new RunPackError(`${out} already exists`) : error;
  });
}

/**
 * Some filesystems have no hard links. The copy is exclusive as `link` is:
 * `rename` and a plain copy would both replace an existing file.
 */
async function linkOrCopy(from: string, to: string): Promise<void> {
  await link(from, to).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw error;
    return copyFile(from, to, fsConstants.COPYFILE_EXCL);
  });
}

async function flush(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface UnpackRunOptions {
  pack: string;
  /** The run directory is created inside this one. Default: beside the pack. */
  into?: string;
}

/** Restores the run and returns its directory. Never touches an existing one. */
export async function unpackRun(opts: UnpackRunOptions): Promise<string> {
  const pack = resolve(opts.pack);
  const into = resolve(opts.into ?? dirname(pack));
  await mkdir(into, { recursive: true });
  const staging = join(into, `${STAGING_PREFIX}${randomUUID()}`);
  let runId = "";
  let finishedAtMs: number | undefined;
  const repeats: { path: string; as: string }[] = [];
  const writes: Promise<void>[] = [];
  const active = new Set<Promise<void>>();
  let held = 0;
  await mkdir(staging);
  try {
    for await (const item of readRecords(pack)) {
      if (item.kind === "pack") {
        runId = item.runId;
        finishedAtMs = item.finishedAtMs;
        if (await exists(join(into, runId)))
          throw new RunPackError(`${join(into, runId)} already exists`);
        continue;
      }
      if (item.kind === "same") {
        repeats.push(item);
        continue;
      }
      // Rebuilding a screenshot costs far more than reading it from the pack.
      while (active.size > 0 && (active.size >= MAX_WRITES || held + item.size > MAX_HELD_BYTES))
        await Promise.race(active);
      held += item.size;
      const write = restore(staging, item.path, async (target) =>
        // Flushed: the run may be packed again over this pack, from these files.
        writeFile(target, await item.file(), { flag: "wx", flush: true }),
      ).finally(() => {
        held -= item.size;
        active.delete(write);
      });
      active.add(write);
      writes.push(write);
      // `writes` is awaited below; until then a failure would count as unhandled.
      write.catch(() => undefined);
    }
    await Promise.all(writes);
    for (const { path, as } of repeats)
      await restore(staging, path, (target) => linkOrCopy(join(staging, as), target));
    if (finishedAtMs !== undefined) {
      const finished = new Date(finishedAtMs);
      await utimes(join(staging, RUN_REPORT_FILENAME), finished, finished);
    }
    await rename(staging, join(into, runId));
  } catch (error) {
    // A write still going would put its file back after the delete.
    await Promise.allSettled(writes);
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return join(into, runId);
}

async function restore(
  staging: string,
  path: string,
  write: (target: string) => Promise<void>,
): Promise<void> {
  const target = join(staging, path);
  await mkdir(dirname(target), { recursive: true });
  await write(target).catch((error: NodeJS.ErrnoException) => {
    // Paths in a pack are unique, so only a case-insensitive disk gets here.
    throw error.code === "EEXIST"
      ? new RunPackError(`${path} has the same name as another file on this disk`)
      : error;
  });
}

interface SourceFile {
  path: string;
  size: number;
  inode: string;
  /** Modified and changed times: an edit in place can leave the size alone. */
  times: string;
}

async function listFiles(runDir: string): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(join(runDir, relative), { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      // Refused, not skipped: a run that comes back smaller must never look complete.
      if (!entry.isFile()) throw new RunPackError(`${path} is not a regular file`);
      if (!relativePathSchema.safeParse(path).success)
        throw new RunPackError(`${JSON.stringify(path)} is not a portable path`);
      const info = await lstat(join(runDir, path), { bigint: true });
      if (info.size > MAX_FILE_BYTES) throw tooLarge(path);
      files.push({
        path,
        size: Number(info.size),
        inode: `${info.dev}:${info.ino}`,
        times: `${info.mtimeNs}:${info.ctimeNs}`,
      });
    }
  };
  await walk("");
  // Same kinds together, in capture order, keeps similar files inside the window.
  const kindOf = (path: string) => path.slice(path.lastIndexOf(".") + 1);
  const rank = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return files.sort((a, b) => rank(kindOf(a.path), kindOf(b.path)) || rank(a.path, b.path));
}

function uniqueBytes(files: readonly SourceFile[]): number {
  return [...new Map(files.map((file) => [file.inode, file.size])).values()].reduce(
    (sum, size) => sum + size,
    0,
  );
}

/** A report rebuilt, a file edited or one added since the listing is not in the pack. */
async function removePacked(
  runDir: string,
  packed: readonly SourceFile[],
  opened: number,
): Promise<void> {
  const state = (files: readonly SourceFile[]) => JSON.stringify(files);
  if (state(await listFiles(runDir)) !== state(packed) || (await openedAt(runDir)) !== opened)
    throw new RunPackError(`${runDir} changed or was opened while being packed, so it was kept`);
  // Moved aside in one step: a delete cut short must not leave half a run under its name.
  const discarded = join(dirname(runDir), `${DISCARDED_PREFIX}${randomUUID()}`);
  await rename(runDir, discarded);
  await rm(discarded, { recursive: true });
}

/** Commands that read a run touch its directory, so it is not packed under them. */
async function openedAt(runDir: string): Promise<number> {
  return (await lstat(runDir)).mtimeMs;
}

async function* writeRecords(
  runDir: string,
  files: readonly SourceFile[],
  finishedAtMs: number | undefined,
): AsyncGenerator<Buffer> {
  const runId = basename(runDir);
  yield frame({ kind: "pack", version: 1, runId, files: files.length, finishedAtMs });
  const seen = new Map<string, string>();
  for (const { path } of files) {
    const file = await readFile(join(runDir, path));
    const key = sha256(file);
    const as = seen.get(key);
    if (as !== undefined) {
      yield frame({ kind: "same", path, as });
      continue;
    }
    seen.set(key, path);
    const png = splitPng(file);
    if (png === undefined || png.body.length > MAX_FILE_BYTES) {
      yield frame({ kind: "bytes", path, size: file.length, sha256: key });
      yield file;
    } else {
      const { body, layout } = png;
      yield frame({ kind: "png", path, size: body.length, sha256: sha256(body), layout });
      yield body;
    }
  }
  yield frame({ kind: "end", files: files.length });
}

function frame(header: PackRecord | z.infer<typeof packSchema>): Buffer {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json]);
}

type ReadItem =
  | z.infer<typeof packSchema>
  | { kind: "file"; path: string; size: number; file: () => Promise<Buffer> }
  | { kind: "same"; path: string; as: string };

/** Every record's contents are checked against its digest before it is yielded. */
async function* readRecords(pack: string): AsyncGenerator<ReadItem> {
  const source = createReadStream(pack, { end: (await streamLength(pack)) - 1 });
  const stream = createZstdDecompress({
    params: { [constants.ZSTD_d_windowLogMax]: WINDOW_LOG },
  });
  // The caller sees either failure through `take`; this keeps the promise handled.
  const pumped = pipeline(source, stream).catch(() => undefined);
  const take = reader(stream);
  const header = async (): Promise<unknown> => {
    const length = (await take(4)).readUInt32BE();
    if (length > MAX_HEADER_BYTES) throw new RunPackError(`${pack} is not a run pack`);
    return JSON.parse((await take(length)).toString("utf8"));
  };
  try {
    const opening = packSchema.parse(await header());
    yield opening;
    const paths = new Set<string>();
    for (;;) {
      const record = recordSchema.parse(await header());
      if (record.kind === "end") {
        if (record.files !== opening.files || paths.size !== opening.files)
          throw new RunPackError(`${pack} holds ${paths.size} of ${opening.files} files`);
        // Reading on to the end is what makes zstd check its checksum.
        if (!(await take.atEnd()))
          throw new RunPackError(`${pack} has more data after its last file`);
        return;
      }
      if (paths.has(record.path)) throw new RunPackError(`${pack} names ${record.path} twice`);
      if (record.kind === "same") {
        if (!paths.has(record.as))
          throw new RunPackError(`${pack} refers to ${record.as} before it appears`);
        paths.add(record.path);
        yield record;
        continue;
      }
      if (record.size > MAX_FILE_BYTES) throw tooLarge(record.path);
      paths.add(record.path);
      const body = await take(record.size);
      if (sha256(body) !== record.sha256)
        throw new RunPackError(`${record.path} is damaged in ${pack}`);
      yield {
        kind: "file",
        path: record.path,
        size: record.size,
        file: async () => (record.kind === "png" ? joinPng(body, record.layout) : body),
      };
    }
  } catch (error) {
    if (error instanceof RunPackError) throw error;
    throw new RunPackError(`${pack} cannot be read: ${(error as Error).message}`, { cause: error });
  } finally {
    stream.destroy();
    source.destroy();
    await pumped;
  }
}

/** Bytes before the trailer; a pack without one is incomplete or something else. */
async function streamLength(pack: string): Promise<number> {
  const handle = await open(pack, "r");
  try {
    const length = (await handle.stat()).size - TRAILER.length;
    const tail = Buffer.alloc(TRAILER.length);
    if (length > 0) await handle.read(tail, 0, tail.length, length);
    if (!tail.equals(TRAILER))
      throw new RunPackError(`${pack} is incomplete, or is not a run pack`);
    return length;
  } finally {
    await handle.close();
  }
}

/** Reads exactly `size` bytes at a time; running out is an error, never a short read. */
function reader(stream: Readable): {
  (size: number): Promise<Buffer>;
  atEnd(): Promise<boolean>;
} {
  const chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let rest: Buffer = Buffer.alloc(0);
  const take = async (size: number): Promise<Buffer> => {
    const parts: Buffer[] = [];
    let missing = size;
    while (missing > 0) {
      if (rest.length === 0) {
        const next = await chunks.next();
        if (next.done === true) throw new RunPackError("the pack ends early");
        rest = next.value;
      }
      const part = rest.subarray(0, missing);
      parts.push(part);
      rest = rest.subarray(part.length);
      missing -= part.length;
    }
    return Buffer.concat(parts);
  };
  const atEnd = async (): Promise<boolean> =>
    rest.length === 0 && (await chunks.next()).done === true;
  return Object.assign(take, { atEnd });
}

/** Compares the written pack with the run on disk, file by file. */
async function verifyAgainst(
  pack: string,
  runDir: string,
  files: readonly SourceFile[],
): Promise<void> {
  const unseen = new Set(files.map((file) => file.path));
  for await (const item of readRecords(pack)) {
    if (item.kind === "pack") continue;
    const original = await readFile(join(runDir, item.path));
    const packed = item.kind === "same" ? await readFile(join(runDir, item.as)) : await item.file();
    if (!sameContent(original, packed))
      throw new RunPackError(`${item.path} changed while it was being packed`);
    unseen.delete(item.path);
  }
  if (unseen.size > 0) throw new RunPackError(`${unseen.size} files are missing from the pack`);
}

function sameContent(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  const left = splitPng(a);
  const right = left === undefined ? undefined : splitPng(b);
  return left !== undefined && right !== undefined && left.body.equals(right.body);
}

function tooLarge(path: string): RunPackError {
  return new RunPackError(`${path} is over the 512 MiB a packed file can be`);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}
