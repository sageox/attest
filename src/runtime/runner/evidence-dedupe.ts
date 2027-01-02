/**
 * Stores identical evidence files of one run once. Repeated screenshots of an
 * unchanged page are common, so later copies become hard links to the first:
 * every ref keeps its own path and opens as an ordinary file.
 *
 * Sharing an inode is safe only because evidence is replaced by rename, never
 * written in place. An in-place write would change every path that shares it.
 */

import { createHash } from "node:crypto";
import { link, lstat, rm } from "node:fs/promises";

/** One filesystem block. A smaller file saves less than a block when shared. */
const MIN_SHARED_BYTES = 4096;

interface StoredFile {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export class EvidenceDedupe {
  private readonly stored = new Map<string, StoredFile>();

  /**
   * Creates `target` as a link to a file already holding `bytes`. False means
   * nothing is at `target` and the caller must write it: no such file is known,
   * it has changed since, or the filesystem cannot link.
   */
  async link(bytes: Uint8Array, target: string): Promise<boolean> {
    if (bytes.length < MIN_SHARED_BYTES) return false;
    const key = digest(bytes);
    const known = this.stored.get(key);
    if (known === undefined) return false;
    try {
      await link(known.path, target);
      // Checked on the new link, not on the old path first: a re-pull can
      // replace the old path at any moment, but not what this link points at.
      const info = await lstat(target);
      if (
        info.isFile() &&
        info.dev === known.dev &&
        info.ino === known.ino &&
        info.size === known.size &&
        info.mtimeMs === known.mtimeMs
      ) {
        return true;
      }
    } catch {
      // No hard links here (exFAT, some network mounts), the link limit was
      // reached, or the earlier file is gone. Sharing is only a saving.
    }
    this.stored.delete(key);
    await rm(target, { force: true });
    return false;
  }

  /** Offers the file at `path`, which the caller just wrote with `bytes`. */
  async remember(bytes: Uint8Array, path: string): Promise<void> {
    if (bytes.length < MIN_SHARED_BYTES) return;
    try {
      const { dev, ino, size, mtimeMs } = await lstat(path);
      if (size !== bytes.length) return;
      this.stored.set(digest(bytes), { path, dev, ino, size, mtimeMs });
    } catch {
      // Already replaced or removed: later copies are simply written in full.
    }
  }
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
