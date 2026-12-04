// A blocked request comes back as a structured result, not a throw (ADR-004 D6).
// The fetch runs in the daemon process, whose boot wrapper set
// NODE_EXTRA_CA_CERTS to shuru's proxy CA. `echoedHeaderSha256` is taken here
// because the host masks a bound secret's value out of every result it hands back.
import { createHash } from "node:crypto";

import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "../../../../../../src/index.js";

async function boundedText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let accumulated = "";
  try {
    while (accumulated.length < limit) {
      const { done, value } = await reader.read();
      if (done) {
        // EOF flush: without it a body ending mid-UTF-8-sequence drops the U+FFFD a
        // truncated sequence becomes.
        accumulated += decoder.decode();
        break;
      }
      // Bound the bytes before decoding: `limit` counts UTF-16 units and a unit is
      // at most 4 UTF-8 bytes, so this never under-collects.
      const remainingBytes = (limit - accumulated.length) * 4;
      accumulated += decoder.decode(value.subarray(0, remainingBytes), { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return accumulated.slice(0, limit);
}

type FetchAction = InteractionAction<
  "net",
  "fetch",
  {
    url: string;
    header?: { name: string; fromEnv: string } | null;
  },
  {
    reached: boolean;
    status: number | null;
    error: string | null;
    body: string | null;
    echoedHeaderSha256: string | null;
  }
>;

// null when the body is not a JSON echo of the request headers.
function echoedHeaderDigest(body: string, name: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const headers = (parsed as { headers?: unknown } | null)?.headers;
  if (typeof headers !== "object" || headers === null) return null;
  const value = (headers as Record<string, unknown>)[name];
  return typeof value === "string" ? createHash("sha256").update(value).digest("hex") : null;
}

export const createNetProbeExecutor: InteractionExecutorFactory<
  { timeoutMs: number },
  FetchAction
> = (config) => ({
  id: "net",
  async execute<A extends FetchAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
    const { url, header } = action.payload as {
      url: string;
      header?: { name: string; fromEnv: string } | null;
    };
    try {
      const headers: Record<string, string> = {};
      if (header != null) {
        headers[header.name] = process.env[header.fromEnv] ?? "";
      }
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      // Bounded during the read: `res.text()` would buffer the whole response inside
      // a memory-constrained guest.
      const body = header != null ? await boundedText(res, 4096) : null;
      const echoedHeaderSha256 =
        header != null && body !== null ? echoedHeaderDigest(body, header.name) : null;
      return {
        status: "completed",
        raw: { reached: true, status: res.status, error: null, body, echoedHeaderSha256 },
      } as ExecutorOutcome<RawOf<A>>;
    } catch (err) {
      return {
        status: "completed",
        raw: {
          reached: false,
          status: null,
          error: String(err),
          body: null,
          echoedHeaderSha256: null,
        },
      } as ExecutorOutcome<RawOf<A>>;
    }
  },
});
