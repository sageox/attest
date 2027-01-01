/**
 * The guest half of the Shuru adapter, run inside the microVM.
 *
 * It never imports the project's code (ADR-001): it reads the JSON-only
 * `ProjectBundleManifest` and imports the generated runtime entry by its
 * manifest specifier. It never imports the bundle generator
 * (`runtime/bundle.ts`) either, which would pull the TypeScript transpiler into
 * every session.
 */

import { readFile } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { pathToFileURL } from "node:url";

import type { JsonObject } from "../../../contracts/json.js";
import {
  type ProjectBundleManifest,
  readBundleContainedFile,
  readBundleManifestFile,
} from "../../../contracts/project-bundle-manifest.js";
import type { BundleModules } from "../../../runtime/bundle-modules.js";
import { type DaemonClient, createDaemonSession } from "../../../runtime/daemon.js";
import {
  BASE_RELEASE_PATH,
  type InvokeResponse,
  ROUTE,
  SESSION_PROTOCOL_VERSION,
  type SessionDescriptor,
  type SessionHello,
  artifactReadStatus,
} from "../protocol.js";
import { protectFixtureDirectories } from "./fixture-access.js";
import { gateRequest } from "./request-gate.js";
import { handleScreencastRequest } from "./screencast-route.js";
import { createScreencastManager } from "./screencast.js";
import { SESSION_WORKER_FLAG, superviseSessions } from "./session-supervisor.js";
import {
  launchStagehandBrowser,
  resolveBrowserLaunchConfig,
  resolveSessionDevice,
} from "./stagehand-launch.js";

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function loadBundleModules(bundleDir: string): Promise<{
  manifest: ProjectBundleManifest;
  modules: BundleModules;
}> {
  const manifest = readBundleManifestFile(bundleDir);
  // The manifest is data that crossed into the session, so the entry it names
  // goes through the shared containment rule before it is imported. Nothing
  // else in the session would catch a manifest naming a module outside the bundle.
  const { realPath: entryPath } = readBundleContainedFile(
    bundleDir,
    manifest.runtimeEntry,
    "runtimeEntry",
  );
  const mod = (await import(pathToFileURL(entryPath).href)) as {
    bundleModules?: BundleModules;
  };
  if (!mod.bundleModules) {
    throw new Error(
      `bundle runtime entry ${manifest.runtimeEntry} does not export \`bundleModules\`; the bundle was not produced by generateBundle`,
    );
  }
  return { manifest, modules: mod.bundleModules };
}

/** The image's provenance, verbatim; the host decides what it means. */
async function readBaseRelease(): Promise<string | null> {
  try {
    return await readFile(BASE_RELEASE_PATH, "utf8");
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A minted per-session secret: 32 random bytes, hex. */
function isSessionSecret(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (descriptorPath === undefined) {
    throw new Error("usage: daemon-entry.js <session-descriptor.json>");
  }
  const descriptor = await readJson<SessionDescriptor>(descriptorPath);
  if (descriptor.protocolVersion !== SESSION_PROTOCOL_VERSION) {
    throw new Error(
      `session descriptor speaks protocol ${descriptor.protocolVersion}, this runtime speaks ${SESSION_PROTOCOL_VERSION}`,
    );
  }
  // Refused at boot: with an empty token the gate would answer no one, and
  // without a proof the hello proves nothing.
  if (!isSessionSecret(descriptor.requestToken) || !isSessionSecret(descriptor.helloProof)) {
    throw new Error("session descriptor carries no request token or hello proof");
  }

  // EXPERIMENTAL: a reused VM runs this entry as a supervisor, which starts
  // this same entry once per session with the worker flag.
  if (descriptor.reuse === "vm" && process.argv[3] !== SESSION_WORKER_FLAG) {
    await superviseSessions(descriptor, { entryPath: process.argv[1] as string });
    return;
  }

  protectFixtureDirectories(descriptor.fixtureDirectories ?? []);
  const { manifest, modules } = await loadBundleModules(descriptor.bundleDir);
  // A launch throw rejects daemon boot below (createDaemonSession creates the
  // browser eagerly), so the hello is never answered and the host reports a
  // session provisioning failure (ADR-002 amendment).
  const launchConfig = resolveBrowserLaunchConfig(descriptor, manifest);
  const sessionDevice = resolveSessionDevice(descriptor, manifest);
  const screencast = createScreencastManager();
  // Whether this session can ever produce a frame. A manager with nothing
  // attached is silent, not closed, so the streaming route needs this to refuse
  // a browser-less session. It is settled before the server listens because
  // `createDaemonSession` runs the thunk below eagerly.
  let liveViewAvailable = false;
  const launchBrowser =
    launchConfig === undefined
      ? undefined
      : async () => {
          const launched = await launchStagehandBrowser(launchConfig);
          // The CDP session every other in-guest consumer uses, never a second
          // connection to Chromium. A render-only browser has no page worth
          // watching, so it offers no live view.
          if (launched.cdpSession !== null && launchConfig.renderOnly !== true) {
            screencast.attach(launched.cdpSession);
            liveViewAvailable = true;
          }
          return launched;
        };
  const client: DaemonClient = await createDaemonSession({
    sessionId: descriptor.sessionId,
    manifest,
    modules,
    artifactsDir: descriptor.artifactsDir,
    env: descriptor.env,
    secretNames: descriptor.secretNames,
    ...(descriptor.baseUrl !== undefined ? { baseUrl: descriptor.baseUrl } : {}),
    ...(sessionDevice !== undefined ? { device: sessionDevice } : {}),
    ...(descriptor.scenarioName !== undefined ? { scenarioName: descriptor.scenarioName } : {}),
    ...(launchBrowser !== undefined ? { launchBrowser } : {}),
    // No resolveSecret override: the daemon reads the session's own
    // environment, where `shuru --secret` put the per-run placeholder token.
    // That token is what an in-session capture could leak, so it is the
    // literal the redactors need.
    ...(descriptor.perInvocationTimeoutMs !== undefined
      ? { perInvocationTimeoutMs: descriptor.perInvocationTimeoutMs }
      : {}),
    ...(descriptor.diagnosticsEnabled !== undefined
      ? { diagnosticsEnabled: descriptor.diagnosticsEnabled }
      : {}),
  });

  const baseRelease = await readBaseRelease();
  const health = client.health();
  const hello: SessionHello = {
    protocolVersion: SESSION_PROTOCOL_VERSION,
    sessionId: health.sessionId,
    proof: descriptor.helloProof,
    inventory: client.inventory(),
    executorCount: health.executorCount,
    verbCount: health.verbCount,
    baseRelease,
    // Present only when a real browser launched. The host refuses a real
    // request whose hello lacks this field (ADR-002 amendment), so a degraded
    // launch cannot be reported as "real".
    ...(health.browser.mode === "real" ? { browser: { mode: "real" as const } } : {}),
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      // A transport-level failure must not take the daemon down: only the
      // host's teardown ends a session.
      if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://session.invalid");
    // Before any route, the screencast stream included (see request-gate.ts).
    const refusal = gateRequest(req, url.pathname, descriptor.requestToken);
    if (refusal !== null) return sendJson(res, refusal.status, { error: refusal.error });
    switch (url.pathname) {
      case ROUTE.hello:
        return sendJson(res, 200, hello);
      case ROUTE.artifacts:
        return sendJson(res, 200, { artifacts: client.artifacts() });
      case ROUTE.artifact: {
        const id = url.searchParams.get("id");
        if (id === null) return sendJson(res, 400, { error: "missing id" });
        try {
          const bytes = await client.readArtifact(id);
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(Buffer.from(bytes));
        } catch (err) {
          // 404 only for an id the daemon never listed (traversal attempts
          // included). A listed artifact that could not be read is a 500: the
          // host reads 404 as "not coming" and never retries it
          // (see `artifactReadStatus`).
          sendJson(res, artifactReadStatus(err), { error: String(err) });
        }
        return;
      }
      case ROUTE.screencast:
        return handleScreencastRequest(req, res, {
          manager: screencast,
          available: liveViewAvailable,
        });
      case ROUTE.invoke: {
        const payload = JSON.parse(await readBody(req)) as {
          address: { surface: string; module: string; verb: string };
          body?: JsonObject;
          privateInputs?: string[];
        };
        try {
          let privateExports: Readonly<Record<string, string>> | undefined;
          const envelope = await client.invoke(payload.address, payload.body, {
            ...(payload.privateInputs !== undefined
              ? { privateInputs: payload.privateInputs }
              : {}),
            onPrivateExports: (exported) => {
              privateExports = exported;
            },
          });
          const response: InvokeResponse = {
            envelope,
            ...(privateExports !== undefined ? { privateExports: { ...privateExports } } : {}),
          };
          return sendJson(res, 200, response);
        } catch (err) {
          // An invalid or disposed session rejects rather than returning an
          // envelope; 409 lets the host client re-throw instead of inventing a
          // failed envelope.
          return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
        }
      }
      case ROUTE.reuseEligibility:
        // Asked by the supervisor of a reused VM. A daemon that cannot tell
        // answers "no": the VM is then discarded instead of reused.
        return sendJson(res, 200, { reusable: client.holdsSecrets?.() === false });
      case ROUTE.prepareForCollection: {
        return sendJson(res, 200, await client.prepareForCollection());
      }
      case ROUTE.shutdown: {
        sendJson(res, 200, { ok: true });
        // Stop screencasting before `dispose` closes Stagehand, or sends into
        // the closing browser reject during teardown.
        await screencast.detach();
        await client.dispose();
        server.close();
        // The VM dies with this process; a clean exit lets the daemon's own
        // teardown run first.
        process.exit(0);
        return;
      }
      default:
        return sendJson(res, 404, { error: `no route ${url.pathname}` });
    }
  }

  // `listen` reports failure as an `error` event, not a rejection. Without
  // this bridge an EADDRINUSE escapes `main().catch` below and the host sees a
  // raw Node stack instead of the framed failure line.
  await new Promise<void>((settle, fail) => {
    server.once("error", fail);
    server.listen(descriptor.port, "0.0.0.0", () => {
      server.removeListener("error", fail);
      settle();
    });
  });
}

main().catch((err: unknown) => {
  // stderr is forwarded to the host, which tails it into the provision failure.
  process.stderr.write(`attest session daemon failed to start: ${String(err)}\n`);
  process.exit(1);
});
