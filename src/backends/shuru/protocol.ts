/**
 * The session-daemon wire protocol, imported by both the host adapter and the
 * guest `daemon-entry`. It must stay free of runtime imports: it is mounted
 * into every session.
 *
 * The transport is HTTP over a forwarded loopback port. `shuru run` does not
 * forward host stdin into the guest, so stdio cannot carry requests, and port
 * forwarding needs no network grant, so it coexists with an empty allowlist
 * (ADR-004 D6, D9).
 */

import type { DeviceProfileName } from "../../contracts/device-profile.js";
import type { ScreencastFrame } from "../../runtime/daemon.js";

export type { ScreencastFrame };

/**
 * The host refuses a guest that does not answer with this exact revision. A
 * user-layered image (ADR-004 D10) can carry an older daemon, and it must fail
 * at the handshake rather than misbehave later. Bump it on any wire change an
 * older daemon would silently ignore.
 */
export const SESSION_PROTOCOL_VERSION = 8;

/**
 * The request header that carries {@link SessionDescriptor.requestToken}. It
 * is a custom header on purpose: a cross-origin page cannot attach one without
 * a CORS preflight, and the daemon never grants one.
 */
export const SESSION_TOKEN_HEADER = "x-attest-session-token";

export const GUEST_DAEMON_PORT = 8642;

/**
 * The project's bundle location is not a constant here: it is wherever the
 * core resolved the file list to, read back with `sessionBundleDirOf`.
 */
export const GUEST_RUNTIME_DIR = "/attest/runtime";

export const GUEST_SESSION_DIR = "/attest/session";
/** Guest-local, never mounted: evidence is read back over the connection. */
export const GUEST_ARTIFACTS_DIR = "/attest/artifacts";

export const SESSION_DESCRIPTOR_FILENAME = "session.json";

/** Where the attest-base recipe stamps the image's provenance. */
export const BASE_RELEASE_PATH = "/etc/attest/base-release";

/**
 * Where Shuru writes its per-boot proxy CA when a `--secret` binding arms the
 * substituting proxy. Only Node is given it: the guest's Chromium must keep
 * refusing this CA, which keeps pages from using bound secrets.
 */
export const SHURU_PROXY_CA_PATH = "/etc/ssl/certs/shuru-proxy.pem";

/**
 * Delivered as a read-only mounted JSON file: `shuru run` has no flag for
 * setting guest environment variables.
 */
export interface SessionDescriptor {
  protocolVersion: number;
  sessionId: string;
  port: number;
  bundleDir: string;
  /** Adapter-derived guest mount roots, remounted read-only before loading project code. */
  fixtureDirectories?: string[];
  artifactsDir: string;
  /** Plain (non-sensitive) environment values, by value (ADR-004 D5). */
  env: Record<string, string>;
  /** Approved secret names only; the values reach the guest env via `--secret`. */
  secretNames: string[];
  baseUrl?: string;
  /**
   * The session's persona key, which the guest matches against the web
   * executor's `browser.devices` to pick a device profile. A path segment
   * (`[A-Za-z0-9_-]{1,64}`), never a secret.
   */
  persona?: string;
  /**
   * The device profile this session's scenario instance runs on (`browser.runOn`).
   * A persona pinned in `browser.devices` keeps its own over this one.
   */
  device?: DeviceProfileName;
  /** Names the scenario in a per-device verb's `attest.device.no-path` diagnostic. */
  scenarioName?: string;
  /**
   * Presence means a browser, absence means simulated; `"simulated"` is never
   * serialized. `"render"` (revision 8) launches Chromium only to draw screens:
   * no web executor needed, no model, no page navigated.
   */
  browser?: { mode: "real" | "render" };
  perInvocationTimeoutMs?: number;
  diagnosticsEnabled?: boolean;
  /** Per-session secret every host request carries in {@link SESSION_TOKEN_HEADER}. */
  requestToken: string;
  /**
   * Per-session secret the daemon echoes in {@link SessionHello.proof}. The host
   * never sends it, so a process that has not read this descriptor cannot
   * produce it.
   */
  helloProof: string;
  /**
   * Default absent. The VM outlives this session: the guest
   * entry runs as a supervisor that answers {@link ROUTE.rearm} and runs each
   * session's daemon as a child process of its own.
   */
  reuse?: "vm";
}

/**
 * The body of {@link ROUTE.rearm}: the fields that differ
 * between two sessions of one VM. Everything else is fixed by the boot, and a
 * reused VM never has secret names.
 */
export interface RearmRequest {
  sessionId: string;
  env: Record<string, string>;
  scenarioName?: string;
  requestToken: string;
  helloProof: string;
}

/**
 * The host transport must outlast the daemon's invocation budget
 * (`subprocess < invocation < transport`). If the transport gives up first,
 * the daemon's own timeout never returns its `timeout` envelope and the run
 * loses its evidence. A bare `fetch()` inherits undici's 300s
 * `headersTimeout`, which is shorter than the 6-minute default budget.
 */
export const TRANSPORT_OVER_INVOCATION_BUFFER_MS = 2 * 60 * 1000;

/**
 * Mirrors `runtime/daemon.ts DEFAULT_INVOCATION_TIMEOUT_MS` so this module
 * stays import-free; a test pins the two equal.
 */
export const ASSUMED_DEFAULT_INVOCATION_TIMEOUT_MS = 6 * 60 * 1000;

export function transportTimeoutFor(invocationTimeoutMs?: number): number {
  return (
    (invocationTimeoutMs ?? ASSUMED_DEFAULT_INVOCATION_TIMEOUT_MS) +
    TRANSPORT_OVER_INVOCATION_BUFFER_MS
  );
}

export interface SessionHello {
  protocolVersion: number;
  sessionId: string;
  inventory: { surface: string; module: string; verb: string }[];
  executorCount: number;
  verbCount: number;
  /** {@link SessionDescriptor.helloProof}, echoed: the daemon read this session's descriptor. */
  proof: string;
  /**
   * Raw `key=value` lines of {@link BASE_RELEASE_PATH}, or `null` when the file
   * is absent. The host judges them: an image cannot grade itself.
   */
  baseRelease: string | null;
  /**
   * Present iff a real browser launched. The host refuses a session whose
   * descriptor asked for one and whose hello lacks this field, so a report
   * never says "real" over the simulator.
   */
  browser?: { mode: "real" };
}

export interface InvokeRequest {
  address: { surface: string; module: string; verb: string };
  body?: Record<string, unknown>;
  /**
   * Private export values substituted into `body`; the guest registers them as
   * session secrets before the verb runs.
   */
  privateInputs?: string[];
}

/** `privateExports` rides beside the envelope so no envelope reader can see a private value. */
export interface InvokeResponse {
  envelope: unknown;
  /** What the verb handed over with `ctx.exportPrivate`; completed only. */
  privateExports?: Record<string, string>;
}

/** `GET /artifacts` — the descriptors, never a path (D9). */
export interface ArtifactsResponse {
  artifacts: { id: string; kind: string; name: string; bytes: number }[];
}

export const ROUTE = {
  hello: "/hello",
  invoke: "/invoke",
  artifacts: "/artifacts",
  /** `GET /artifact?id=<opaque id>` → raw bytes. */
  artifact: "/artifact",
  /**
   * SSE stream of {@link ScreencastFrame}s, held open until the client
   * disconnects. A session with no browser answers `410`: an open but silent
   * stream is indistinguishable from a page that has not repainted yet.
   */
  screencast: "/screencast",
  prepareForCollection: "/prepare-for-collection",
  shutdown: "/shutdown",
  /**
   * `POST` a {@link RearmRequest}: the supervisor ends the
   * current session's daemon, resets the guest and answers the next session's
   * hello. `404` unless the boot descriptor carried `reuse`; `409` when the
   * session held a secret; `500` when the reset could not be proven, after
   * which the VM exits.
   */
  rearm: "/rearm",
  /** `GET` → `{ reusable: boolean }`: false once the session's daemon holds any secret. */
  reuseEligibility: "/reuse-eligibility",
} as const;

/** The SSE `event:` name: the guest writes it and the host dispatches on it. */
export const SCREENCAST_FRAME_EVENT = "frame";

/** `JSON.stringify` never emits a raw newline, so the single `data:` line is well-formed SSE. */
export function screencastFrameEvent(frame: ScreencastFrame): string {
  return `event: ${SCREENCAST_FRAME_EVENT}\ndata: ${JSON.stringify(frame)}\n\n`;
}

/**
 * 404 only when the daemon's listing does not name the id; any other failed
 * read is 500. The host never retries `unknown-artifact`, so a transient read
 * fault answered with 404 would lose bytes the guest still holds.
 *
 * Matched on the diagnostic code's last segment, not `instanceof AttestError`:
 * the bundle loads through its own module graph, where a duplicated module
 * instance makes `instanceof` fail.
 */
export function artifactReadStatus(err: unknown): 404 | 500 {
  const diagnostics = (err as { diagnostics?: unknown })?.diagnostics;
  if (!Array.isArray(diagnostics)) return 500;
  const unknown = diagnostics.some((d: unknown) => {
    const code = (d as { code?: unknown })?.code;
    return typeof code === "string" && code.split(".").pop() === "unknown-artifact";
  });
  return unknown ? 404 : 500;
}

/** Environment variables that name a directory programs keep their state in. */
export const HOME_VARIABLES = [
  "HOME",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;
