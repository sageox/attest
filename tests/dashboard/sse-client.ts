import { type IncomingHttpHeaders, get } from "node:http";

// Not a browser EventSource: these tests assert when the stream ends, which
// an EventSource hides behind an automatic reconnect.
export interface SseFrame {
  /** The `id:` field — the event's `seq`. */
  id: string;
  // The `event:` field, or `""` for a default-typed message.
  event: string;
  data: Record<string, unknown>;
}

export interface SseStream {
  readonly frames: SseFrame[];
  readonly status: number;
  // Lower-cased by Node.
  readonly headers: Record<string, string>;
  /** Resolves when the SERVER ends the stream (or the socket dies). */
  readonly ended: Promise<void>;
  // Faults in order: a transport error, a frame with no `data:` line, a payload
  // that is not JSON. Kept separate from `ended` so a broken socket does not
  // read as a clean end.
  readonly faults: Error[];
  // Resolves when `count` frames have arrived or the stream ends first. Rejects
  // with the fault if the stream has one.
  waitForFrames(count: number): Promise<void>;
  // Starts reading a stream opened with `{ paused: true }`. Idempotent. Until
  // then nothing is consumed from the socket, so the server's send buffer fills
  // and `res.write` answers false.
  resumeReading(): void;
  abort(): void;
}

// `paused` opens the connection but reads nothing until `resumeReading`. The
// response head still arrives, so `status` and `headers` are readable.
export function openSse(
  url: string,
  opts: { lastEventId?: string; paused?: boolean } = {},
): Promise<SseStream & { status: number }> {
  return new Promise((resolve, reject) => {
    const req = get(
      url,
      {
        headers: {
          accept: "text/event-stream",
          ...(opts.lastEventId !== undefined ? { "last-event-id": opts.lastEventId } : {}),
        },
      },
      (res) => {
        const frames: SseFrame[] = [];
        const faults: Error[] = [];
        let buffer = "";
        let settleEnded: () => void = () => {};
        const ended = new Promise<void>((done) => {
          settleEnded = done;
        });
        const waiters: { count: number; settle: () => void; fail: (error: Error) => void }[] = [];
        const pump = (): void => {
          for (const waiter of [...waiters]) {
            if (frames.length >= waiter.count) {
              waiters.splice(waiters.indexOf(waiter), 1);
              waiter.settle();
            }
          }
        };
        const fault = (error: Error): void => {
          faults.push(error);
          for (const waiter of waiters.splice(0)) waiter.fail(error);
        };
        res.setEncoding("utf8");
        const consume = (chunk: string): void => {
          buffer += chunk;
          // Anything after the last blank-line separator is a partial frame.
          const parts = buffer.split("\n\n");
          buffer = parts.pop() ?? "";
          for (const part of parts) {
            if (part.trim() === "") continue;
            const id = /^id: (.*)$/m.exec(part)?.[1] ?? "";
            const event = /^event: (.*)$/m.exec(part)?.[1] ?? "";
            // SSE allows a payload to span several `data:` lines, joined with newlines.
            // A frame with none is a fault, not `{}`.
            const dataLines = [...part.matchAll(/^data: ?(.*)$/gm)].map((m) => m[1] as string);
            if (dataLines.length === 0) {
              fault(new Error(`SSE frame carried no data: line:\n${part}`));
              continue;
            }
            const raw = dataLines.join("\n");
            try {
              frames.push({ id, event, data: JSON.parse(raw) as Record<string, unknown> });
            } catch (cause) {
              fault(new Error(`SSE frame data is not JSON: ${raw}`, { cause }));
            }
          }
          pump();
        };
        // Attaching the listener starts the flow. A paused stream must not attach it,
        // or Node reads the socket dry and the server never sees congestion.
        let reading = false;
        const startReading = (): void => {
          if (reading) return;
          reading = true;
          res.on("data", consume);
        };
        if (opts.paused !== true) startReading();
        // Latched because `finish` settles only the waiters that exist at that moment;
        // a later `waitForFrames` would otherwise never settle.
        let done = false;
        const finish = (): void => {
          done = true;
          settleEnded();
          pump();
          for (const waiter of waiters.splice(0)) waiter.settle();
        };
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", (error: Error) => {
          fault(new Error(`the SSE transport failed: ${error.message}`, { cause: error }));
          finish();
        });
        resolve({
          frames,
          faults,
          status: res.statusCode ?? 0,
          headers: flattenHeaders(res.headers),
          ended,
          waitForFrames: (count) => {
            const seen = faults[0];
            if (seen !== undefined) return Promise.reject(seen);
            if (frames.length >= count) return Promise.resolve();
            if (done) return Promise.resolve();
            return new Promise<void>((settle, fail) => {
              waiters.push({ count, settle, fail });
            });
          },
          resumeReading: startReading,
          abort: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", reject);
  });
}

export function getText(
  url: string,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      // `req`'s error handler only covers faults before the head arrives. A socket
      // that dies mid-body emits on the response.
      res.on("error", reject);
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body }),
      );
    });
    req.on("error", reject);
  });
}

// The dashboard sends no repeatable headers, so the first value is the value.
function flattenHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? (value[0] ?? "") : value;
  }
  return out;
}
