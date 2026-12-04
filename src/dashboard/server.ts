/**
 * The dashboard server hosted by `attest exec`. Everything here is a reader:
 * its only inputs are a {@link RunEventChannel} (no way to publish) and
 * read-only thunks, and the runner's import graph must never reach this module
 * (tests/dashboard/off-the-data-path.test.ts). Killing it mid-run costs the
 * live view and nothing else.
 *
 * JSON routes answer in the {@link Envelope} the SPA's fetch helper requires.
 * The SSE stream is not enveloped: its frames are the {@link RunEvent}s the
 * report is folded from (ADR-007).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { terminalSafe } from "../cli/terminal-text.js";
import type { RunEvent } from "../contracts/events.js";
import type { OrchestratorSnapshot } from "../runtime/orchestrator/orchestrator.js";
import {
  SPA_ASSET_ROUTES,
  SPA_SHELL_FILENAME,
  type SpaAsset,
  resolveSpaAssets,
  spaAssetsComplete,
} from "./assets.js";
import type { RunEventChannel, Unsubscribe } from "./channel.js";
import { placeholderPage } from "./placeholder.js";
import {
  type OpenScreencastUpstream,
  ScreencastMultiplex,
  type ScreencastViewer,
  type ScreencastViewerHandle,
  screencastViewerEventText,
} from "./screencast.js";

/** Loopback only: binding 0.0.0.0 would publish a run's evidence to the local
 *  network. */
const LOOPBACK_HOST = "127.0.0.1";

/**
 * DNS-rebinding guard, checked on every request: a public page can make the
 * browser resolve its own domain to 127.0.0.1, and only the `Host` header
 * distinguishes that request from a real one.
 */
const ALLOWED_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The only shape the dashboard's fetch helper accepts. */
export type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

/** Clients branch on these, so they are stable strings. */
const ERROR_CODES = {
  methodNotAllowed: "METHOD_NOT_ALLOWED",
  forbiddenHost: "FORBIDDEN_HOST",
  invalidArgs: "INVALID_ARGS",
  notFound: "NOT_FOUND",
  /** There is no live stream for this session and there never will be again. */
  gone: "GONE",
  internal: "INTERNAL",
} as const;

const SCREENCAST_ROUTE = /^\/v1\/sessions\/([^/]+)\/_screencast$/;

export interface DashboardServerOptions {
  channel: RunEventChannel;
  snapshot: () => OrchestratorSnapshot;
  /** Opens a session's live frame stream. Omitted: the screencast route
   *  answers 410. */
  screencast?: OpenScreencastUpstream;
  /** Lets the page name the report file. Omitted: nothing is persisted and the
   *  page says so. */
  runsRoot?: string;
  /** Default 0, an ephemeral port, so two concurrent runs never collide. */
  port?: number;
  /**
   * Directory holding the built SPA. Omitted: {@link resolveSpaAssets} finds
   * it. A directory without a complete build is treated as no build at all.
   */
  assetsDir?: string;
  /**
   * Receives server-level errors that arrive after the listener is up (for
   * example EMFILE on accept). Default: one line on stderr. A bind refusal
   * rejects {@link startDashboardServer} instead.
   */
  onError?: (err: Error) => void;
}

export interface DashboardServer {
  /** For example `http://127.0.0.1:53017`. */
  readonly url: string;
  readonly port: number;
  /** Null when no built SPA was found and the fallback view is served. */
  readonly assetsDir: string | null;
  /** Idempotent. Ends open SSE responses first, so it cannot hang on them. */
  close(): Promise<void>;
}

// The message can quote a request path or a file name chosen by whoever hit
// the loopback port, so it goes through `terminalSafe`.
function writeDashboardError(error: Error): void {
  process.stderr.write(terminalSafe(`attest: live dashboard error (${error.message})\n`));
}

/** Rejects if the port cannot be bound. */
export function startDashboardServer(opts: DashboardServerOptions): Promise<DashboardServer> {
  // Decided once at startup so two tabs of one run never see different pages.
  // The assets themselves are read per request.
  const assets = spaAssets(opts.assetsDir);
  const shell =
    assets.dir !== undefined ? readShell(join(assets.dir, SPA_SHELL_FILENAME)) : undefined;
  const page =
    shell ??
    placeholderPage({
      runsRoot: opts.runsRoot ?? null,
      bundleSearched: assets.searched,
    });
  // If the shell cannot be read, the asset routes degrade with the page.
  const assetsDir = shell !== undefined ? (assets.dir as string) : undefined;
  // `server.close()` waits for in-flight responses, and SSE streams are
  // long-lived, so shutdown ends these first.
  const openStreams = new Set<ServerResponse>();
  const screencast =
    opts.screencast !== undefined ? new ScreencastMultiplex({ open: opts.screencast }) : undefined;

  const server = createServer((req, res) => {
    try {
      handle(req, res, {
        opts,
        page,
        openStreams,
        ...(screencast !== undefined ? { screencast } : {}),
        ...(assetsDir !== undefined ? { assetsDir } : {}),
      });
    } catch (thrown) {
      // A throw out of a request listener is an uncaughtException, which would
      // kill the run hosting this server.
      const report = opts.onError ?? writeDashboardError;
      report(thrown instanceof Error ? thrown : new Error(String(thrown)));
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          err(ERROR_CODES.internal, "the dashboard failed to handle this request"),
        );
      } else {
        res.end();
      }
    }
  });

  return new Promise<DashboardServer>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      // An http.Server with no `'error'` listener turns a post-listen accept
      // failure into an uncaughtException that kills the run.
      server.removeListener("error", onError);
      server.on("error", (err: Error) => {
        const report = opts.onError ?? writeDashboardError;
        report(err);
      });
      const address = server.address() as AddressInfo;
      const url = `http://${LOOPBACK_HOST}:${address.port}`;
      resolve({
        url,
        port: address.port,
        assetsDir: assetsDir ?? null,
        close: () =>
          new Promise<void>((done) => {
            // Upstreams first: the session holds a screencast stream open, so
            // ending only the responses would leave the guest screencasting to
            // nobody.
            screencast?.closeAll();
            for (const stream of [...openStreams]) stream.end();
            openStreams.clear();
            server.close(() => {
              done();
            });
            // An idle keep-alive socket would otherwise hold `close` open.
            server.closeIdleConnections();
          }),
      });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(opts.port ?? 0, LOOPBACK_HOST);
  });
}

interface HandlerContext {
  opts: DashboardServerOptions;
  /** The SPA shell, or the fallback view. */
  page: string;
  /** Absent when the fallback page is served. */
  assetsDir?: string;
  openStreams: Set<ServerResponse>;
  /** Absent: the route answers 410. */
  screencast?: ScreencastMultiplex;
}

/** An explicit override is checked for completeness like a discovered
 *  directory. */
function spaAssets(override: string | undefined): { dir?: string; searched: readonly string[] } {
  if (override === undefined) return resolveSpaAssets();
  return spaAssetsComplete(override)
    ? { dir: override, searched: [override] }
    : { searched: [override] };
}

function readShell(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function handle(req: IncomingMessage, res: ServerResponse, ctx: HandlerContext): void {
  if (req.method !== "GET") {
    sendJson(
      res,
      405,
      err(
        ERROR_CODES.methodNotAllowed,
        `method ${req.method ?? "?"} not allowed — this dashboard is read-only`,
      ),
    );
    return;
  }
  if (!hostAllowed(req.headers.host)) {
    sendJson(
      res,
      403,
      err(
        ERROR_CODES.forbiddenHost,
        "this dashboard answers only to 127.0.0.1/localhost (DNS-rebinding guard)",
      ),
    );
    return;
  }

  // The base is a parser requirement: `req.url` is always relative here.
  const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
  switch (url.pathname) {
    case "/":
    case "/index.html":
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": pagePolicy(ctx.page),
      });
      res.end(ctx.page);
      return;
    case "/v1/events":
      streamEvents(req, res, ctx, url);
      return;
    case "/v1/pool":
      sendJson(res, 200, ok(ctx.opts.snapshot().pool));
      return;
    case "/v1/sessions":
      sendJson(res, 200, ok(ctx.opts.snapshot().sessions));
      return;
    case "/v1/runs":
      sendJson(res, 200, ok(ctx.opts.snapshot().runs));
      return;
    default: {
      const live = SCREENCAST_ROUTE.exec(url.pathname);
      if (live !== null) {
        const sessionId = decodePathSegment(live[1] as string);
        if (sessionId === null) {
          // Invalid percent-encoding names no session. 410 is final, which
          // stops the SPA's probe loop retrying it.
          sendJson(
            res,
            410,
            err(ERROR_CODES.gone, `no live screencast for session ${live[1] as string}`),
          );
          return;
        }
        streamScreencast(req, res, ctx, sessionId);
        return;
      }
      const asset = SPA_ASSET_ROUTES.get(url.pathname);
      if (asset !== undefined) {
        sendAsset(res, ctx, asset);
        return;
      }
      sendJson(res, 404, err(ERROR_CODES.notFound, `no route ${url.pathname}`));
    }
  }
}

/**
 * Read per request, not cached, so `pnpm dashboard:dev --watch` shows a
 * rebuilt bundle on reload. Every failure is a 404, never a filesystem error
 * message.
 */
function sendAsset(res: ServerResponse, ctx: HandlerContext, asset: SpaAsset): void {
  const dir = ctx.assetsDir;
  if (dir === undefined) {
    sendJson(
      res,
      404,
      err(
        ERROR_CODES.notFound,
        `no dashboard build is installed, so ${asset.file} cannot be served — see the page at / for where it was looked for`,
      ),
    );
    return;
  }
  readFile(join(dir, asset.file))
    .then((bytes) => {
      res.writeHead(200, {
        "content-type": asset.contentType,
        // The bundle is rebuilt between and during runs at a stable loopback
        // URL, so it must not be cached.
        "cache-control": "no-store",
        "content-length": bytes.byteLength,
      });
      res.end(bytes);
    })
    .catch(() => {
      sendJson(res, 404, err(ERROR_CODES.notFound, `${asset.file} is not in this dashboard build`));
    });
}

/**
 * Replays everything after the cursor, streams live, then closes after
 * `run-finished`. Each frame carries `id: <seq>`, which the browser sends back
 * as `Last-Event-ID` on reconnect. That header wins over the `since` query: a
 * reconnect re-requests the original URL, so honoring the query would replay
 * the whole run again.
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerContext,
  url: URL,
): void {
  const lastEventId = parseSeq(header(req, "last-event-id"));
  const sinceParam = parseSeq(url.searchParams.get("since"));
  if (sinceParam === "invalid" || lastEventId === "invalid") {
    sendJson(
      res,
      400,
      err(
        ERROR_CODES.invalidArgs,
        "since (and Last-Event-ID) must be a non-negative integer sequence number",
      ),
    );
    return;
  }
  const since = lastEventId ?? sinceParam ?? 0;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    // Tells a buffering proxy to pass frames through as they are written.
    "x-accel-buffering": "no",
  });
  // Node holds headers back until the first body write. A run that has not
  // emitted anything yet would leave the client without a response.
  res.flushHeaders();
  req.socket.setNoDelay(true);
  ctx.openStreams.add(res);

  let closed = false;
  // `finish` can run before this is assigned: the synchronous replay of a run
  // that already ended delivers the terminal event inside `subscribeFrom`.
  let unsubscribe: Unsubscribe | undefined;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    ctx.openStreams.delete(res);
    res.end();
  };

  const deliver = (event: RunEvent): void => {
    if (closed) return;
    res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    // Closing after the terminal event lets a client tell "the run ended" from
    // "the connection dropped".
    if (event.kind === "run-finished") finish();
  };

  // `closed` may already be true here (see `unsubscribe` above).
  const subscription = ctx.opts.channel.subscribeFrom(since, deliver);
  if (closed) {
    subscription();
  } else {
    unsubscribe = subscription;
    // The cursor is at or past the terminal event, so the replay wrote nothing
    // and `deliver` never ended the stream. This is a browser's reconnect
    // after `run-finished`.
    if (ctx.opts.channel.terminated) finish();
  }

  // An unhandled `error` on the response would reach the process.
  res.on("close", finish);
  res.on("error", finish);
}

/**
 * The status code must be decided before the SSE head goes out, so this
 * subscribes (which awaits the upstream open) and only then writes the head.
 * Every negative case is 410: the SPA retries anything else once a second.
 */
function streamScreencast(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerContext,
  sessionId: string,
): void {
  if (ctx.screencast === undefined) {
    sendJson(res, 410, err(ERROR_CODES.gone, "this dashboard serves no live screencast"));
    return;
  }
  let handle: ScreencastViewerHandle | undefined;
  let headSent = false;
  let closed = false;
  // `handle` exists only after `subscribe` resolves; aborting this detaches a
  // client that hangs up while the upstream open is still in flight.
  const abandoned = new AbortController();

  const finish = (): void => {
    if (closed) return;
    closed = true;
    ctx.openStreams.delete(res);
    abandoned.abort();
    handle?.close();
    handle = undefined;
    res.end();
  };

  const sendHead = (): void => {
    if (headSent || closed) return;
    headSent = true;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    // Flushed now, not on the first frame: a page that is not repainting can
    // be seconds away from its next frame.
    res.flushHeaders();
    req.socket.setNoDelay(true);
    ctx.openStreams.add(res);
  };

  const viewer: ScreencastViewer = {
    deliver: (event) => {
      if (closed) return false;
      // A frame can be published before `subscribe` resolves; whichever gets
      // here first opens the response.
      sendHead();
      // `false` is backpressure over a chunk already buffered, which is what
      // ScreencastViewer.deliver's false means.
      return res.write(screencastViewerEventText(event));
    },
    // Can run before the head: the first viewer of a session with nothing to
    // open is ended on the way to `subscribe` answering `null`, and that
    // branch below writes the status.
    end: () => {
      if (headSent) finish();
    },
  };

  res.on("close", finish);
  res.on("error", finish);
  res.on("drain", () => handle?.resume());

  void ctx.screencast.subscribe(sessionId, viewer, abandoned.signal).then(
    (attached) => {
      if (attached === null) {
        if (!closed && !headSent) {
          sendJson(res, 410, err(ERROR_CODES.gone, `no live screencast for session ${sessionId}`));
          closed = true;
        }
        return;
      }
      if (closed) {
        attached.close();
        return;
      }
      handle = attached;
      sendHead();
      // Frames that arrived during the open are in this viewer's queue; nothing
      // else would drain them.
      attached.resume();
    },
    () => {
      // `subscribe` documents no rejection, but a route must not leave an
      // unhandled rejection behind.
      if (!closed && !headSent) {
        sendJson(res, 410, err(ERROR_CODES.gone, `no live screencast for session ${sessionId}`));
        closed = true;
      }
    },
  );
}

/**
 * Returns `null` instead of throwing: a URIError out of a request listener is
 * an uncaughtException that ends the process hosting this dashboard.
 */
function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function header(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

/**
 * `null` when absent, `"invalid"` when present but not a non-negative integer.
 * A bad cursor is refused, not coerced to 0: a silent full replay would
 * duplicate the run in the client's view.
 */
function parseSeq(raw: string | null): number | null | "invalid" {
  if (raw === null || raw === "") return null;
  if (!/^\d+$/.test(raw)) return "invalid";
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : "invalid";
}

function hostAllowed(host: string | undefined): boolean {
  if (host === undefined) return false;
  // `127.0.0.1:53017`, or `[::1]:53017` for a bracketed v6 host.
  const hostname = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : (host.split(":")[0] ?? "");
  return ALLOWED_HOSTNAMES.has(hostname);
}

function ok<T>(data: T): Envelope<T> {
  return { ok: true, data };
}

function err(code: string, message: string): Envelope<never> {
  return { ok: false, error: { code, message } };
}

function sendJson(res: ServerResponse, status: number, body: Envelope<unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The dashboard renders strings captured from a run, so it runs only its own
 * bundle, never inline or foreign script. The placeholder page's one inline
 * script is allowed by its exact hash.
 */
function pagePolicy(page: string): string {
  const inline = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) =>
      `'sha256-${createHash("sha256")
        .update(body ?? "")
        .digest("base64")}'`,
  );
  return [
    "default-src 'none'",
    `script-src 'self'${inline.length > 0 ? ` ${inline.join(" ")}` : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
