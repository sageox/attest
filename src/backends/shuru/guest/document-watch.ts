/**
 * What answered a navigation: the response of the main frame's own document, from
 * the browser's CDP `Network.responseReceived`, read by `web.goto` `documentHeaders`.
 *
 * A redirect hop never lands here (Chromium reports it on the next
 * `requestWillBeSent`), and an iframe's document has another frame id, so the latest
 * entry is the document the frame settled on. Only the headers a driver named are
 * kept: the rest of a response can carry a session.
 */

/** The settled document, or null when no main-frame response arrived. `url` is raw:
 *  the executor strips what a token could ride in before it enters a result. */
export interface SettledDocument {
  status: number;
  url: string;
  headers: Record<string, string | null>;
}

export interface DocumentWatch {
  responseReceived(params: unknown): void;
  begin(headers: readonly string[]): { read(): SettledDocument | null; close(): void };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

export function createDocumentWatch(mainFrameId: () => string | undefined): DocumentWatch {
  const open = new Set<{
    names: readonly string[];
    latest: SettledDocument | null;
  }>();
  return {
    responseReceived(params) {
      if (open.size === 0) return;
      const p = record(params);
      const response = record(p?.response);
      if (p?.type !== "Document" || typeof response?.status !== "number") return;
      // Without a known main frame nothing can be attributed to it, and a wrong
      // attribution is worse than the loud failure of an empty read.
      const main = mainFrameId();
      if (main === undefined || p.frameId !== main) return;
      const raw = record(response.headers) ?? {};
      const byName = new Map(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
      const url = typeof response.url === "string" ? response.url : "";
      for (const cursor of open) {
        const headers: Record<string, string | null> = {};
        for (const name of cursor.names) {
          const value = byName.get(name);
          headers[name] = typeof value === "string" ? value : null;
        }
        cursor.latest = { status: response.status, url, headers };
      }
    },
    begin(headers) {
      const cursor = { names: [...headers], latest: null as SettledDocument | null };
      open.add(cursor);
      return {
        read: () => cursor.latest,
        close: () => {
          open.delete(cursor);
        },
      };
    },
  };
}
