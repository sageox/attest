import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SESSION_PROTOCOL_VERSION } from "../../../src/backends/shuru/protocol.js";
import {
  type ShuruLauncher,
  shuruProviderWithLauncher,
} from "../../../src/backends/shuru/provider.js";
import { type SessionFile, generateBundle } from "../../../src/index.js";
import { resolveBundleSessionFiles } from "../../../src/runtime/index.js";
import type { SessionSpec } from "../../../src/runtime/orchestrator/provider.js";
import {
  DAEMON_ENTRY_REL,
  hostProcessLauncher as sharedHostProcessLauncher,
} from "./host-process-launcher.js";
import { repoRoot } from "./tier1.js";

/**
 * The real `daemon-entry.js` runs as a host child process from the runtime
 * tree the adapter staged, with the compiled protocol revision patched to an
 * older one: what a stale runtime carries. Everything else is the real
 * provisioning pipeline. The daemon's own boot guard refuses before `/hello`.
 *
 * Skips, never fails, when `dist/` is absent.
 */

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
  return sharedHostProcessLauncher({
    children,
    ...(patchRuntimeToProtocol === undefined
      ? {}
      : {
          beforeLaunch: (guestPath) => {
            // The runtime is staged as bundles, so the constant sits in whichever
            // file the bundler put `protocol.ts` in.
            const runtime = guestPath("/attest/runtime");
            const current = new RegExp(
              `\\b(const|var) SESSION_PROTOCOL_VERSION = ${SESSION_PROTOCOL_VERSION};`,
            );
            const declaring = readdirSync(runtime, { recursive: true, encoding: "utf8" })
              .filter((rel) => rel.endsWith(".js") && !rel.startsWith("node_modules"))
              .map((rel) => join(runtime, rel))
              .filter((file) => current.test(readFileSync(file, "utf8")));
            if (declaring.length !== 1) {
              throw new Error(
                `${declaring.length} staged files declare SESSION_PROTOCOL_VERSION, expected 1: the staged shape moved; update this harness`,
              );
            }
            const file = declaring[0] as string;
            writeFileSync(
              file,
              readFileSync(file, "utf8").replace(
                current,
                `$1 SESSION_PROTOCOL_VERSION = ${patchRuntimeToProtocol};`,
              ),
            );
          },
        }),
  });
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
