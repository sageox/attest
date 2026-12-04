import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SESSION_PROTOCOL_VERSION } from "../../../src/backends/shuru/protocol.js";
import {
  type ShuruLauncher,
  shuruProviderWithLauncher,
} from "../../../src/backends/shuru/provider.js";
import { type SessionFile, generateBundle } from "../../../src/index.js";
import { resolveBundleSessionFiles } from "../../../src/runtime/index.js";
import type { SessionSpec } from "../../../src/runtime/orchestrator/provider.js";
import { SESSION_DESCRIPTOR, hostPathOf } from "./staged-mounts.js";
import { repoRoot } from "./tier1.js";

/**
 * The real `daemon-entry.js` runs as a host child process from the runtime
 * tree the adapter staged, with the compiled `protocol.js` byte-patched to an
 * older revision: what a stale runtime carries. Everything else is the real
 * provisioning pipeline. The daemon's own boot guard refuses before `/hello`.
 *
 * Skips, never fails, when `dist/` is absent.
 */

const DAEMON_ENTRY_REL = join("backends", "shuru", "guest", "daemon-entry.js");
const reason = existsSync(join(repoRoot, "dist", DAEMON_ENTRY_REL))
  ? null
  : "dist/ is not built (run `pnpm build`)";

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Dependency-free, so the daemon's bundle load works on stock host Node. */
function bundleFiles(): SessionFile[] {
  const bundleDir = freshDir("stale-daemon-bundle-");
  const fixture = new URL("fixtures/net-probe/", import.meta.url);
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [{ surface: "web", module: "net", sourceUrl: new URL("drivers/web/net.ts", fixture) }],
    executors: [
      {
        id: "net",
        exportName: "createNetProbeExecutor",
        config: { timeoutMs: 1_000 },
        evidence: {},
        sourceUrl: new URL("executors/net.ts", fixture),
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

function hostProcessLauncher(patchRuntimeToProtocol?: number): ShuruLauncher {
  return {
    requireBinary: () => process.execPath,
    // A supported version string: the adapter refuses shuru < 0.7.0 before launch.
    version: async () => "shuru 0.11.0 (host-process guest harness, no real shuru)",
    launch: (_binary, args, options) => {
      const cwd = options.cwd;
      const forward = args[args.indexOf("-p") + 1];
      const hostPort = Number(String(forward).split(":")[0]);

      if (patchRuntimeToProtocol !== undefined) {
        const protocolJs = hostPathOf(args, cwd, "/attest/runtime/backends/shuru/protocol.js");
        const source = readFileSync(protocolJs, "utf8");
        const current = `export const SESSION_PROTOCOL_VERSION = ${SESSION_PROTOCOL_VERSION};`;
        if (!source.includes(current)) {
          throw new Error(
            `staged protocol.js does not declare "${current}" — the compiled shape moved; update this harness`,
          );
        }
        writeFileSync(
          protocolJs,
          source.replace(
            current,
            `export const SESSION_PROTOCOL_VERSION = ${patchRuntimeToProtocol};`,
          ),
        );
      }

      const staged = JSON.parse(
        readFileSync(hostPathOf(args, cwd, SESSION_DESCRIPTOR), "utf8"),
      ) as Record<string, unknown>;
      const sessionDir = hostPathOf(args, cwd, "/attest/session");
      const artifactsDir = join(dirname(sessionDir), "artifacts");
      mkdirSync(artifactsDir, { recursive: true });
      const hostDescriptor = {
        ...staged,
        port: hostPort,
        bundleDir: hostPathOf(args, cwd, String(staged.bundleDir)),
        artifactsDir,
      };
      const descriptorPath = join(sessionDir, "host-session.json");
      writeFileSync(descriptorPath, JSON.stringify(hostDescriptor, null, 2));

      const child = spawn(
        process.execPath,
        [hostPathOf(args, cwd, `/attest/runtime/${DAEMON_ENTRY_REL}`), descriptorPath],
        { cwd, stdio: ["ignore", "pipe", "pipe"] },
      );
      children.push(child);
      return child;
    },
  };
}

function spec(sessionId: string): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files: bundleFiles(),
  };
}

describe.runIf(reason !== null)("the stale-runtime daemon suite is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "a real daemon from a protocol-v1 runtime is refused loudly",
  () => {
    it("aPhysicallyStaleRuntimesDaemonRefusesToBootAndProvisionQuotesBothRevisions", async () => {
      const provider = shuruProviderWithLauncher(
        {
          stagingRoot: freshDir("stale-daemon-staging-"),
          bootTimeoutMs: 30_000,
          requireCurrentBaseImage: false,
        },
        hostProcessLauncher(1),
      );

      const failure = await provider.provision(spec("stale-runtime-v1")).catch((err: Error) => err);
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain("before its daemon answered");
      expect(message).toContain("attest session daemon failed to start");
      expect(message).toContain(
        `session descriptor speaks protocol ${SESSION_PROTOCOL_VERSION}, this runtime speaks 1`,
      );
    }, 60_000);

    it("theSameHarnessWithAnUnpatchedRuntimeProvisionsCleanly", async () => {
      // Positive control: the same harness with the runtime at the current
      // revision provisions, so the refusal above is attributable to the patch.
      const provider = shuruProviderWithLauncher(
        {
          stagingRoot: freshDir("stale-daemon-control-"),
          bootTimeoutMs: 30_000,
          // A host process has no /etc/attest/base-release.
          requireCurrentBaseImage: false,
        },
        hostProcessLauncher(),
      );

      const session = await provider.provision(spec("stale-runtime-control"));
      expect(session.client.health()).toMatchObject({
        sessionId: "stale-runtime-control",
        status: "ok",
      });
      await session.teardown();
    }, 60_000);
  },
);

describe.skipIf(reason !== null)(
  "a stale image from BEFORE the streaming route fails the handshake, not the stream",
  () => {
    it("aRuntimeAtThePreviousRevisionRefusesAtProvisionRatherThanServingASessionWithNoScreencastRoute", async () => {
      // A daemon one revision behind would serve `/hello` and run every verb but
      // answer `/screencast` with a 404, so the refusal must fire at the
      // handshake, before a session exists.
      const provider = shuruProviderWithLauncher(
        {
          stagingRoot: freshDir("stale-daemon-v2-"),
          bootTimeoutMs: 30_000,
          requireCurrentBaseImage: false,
        },
        hostProcessLauncher(SESSION_PROTOCOL_VERSION - 1),
      );

      const failure = await provider
        .provision(spec("stale-runtime-pre-screencast"))
        .catch((err: Error) => err);
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain("before its daemon answered");
      expect(message).toContain(
        `session descriptor speaks protocol ${SESSION_PROTOCOL_VERSION}, this runtime speaks ${
          SESSION_PROTOCOL_VERSION - 1
        }`,
      );
      // The remedy is the image: the refusal must not read as a screencast problem.
      expect(message).not.toContain("screencast");
    }, 60_000);
  },
);
