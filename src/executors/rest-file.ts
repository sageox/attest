import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

export class RestFileError extends Error {}

export interface RestFileReader {
  sizeBytes: number;
  body: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

export async function openRestFile(
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<RestFileReader> {
  signal.throwIfAborted();
  let handle: FileHandle | undefined;
  try {
    // Nonblocking open rejects FIFOs and devices instead of hanging before fstat.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    signal.throwIfAborted();
    const stat = await handle.stat();
    if (!stat.isFile()) throw new RestFileError("the session file must be a regular file");
    if (stat.size > maxBytes) {
      throw new RestFileError(`the session file exceeds maxFileBodyBytes (${maxBytes})`);
    }
    const file = handle;
    return {
      sizeBytes: stat.size,
      body: (async function* () {
        // 64 KiB balances syscall overhead and backpressure. A fresh buffer per
        // chunk: fetch may still hold the previous one.
        let position = 0;
        while (position < stat.size) {
          signal.throwIfAborted();
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size - position));
          const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
          signal.throwIfAborted();
          if (bytesRead === 0) throw new RestFileError("the session file changed during upload");
          position += bytesRead;
          yield chunk.subarray(0, bytesRead);
        }
      })(),
      close: () => file.close(),
    };
  } catch (err) {
    await handle?.close();
    if (signal.aborted) signal.throwIfAborted();
    if (err instanceof RestFileError) throw err;
    // Node filesystem messages include the physical path, which must not
    // reach evidence.
    throw new RestFileError("the session file is missing, unreadable, or not a regular file");
  }
}
