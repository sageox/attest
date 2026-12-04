import { type IncomingMessage, request as httpRequest } from "node:http";

import { SESSION_TOKEN_HEADER } from "./protocol.js";

/** Host policy, independent of any size claimed by the guest. */
export const MAX_DAEMON_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const SESSION_RESPONSE_BUDGET = 160 * 1024 * 1024;
const HOST_RESPONSE_BUDGET = 512 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 30_000;

let hostReservedBytes = 0;

export class DaemonResponseLimitError extends Error {}

interface RequestOptions {
  method?: "GET" | "POST";
  payload?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  maxBytes?: number;
  expectedBytes?: number | undefined;
}

/**
 * Finite guest responses only (not SSE). Reserve buffer capacity before opening
 * a request, failing fast rather than queuing more work on an overloaded host.
 * Twice the body cap covers both buffers during growth. These budgets bound
 * transport storage, not artifacts retained by callers after a read completes.
 * node:http avoids undici's fixed headers timeout on long-running invocations.
 */
export class DaemonTransport {
  private reservedBytes = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly requestToken: string,
  ) {}

  /** The authentication header, for the one route that cannot use {@link request} (the SSE stream). */
  authHeaders(): Record<string, string> {
    return { [SESSION_TOKEN_HEADER]: this.requestToken };
  }

  async request(
    path: string,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: Buffer }> {
    const maxBytes = options.maxBytes ?? MAX_DAEMON_JSON_BYTES;
    const reservation = 2 * maxBytes;
    if (
      this.reservedBytes + reservation > SESSION_RESPONSE_BUDGET ||
      hostReservedBytes + reservation > HOST_RESPONSE_BUDGET
    ) {
      throw new Error("the session response exceeds the in-flight byte budget; retry later");
    }
    this.reservedBytes += reservation;
    hostReservedBytes += reservation;
    try {
      const encoded = options.payload === undefined ? undefined : JSON.stringify(options.payload);
      const timeoutMs = options.timeoutMs ?? RESPONSE_TIMEOUT_MS;
      return await new Promise((resolve, reject) => {
        let response: IncomingMessage | undefined;
        let buffer = Buffer.alloc(0);
        let total = 0;
        let settled = false;
        const cleanup = () => {
          clearTimeout(deadline);
          options.signal?.removeEventListener("abort", abort);
          buffer = Buffer.alloc(0);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          response?.destroy(error);
          req.destroy(error);
          cleanup();
          reject(error);
        };
        const abort = () => fail(new Error("the session request was aborted"));
        const req = httpRequest(
          `${this.baseUrl}${path}`,
          {
            method: options.method ?? (encoded === undefined ? "GET" : "POST"),
            headers: {
              [SESSION_TOKEN_HEADER]: this.requestToken,
              ...(encoded === undefined
                ? {}
                : {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(encoded),
                  }),
            },
          },
          (res) => {
            response = res;
            res.on("error", fail);
            res.on("aborted", () => fail(new Error("the session response was truncated")));
            const status = res.statusCode ?? 0;
            // Error bodies are JSON, not artifacts, and do not have the listed length.
            const ok = status >= 200 && status < 300;
            const expected = ok ? options.expectedBytes : undefined;
            const limit = Math.min(maxBytes, ok ? (expected ?? maxBytes) : MAX_DAEMON_JSON_BYTES);
            const tooLarge = () =>
              new DaemonResponseLimitError(`the session response exceeds ${limit} bytes`);
            const length = res.headers["content-length"];
            if (length !== undefined && Number(length) > limit) {
              fail(tooLarge());
              return;
            }
            res.on("data", (chunk: Buffer) => {
              if (settled) return;
              if (total + chunk.byteLength > limit) {
                fail(tooLarge());
                return;
              }
              if (total + chunk.byteLength > buffer.length) {
                // Copy into bounded blocks, not an array of guest-sized chunks:
                // millions of tiny chunks must not amplify bookkeeping memory.
                const next = Buffer.allocUnsafe(
                  Math.min(limit, Math.max(total + chunk.byteLength, buffer.length * 2, 4096)),
                );
                buffer.copy(next, 0, 0, total);
                buffer = next;
              }
              chunk.copy(buffer, total);
              total += chunk.byteLength;
            });
            res.on("end", () => {
              if (settled) return;
              if (expected !== undefined && total !== expected) {
                fail(
                  new Error(
                    `the session artifact has ${total} bytes; listing declared ${expected}`,
                  ),
                );
                return;
              }
              settled = true;
              const body = buffer.subarray(0, total);
              cleanup();
              resolve({ status, body });
            });
          },
        );
        // An inactivity timer alone lets a guest drip bytes forever. Both bounds
        // include waiting for headers; invoke supplies its invocation-aware bound.
        const deadline = setTimeout(
          () => fail(new Error(`the session response exceeded its ${timeoutMs}ms deadline`)),
          timeoutMs,
        );
        deadline.unref();
        req.setTimeout(timeoutMs, () =>
          fail(new Error(`the session did not respond within ${timeoutMs}ms (transport bound)`)),
        );
        req.on("error", fail);
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) abort();
        else req.end(encoded);
      });
    } finally {
      this.reservedBytes -= reservation;
      hostReservedBytes -= reservation;
    }
  }
}
