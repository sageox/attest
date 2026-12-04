/**
 * Publishes a whole document into a run directory so the target path is only
 * ever absent or complete, never truncated.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Creates `dir`. Returns the path written; a throw means the document was not
 *  published. */
export function writeRunFileAtomic(
  dir: string,
  filename: string,
  bytes: Buffer,
  /** @internal Injectable ONLY so a test can pin the `wx` refusal; callers
   *  never pass it. */
  entropy: string = randomBytes(6).toString("hex"),
): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, filename);
  // Exclusive create on a fresh name: a predictable name could be pre-created
  // as a symlink and a plain write would follow it out of the run directory.
  // A sibling, not os.tmpdir(), because rename is atomic only within one
  // filesystem.
  const temp = join(dir, `.${filename}.${process.pid}.${entropy}.tmp`);

  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temp, "wx");
    created = true;
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed; the throw below is the real news.
      }
    }
    // Unlink only a path this call created: a path `wx` refused belongs to
    // someone else (a planted symlink or a concurrent writer's temp).
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        // Already renamed away or gone.
      }
    }
    throw err;
  }

  fsyncDirectory(dir);
  return target;
}

/**
 * Flushes the directory entry so the name survives a power loss. Best effort:
 * Windows refuses to open a directory for fsync, and atomicity already comes
 * from the rename.
 */
function fsyncDirectory(dir: string): void {
  let dfd: number | undefined;
  try {
    dfd = openSync(dir, "r");
    fsyncSync(dfd);
  } catch {
    // Platform does not permit directory fsync.
  } finally {
    if (dfd !== undefined) {
      try {
        closeSync(dfd);
      } catch {
        // Nothing actionable.
      }
    }
  }
}
