// Git blob OIDs are computed in-process, so no `git` binary is needed. The
// value equals `git hash-object <file>`: sha1("blob " + <byteLength> + "\0" +
// <raw bytes>), with no line-ending normalization.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * git blob OID (40-char lowercase hex SHA-1) for the given content. Equal to
 * `git hash-object` on the same bytes.
 */
export function gitBlobOid(content: Buffer | string): string {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return createHash("sha1")
    .update(Buffer.from(`blob ${buf.length}\0`, "latin1"))
    .update(buf)
    .digest("hex");
}

export function gitBlobOidForFile(absPath: string): string {
  return gitBlobOid(readFileSync(absPath));
}

export interface FingerprintInput {
  path: string;
  oid: string;
}

/**
 * `path` values are echoed verbatim into the artifact. Input order is
 * preserved, so the caller must supply a stable ordering.
 */
export function fingerprintInputs(rootDir: string, relPaths: string[]): FingerprintInput[] {
  return relPaths.map((relPath) => ({
    path: relPath,
    oid: gitBlobOidForFile(`${rootDir}/${relPath}`),
  }));
}
