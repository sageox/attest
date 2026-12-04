import { redactCapturedUrl } from "./network-capture.js";

export interface BrowserLogSession {
  on<P = unknown>(event: string, handler: (params: P) => void): void;
  send?<R = unknown>(method: string, params?: object): Promise<R>;
}

export type BrowserLogEntry = { source: string; level: string; text: string };

/** The entries so far, oldest first. `truncated` means later ones were not kept. */
export type BrowserLogRead = { entries: BrowserLogEntry[]; truncated: boolean };

// Kept from the start, not as a ring: a noisy page must not be able to roll a
// security refusal out of the record, and a reader sees `truncated` instead.
export const BROWSER_LOG_CAPACITY = 256;
// A refusal message names one URL and fits well inside this.
export const BROWSER_LOG_TEXT_MAX = 2048;
// What gets scanned for URLs. Redaction runs before the cut, since it can lengthen a
// URL, and this keeps a page's very long message from costing unbounded regex time.
const BROWSER_LOG_SCAN_MAX = 16 * 1024;

// A refusal quotes the URL it refused, and a presigned URL is a credential until it
// expires, so each URL goes through the network log's own redaction.
//
// To the next space rather than the next quote: a path can hold an apostrophe, and
// stopping there would leave its signature in the text. The closing quote or
// punctuation is handed back. A `data:` URL holds its content, so it keeps only its name.
const URL_IN_TEXT = /(?:https?|wss?):\/\/\S+/gi;
const DATA_URL_IN_TEXT = /\bdata:\S+/gi;
const CLOSING = /['"<>,.;)\]]+$/;
function redactUrlsIn(text: string): string {
  return text
    .replace(URL_IN_TEXT, (found) => {
      const closing = CLOSING.exec(found)?.[0] ?? "";
      return redactCapturedUrl(found.slice(0, found.length - closing.length)) + closing;
    })
    .replace(DATA_URL_IN_TEXT, (found) => `data:<redacted>${CLOSING.exec(found)?.[0] ?? ""}`);
}

/**
 * The browser's log holds what the page's own console never sees, such as a
 * Content Security Policy refusal. Started by the first read, so a session that
 * never asks sends nothing. `Log.enable` replays what the browser already
 * holds, so that first read also covers earlier entries.
 */
export function createBrowserLog(session: BrowserLogSession) {
  const entries: BrowserLogEntry[] = [];
  let truncated = false;
  let subscribed = false;
  let enabling: Promise<void> | undefined;
  return {
    async read(): Promise<BrowserLogRead> {
      enabling ??= (async () => {
        if (session.send === undefined) throw new Error("no CDP send on this session");
        const send = session.send.bind(session);
        // Once only, so a retry after a refused enable cannot record an entry twice.
        if (!subscribed) {
          subscribed = true;
          session.on<{ entry?: { source?: unknown; level?: unknown; text?: unknown } }>(
            "Log.entryAdded",
            ({ entry }) => {
              if (entries.length >= BROWSER_LOG_CAPACITY) {
                truncated = true;
                return;
              }
              const text = typeof entry?.text === "string" ? entry.text : "";
              entries.push({
                source: typeof entry?.source === "string" ? entry.source : "other",
                level: typeof entry?.level === "string" ? entry.level : "info",
                text: redactUrlsIn(text.slice(0, BROWSER_LOG_SCAN_MAX)).slice(
                  0,
                  BROWSER_LOG_TEXT_MAX,
                ),
              });
            },
          );
        }
        // An unconfirmed log is not an empty one: a failed start must fail the read.
        await send("Log.enable");
      })().catch((error: unknown) => {
        enabling = undefined;
        throw error;
      });
      await enabling;
      return { entries: entries.map((entry) => ({ ...entry })), truncated };
    },
  };
}
