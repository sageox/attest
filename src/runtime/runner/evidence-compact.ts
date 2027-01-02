/**
 * Recompresses a run's screenshots after its last scenario. Capture favors
 * speed, because it runs inside a step; the disk cost is settled here, where no
 * step is waiting.
 */

import { randomUUID } from "node:crypto";
import { link, lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { recompressPng } from "../../archive/png-pixels.js";

/** libuv's default thread pool; more would only queue behind zlib. */
const CONCURRENCY = 4;

/** Below one block there is nothing to reclaim. */
const MIN_BYTES = 4096;

/** Best effort: a file that cannot be improved or replaced stays as captured. */
export async function compactScreenshots(runDir: string): Promise<void> {
  const byInode = await screenshotsByInode(join(runDir, "scenarios"));
  const queue = [...byInode.values()].values();
  const worker = async (): Promise<void> => {
    for (const paths of queue) await compactShared(paths).catch(() => undefined);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/** Paths that share a file are handled together, so they still share one after. */
async function screenshotsByInode(root: string): Promise<Map<string, string[]>> {
  const byInode = new Map<string, string[]>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      // Symlinks are neither: nothing outside the run is read or replaced.
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".png")) {
        const info = await lstat(path, { bigint: true }).catch(() => undefined);
        if (info === undefined || info.size < MIN_BYTES) continue;
        const inode = `${info.dev}:${info.ino}`;
        byInode.set(inode, [...(byInode.get(inode) ?? []), path]);
      }
    }
  };
  await walk(root);
  return byInode;
}

async function compactShared(paths: readonly string[]): Promise<void> {
  const [first] = paths;
  if (first === undefined) return;
  const smaller = await recompressPng(await readFile(first));
  if (smaller === undefined) return;
  const fresh = `${first}.compact-${randomUUID()}`;
  try {
    await writeFile(fresh, smaller, { flag: "wx" });
    for (const path of paths) {
      const tmp = `${path}.compact-${randomUUID()}`;
      try {
        // No fallback copy: where links fail, the other paths keep their old file.
        await link(fresh, tmp);
        await rename(tmp, path);
      } finally {
        await rm(tmp, { force: true });
      }
    }
  } finally {
    await rm(fresh, { force: true });
  }
}
