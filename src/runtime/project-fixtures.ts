import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type ProjectFixture, projectFixturesSchema } from "../app/fixtures.js";
import {
  type FixtureMetadata,
  MAX_FIXTURE_BYTES,
  MAX_FIXTURE_TOTAL_BYTES,
} from "../contracts/session-fixture.js";

export interface FixtureSnapshot extends FixtureMetadata {
  readonly bytes: Uint8Array;
}

/** Resolve symlinks once and read a regular file through that open descriptor. */
export function snapshotProjectFixtures(
  declarations: readonly ProjectFixture[],
): FixtureSnapshot[] {
  const fixtures = projectFixturesSchema.parse(declarations);
  let total = 0;
  return fixtures
    .sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0))
    .map(({ source, location }) => {
      let fd: number | undefined;
      try {
        // Nonblocking open lets us reject FIFOs without waiting for a writer.
        fd = openSync(
          realpathSync(fileURLToPath(source)),
          constants.O_RDONLY | constants.O_NONBLOCK,
        );
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error("source must resolve to a regular file");
        if (stat.size > MAX_FIXTURE_BYTES || stat.size + total > MAX_FIXTURE_TOTAL_BYTES) {
          throw new Error("fixture exceeds 64 MiB per file or 128 MiB total limit");
        }
        // One extra byte detects growth without an unbounded readFile allocation.
        const buffer = Buffer.alloc(stat.size + 1);
        let size = 0;
        while (size < buffer.length) {
          const n = readSync(fd, buffer, size, buffer.length - size, null);
          if (n === 0) break;
          size += n;
        }
        if (size !== stat.size) throw new Error("source changed size while snapshotting; retry");
        const bytes = buffer.subarray(0, size);
        total += size;
        return { location, size, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
      } catch (err) {
        // Report the public destination; OS errors can contain private host paths.
        const code = (err as NodeJS.ErrnoException).code;
        throw new Error(`fixture ${location}: ${code ?? (err as Error).message}`);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    });
}

export function fixtureMetadata(fixtures: readonly FixtureMetadata[]): FixtureMetadata[] {
  return fixtures
    .map(({ location, size, sha256 }) => ({ location, size, sha256 }))
    .sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0));
}
