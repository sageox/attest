/**
 * `sessionReuse`: the guest entry of a reused VM.
 *
 * The supervisor holds the forwarded port and runs each session's daemon as a
 * child process, the unchanged `daemon-entry`. A session's driver module
 * state, `globalThis`, `process.env` and Chromium therefore die with its
 * process, and the supervisor never imports the project bundle.
 *
 * It is deliberately a relay, not a second daemon: every request but
 * {@link ROUTE.rearm} is piped to the session's daemon, which applies the
 * session's own token gate.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import {
  ROUTE,
  type RearmRequest,
  SESSION_TOKEN_HEADER,
  type SessionDescriptor,
} from "../protocol.js";
import { type GuestBaseline, captureGuestBaseline, guestResetRoots } from "./guest-reset.js";
import { gateRequest } from "./request-gate.js";

/** The argv marker that makes `daemon-entry` run a session instead of supervising. */
export const SESSION_WORKER_FLAG = "--session-worker";

/**
 * How long a session's daemon gets to answer its hello inside a warm VM. The
 * host's own boot timeout bounds the first one; this bounds a rearm, whose
 * caller is waiting on one HTTP request.
 */
const WORKER_HELLO_TIMEOUT_MS = 60_000;

/** A daemon that cannot say within this whether it holds a secret is treated as holding one. */
const ELIGIBILITY_TIMEOUT_MS = 5_000;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function isSessionSecret(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function workerGet(
  port: number,
  path: string,
  token: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, headers: { [SESSION_TOKEN_HEADER]: token } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

export interface SuperviseOptions {
  /** The guest entry script, re-run per session with {@link SESSION_WORKER_FLAG}. */
  entryPath: string;
  /** Test seam: ends the VM. The default exits this process, which is the guest's main one. */
  exit?: (code: number) => void;
  /** Test seam: a stand-in for the `/proc` and filesystem baseline. */
  captureBaseline?: (input: { artifactsDir: string; ownDir: string }) => GuestBaseline;
}

export async function superviseSessions(
  boot: SessionDescriptor,
  options: SuperviseOptions,
): Promise<{ close(): Promise<void> }> {
  // The session daemon listens one port up; only `boot.port` is forwarded to
  // the host, and the daemon's token gate is what guards it inside the guest.
  const workerPort = boot.port + 1;
  // Holds the per-session descriptor. Created before the baseline and skipped
  // by it: it is the one path under /tmp the supervisor itself rewrites.
  const ownDir = mkdtempSync(join(tmpdir(), "attest-supervisor-"));
  const descriptorPath = join(ownDir, "session.json");
  const capture =
    options.captureBaseline ??
    ((input: { artifactsDir: string; ownDir: string }) =>
      captureGuestBaseline({
        ...guestResetRoots({
          tmp: tmpdir(),
          home: process.env.HOME,
          accountHome: userInfo().homedir,
          // A later session with other values never reaches this VM (the reuse key).
          sessionEnv: boot.env,
        }),
        artifactsDir: input.artifactsDir,
        skip: [input.ownDir],
      }));
  let baseline: GuestBaseline;
  try {
    baseline = capture({ artifactsDir: boot.artifactsDir, ownDir });
  } catch (err) {
    // The first session still runs; a guest that cannot be inspected is
    // simply never handed a second one.
    baseline = {
      reset: () => Promise.reject(new Error(`no guest baseline was captured: ${String(err)}`)),
    };
  }
  // Copied now, handed to every session: nothing a session does to its own
  // environment can reach the next one.
  const bootEnv = { ...process.env };

  const exit = options.exit ?? ((code: number) => process.exit(code));
  let current: SessionDescriptor = boot;
  let worker: ChildProcess | undefined;
  let rearming = false;

  function startWorker(session: SessionDescriptor): ChildProcess {
    const { reuse: _supervised, ...forWorker } = session;
    writeFileSync(descriptorPath, JSON.stringify({ ...forWorker, port: workerPort }), {
      mode: 0o600,
    });
    const child = spawn(
      process.execPath,
      [options.entryPath, descriptorPath, SESSION_WORKER_FLAG],
      { stdio: "inherit", env: bootEnv },
    );
    child.once("exit", (code) => {
      // A daemon that ends on its own ends the VM, exactly as it does without
      // a supervisor: a shutdown exits 0, a crash surfaces as a dead session.
      if (worker === child && !rearming) exit(code ?? 1);
    });
    return child;
  }

  async function stopWorker(): Promise<void> {
    const child = worker;
    worker = undefined;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }

  async function awaitWorkerHello(child: ChildProcess, token: string): Promise<string> {
    const deadline = Date.now() + WORKER_HELLO_TIMEOUT_MS;
    let last = "no answer";
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error("the session daemon exited before answering its hello");
      }
      try {
        const res = await workerGet(workerPort, ROUTE.hello, token, 5_000);
        if (res.status === 200) return res.body;
        last = `HTTP ${res.status}`;
      } catch (err) {
        last = String(err);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`the session daemon did not answer its hello (${last})`);
  }

  /** Whether the current session's daemon says it never held a secret. Any doubt is a no. */
  async function sessionIsReusable(): Promise<boolean> {
    if (current.secretNames.length > 0) return false;
    try {
      const res = await workerGet(
        workerPort,
        ROUTE.reuseEligibility,
        current.requestToken,
        ELIGIBILITY_TIMEOUT_MS,
      );
      return (
        res.status === 200 && (JSON.parse(res.body) as { reusable?: unknown }).reusable === true
      );
    } catch {
      return false;
    }
  }

  async function rearm(next: RearmRequest): Promise<string> {
    await stopWorker();
    await baseline.reset();
    current = {
      ...boot,
      sessionId: next.sessionId,
      env: next.env,
      requestToken: next.requestToken,
      helloProof: next.helloProof,
      ...(next.scenarioName !== undefined ? { scenarioName: next.scenarioName } : {}),
    };
    worker = startWorker(current);
    return awaitWorkerHello(worker, current.requestToken);
  }

  function relay(req: IncomingMessage, res: ServerResponse): void {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: workerPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    // 503 while the daemon is still starting: the host's handshake polls through it.
    upstream.on("error", (err) => {
      if (!res.headersSent) sendJson(res, 503, { error: `session daemon unreachable: ${err}` });
      else res.end();
    });
    // The host ends a screencast by closing its connection.
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  async function handleRearm(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refusal = gateRequest(req, ROUTE.rearm, current.requestToken);
    if (refusal !== null) return sendJson(res, refusal.status, { error: refusal.error });
    if (rearming) return sendJson(res, 409, { error: "a rearm is already running" });
    const next = JSON.parse(await readBody(req)) as RearmRequest;
    if (!isSessionSecret(next.requestToken) || !isSessionSecret(next.helloProof)) {
      return sendJson(res, 400, { error: "rearm carries no request token or hello proof" });
    }
    if (!(await sessionIsReusable())) {
      // Nothing was touched: the host reaps this VM through its usual kill.
      return sendJson(res, 409, {
        error: "the session held a secret or could not say; this VM is not reused",
      });
    }
    rearming = true;
    try {
      const hello = await rearm(next);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(hello);
    } catch (err) {
      // Never continue dirty: answer, then end the VM.
      res.once("close", () => exit(1));
      sendJson(res, 500, { error: `guest reset failed: ${String(err)}` });
    } finally {
      rearming = false;
    }
  }

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://session.invalid").pathname;
    if (path !== ROUTE.rearm) return relay(req, res);
    void handleRearm(req, res).catch((err: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      else res.end();
    });
  });
  await new Promise<void>((settle, fail) => {
    server.once("error", fail);
    server.listen(boot.port, "0.0.0.0", () => {
      server.removeListener("error", fail);
      settle();
    });
  });
  worker = startWorker(boot);
  return {
    // For tests; in a guest the supervisor lives until the VM ends.
    async close() {
      await stopWorker();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
