import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
} from "../../../src/backends/shuru/protocol.js";
import { GUEST_RUNTIME_ENTRY_REL, stageSession } from "../../../src/backends/shuru/staging.js";
import { sessionHelloSchema } from "../../../src/backends/shuru/wire.js";
import { generateContractBundleInto } from "../../runtime/contract-bundle.js";

// `server.listen` is the one boot step that reports failure as an event rather
// than a rejected promise. Runs the shipped `dist/` entry with plain `node`,
// the way the VM starts it.

const distEntry = fileURLToPath(
  new URL("../../../dist/backends/shuru/guest/daemon-entry.js", import.meta.url),
);

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// Held on `0.0.0.0`, the address the daemon binds: holding only `127.0.0.1`
// lets a wildcard bind succeed on macOS.
async function occupiedPort(): Promise<{ port: number; release: () => void }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, release: () => server.close() };
}

const reason = existsSync(distEntry) ? null : `no built dist/ at ${distEntry} — run \`pnpm build\``;

describe.runIf(reason !== null)("the guest daemon boot-failure frame is not testable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("the guest daemon's boot failures reach the host framed", () => {
  it("reportsAnUnavailablePortThroughTheBootFailurePathInsteadOfCrashingRaw", async () => {
    const bundleDir = freshDir("attest-guest-boot-bundle-");
    generateContractBundleInto(bundleDir, freshDir("attest-guest-boot-src-"));
    const held = await occupiedPort();
    try {
      const descriptorPath = join(freshDir("attest-guest-boot-descriptor-"), "session.json");
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          protocolVersion: SESSION_PROTOCOL_VERSION,
          sessionId: "guest-boot-eaddrinuse",
          port: held.port,
          bundleDir,
          artifactsDir: freshDir("attest-guest-boot-artifacts-"),
          env: {},
          secretNames: [],
          requestToken: "1".repeat(64),
          helloProof: "2".repeat(64),
        }),
      );

      const run = spawnSync(process.execPath, [distEntry, descriptorPath], {
        encoding: "utf8",
        // Well under the case budget, so a hang surfaces here with the spawn's stderr.
        timeout: 30_000,
      });

      expect(run.status).toBe(1);
      expect(run.stderr).toContain("attest session daemon failed to start:");
      expect(run.stderr).toContain("EADDRINUSE");
    } finally {
      held.release();
    }
    // Twice the spawn ceiling, so the spawn's timeout reports a hang before the
    // case dies.
  }, 60_000);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

describe.skipIf(reason !== null)(
  "the booted guest daemon serves only its host (protocol v7)",
  () => {
    it("refusesAPageThatDoesNotCarryTheSessionTokenAndProvesItselfToTheHost", async () => {
      const bundleDir = freshDir("attest-guest-auth-bundle-");
      generateContractBundleInto(bundleDir, freshDir("attest-guest-auth-src-"));
      const port = await freePort();
      const requestToken = "1".repeat(64);
      const helloProof = "2".repeat(64);
      const descriptorPath = join(freshDir("attest-guest-auth-descriptor-"), "session.json");
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          protocolVersion: SESSION_PROTOCOL_VERSION,
          sessionId: "guest-auth",
          port,
          bundleDir,
          artifactsDir: freshDir("attest-guest-auth-artifacts-"),
          env: {},
          secretNames: [],
          requestToken,
          helloProof,
        }),
      );
      const daemon = spawn(process.execPath, [distEntry, descriptorPath], { stdio: "ignore" });
      const base = `http://127.0.0.1:${port}`;
      const authed = { [SESSION_TOKEN_HEADER]: requestToken };
      try {
        // The daemon prints no ready line, so an authenticated hello is the readiness probe.
        let hello: Response | undefined;
        for (let i = 0; i < 300 && hello === undefined; i++) {
          if (daemon.exitCode !== null) throw new Error("the daemon exited before answering");
          hello = await fetch(`${base}/hello`, { headers: authed }).catch(async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return undefined;
          });
        }
        expect(hello?.status).toBe(200);
        const parsed = sessionHelloSchema.parse(await hello?.json());
        expect(parsed.proof).toBe(helloProof);
        expect(parsed.sessionId).toBe("guest-auth");
        expect(parsed.protocolVersion).toBe(SESSION_PROTOCOL_VERSION);

        // What a page in the guest browser can send without a preflight.
        const formPost = await fetch(`${base}/invoke`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ address: { surface: "x", module: "y", verb: "z" } }),
        });
        expect(formPost.status).toBe(401);
        expect((await fetch(`${base}/artifacts`)).status).toBe(401);
        expect((await fetch(`${base}/shutdown`)).status).toBe(401);
        // A token does not make a link or image load able to end the session.
        expect((await fetch(`${base}/shutdown`, { headers: authed })).status).toBe(405);
        expect(daemon.exitCode).toBeNull();
      } finally {
        daemon.kill("SIGKILL");
      }
    }, 60_000);

    it("refusesToBootFromADescriptorWithoutSessionSecrets", () => {
      const bundleDir = freshDir("attest-guest-nosecret-bundle-");
      generateContractBundleInto(bundleDir, freshDir("attest-guest-nosecret-src-"));
      const descriptorPath = join(freshDir("attest-guest-nosecret-descriptor-"), "session.json");
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          protocolVersion: SESSION_PROTOCOL_VERSION,
          sessionId: "guest-nosecret",
          port: 0,
          bundleDir,
          artifactsDir: freshDir("attest-guest-nosecret-artifacts-"),
          env: {},
          secretNames: [],
        }),
      );
      const run = spawnSync(process.execPath, [distEntry, descriptorPath], {
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("session descriptor carries no request token or hello proof");
    }, 60_000);
  },
);

describe.skipIf(reason !== null)("the runtime the adapter stages boots as bundled", () => {
  it("answersTheHandshakeFromTheBundledRuntimeAStagedSessionMounts", async () => {
    // The bundled layout is what a VM runs; `dist/` above is only its input.
    const stagingRoot = freshDir("attest-guest-bundled-staging-");
    const staged = stageSession({
      sessionId: "guest-bundled",
      files: [],
      stagingRoot,
      sessionDir: "/attest/session",
      descriptorFilename: "session.json",
    });
    const entry = join(staged.runtimeDir, GUEST_RUNTIME_ENTRY_REL);
    // Bundled, not copied: the module the entry used to import is not staged.
    expect(existsSync(join(staged.runtimeDir, "runtime", "daemon.js"))).toBe(false);

    const bundleDir = freshDir("attest-guest-bundled-bundle-");
    generateContractBundleInto(bundleDir, freshDir("attest-guest-bundled-src-"));
    const port = await freePort();
    const requestToken = "3".repeat(64);
    const helloProof = "4".repeat(64);
    const descriptorPath = join(freshDir("attest-guest-bundled-descriptor-"), "session.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        protocolVersion: SESSION_PROTOCOL_VERSION,
        sessionId: "guest-bundled",
        port,
        bundleDir,
        artifactsDir: freshDir("attest-guest-bundled-artifacts-"),
        env: {},
        secretNames: [],
        requestToken,
        helloProof,
      }),
    );
    const daemon = spawn(process.execPath, [entry, descriptorPath], { stdio: "ignore" });
    try {
      let hello: Response | undefined;
      for (let i = 0; i < 300 && hello === undefined; i++) {
        if (daemon.exitCode !== null) throw new Error("the bundled daemon exited before answering");
        hello = await fetch(`http://127.0.0.1:${port}/hello`, {
          headers: { [SESSION_TOKEN_HEADER]: requestToken },
        }).catch(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return undefined;
        });
      }
      expect(hello?.status).toBe(200);
      const parsed = sessionHelloSchema.parse(await hello?.json());
      expect(parsed.proof).toBe(helloProof);
      expect(parsed.sessionId).toBe("guest-bundled");
    } finally {
      daemon.kill("SIGKILL");
      staged.cleanup();
    }
  }, 60_000);
});
