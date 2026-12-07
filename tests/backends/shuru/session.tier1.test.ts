import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  ATTEST_BASE_REVISION,
  computeAttestBaseRevision,
  parseBaseRelease,
} from "../../../src/backends/shuru/base-image.js";
import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { type SessionFile, type SessionSpec, generateBundle } from "../../../src/index.js";
import { resolveBundleSessionFiles } from "../../../src/runtime/index.js";
import { contractBundleFiles, expectedGreeting } from "../../runtime/contract-bundle.js";
import {
  describeOrchestratorContract,
  describeResolvedFileListFreshness,
  describeSessionProviderContract,
} from "../../runtime/provider-contract.js";
import {
  ATTEST_BASE_CHECKPOINT as CHECKPOINT,
  hostCanReach,
  repoRoot,
  shuruCli,
  useTier1Substrate,
} from "./tier1.js";

/**
 * Most assertions come from the shared provider contract suite; what is below
 * it is what only this substrate can falsify.
 *
 * Skips, never fails, when shuru, `attest-base` or a build of `dist/` is absent.
 */

/** The recipe's own single network dependency, so the suite adds none of its own. */
const ALLOWED_HOST = "nodejs.org";
const ALLOWED_URL = `https://${ALLOWED_HOST}/dist/index.json`;
const DENIED_URL = "https://example.com/";

/** Real microVMs: one boot dominates the budget, and a wedged one must still
 *  fail loudly rather than hang the file. */
const VM_CASE_TIMEOUT_MS = 240_000;

const greetFixture = new URL("../../fixtures/runtime-bundle-app/", import.meta.url);
const netFixture = new URL("fixtures/net-probe/", import.meta.url);

// Availability is probed under the shared substrate lock, not at module
// evaluation.
const substrate = useTier1Substrate("session.tier1", { dist: true });
const reason = substrate.staticReason;

const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function greetBundleDir(): string {
  const bundleDir = freshDir("shuru-greet-bundle-");
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      { surface: "web", module: "greet", sourceUrl: new URL("drivers/web/greet.ts", greetFixture) },
    ],
    executors: [
      {
        id: "fake",
        exportName: "createRuntimeFakeExecutor",
        config: { prefix: "echo:" },
        evidence: {},
        sourceUrl: new URL("executors/runtime-fake.ts", greetFixture),
      },
    ],
  });
  return bundleDir;
}

function netBundleDir(): string {
  const bundleDir = freshDir("shuru-net-bundle-");
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      { surface: "web", module: "net", sourceUrl: new URL("drivers/web/net.ts", netFixture) },
    ],
    executors: [
      {
        id: "net",
        exportName: "createNetProbeExecutor",
        config: { timeoutMs: 15_000 },
        evidence: {},
        sourceUrl: new URL("executors/net.ts", netFixture),
      },
    ],
  });
  return bundleDir;
}

const greetFiles = (): SessionFile[] => resolveBundleSessionFiles(greetBundleDir());
const netFiles = (): SessionFile[] => resolveBundleSessionFiles(netBundleDir());

/**
 * Hand-authored because a generated bundle boots. The manifest is well-formed,
 * so the guest daemon starts and imports `runtimeEntry`, which throws before
 * `/hello` is ever served: the VM exits mid-handshake.
 */
function unbootableBundleFiles(): SessionFile[] {
  return [
    {
      location: "/attest/bundle/manifest.json",
      content: {
        kind: "text",
        text: JSON.stringify({
          version: 1,
          runtimeEntry: "./runtime-entry.js",
          drivers: [],
          executors: [],
          acceptanceRoot: "acceptance",
          envAllowlist: [],
          networkAllowlist: [],
        }),
      },
    },
    {
      location: "/attest/bundle/package.json",
      content: { kind: "text", text: JSON.stringify({ type: "module" }) },
    },
    {
      location: "/attest/bundle/runtime-entry.js",
      content: { kind: "text", text: 'throw new Error("this bundle cannot boot");\n' },
    },
  ];
}

function spec(
  sessionId: string,
  files: readonly SessionFile[],
  overrides: Partial<SessionSpec> = {},
): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    // ADR-004 D4: passed through verbatim, and deliberately unreachable.
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files: [...files],
    ...overrides,
  };
}

describe.runIf(reason !== null)("shuru session adapter (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

if (reason === null) {
  describeSessionProviderContract(
    "shuru provider against attest-base (tier 1)",
    async () => {
      const provider = shuruProvider({});
      const files = greetFiles();
      const net = netFiles();
      return {
        provider,
        expectedCapabilities: {
          enforcesNetworkAllowlist: true,
          supportsRealBrowser: true,
          supportsSessionFixtures: true,
          supportsExecutorPackages: true,
        },
        secrets: {
          supported: false,
          reason:
            "Shuru's `--secret NAME=ENV@HOSTS` places a per-run PLACEHOLDER in the guest and substitutes the real credential in its own egress proxy, so the value the session sees is not the host's value — the two AC-25 cells assert on a value the guest holds, which is a host-process-substrate expectation. The channel itself is covered by contract-boundaries.tier1.test.ts, which asserts the guest never holds the credential",
        },
        network: {
          supported: true,
          makeSpec: (sessionId, allowHosts) =>
            spec(sessionId, net, { allowHosts: [...allowHosts] }),
          probe: { surface: "web", module: "net", verb: "fetchUrl" },
          allowedHost: ALLOWED_HOST,
          allowedUrl: ALLOWED_URL,
          deniedUrl: DENIED_URL,
          hostCanReach,
        },
        makeSpec: (sessionId, overrides) => spec(sessionId, files, overrides),
        async dispose() {
          // Sessions are torn down by the shared suite; temp dirs in afterAll.
        },
      };
    },
    VM_CASE_TIMEOUT_MS,
  );

  describeResolvedFileListFreshness(
    "shuru provider against attest-base (tier 1)",
    async () => {
      const second = { prefix: "shout:", greeting: "howdy" };
      return {
        provider: shuruProvider({}),
        first: {
          files: contractBundleFiles(freshDir("shuru-fresh-a-"), freshDir("shuru-fresh-src-a-")),
          greeting: expectedGreeting("Ada"),
        },
        second: {
          files: contractBundleFiles(
            freshDir("shuru-fresh-b-"),
            freshDir("shuru-fresh-src-b-"),
            second,
          ),
          greeting: expectedGreeting("Ada", second),
        },
        makeSpec: (sessionId, files) => spec(sessionId, files),
        async dispose() {
          // Sessions are torn down by the shared suite; temp dirs in afterAll.
        },
      };
    },
    VM_CASE_TIMEOUT_MS,
  );

  // Two members of one gang boot two real microVMs concurrently, so
  // all-or-nothing admission is decided under real provision latency.
  describeOrchestratorContract(
    "shuru provider against attest-base (tier 1)",
    async () => ({
      provider: shuruProvider({}),
      files: contractBundleFiles(freshDir("shuru-orch-bundle-"), freshDir("shuru-orch-src-")),
      // ADR-004 D4: verbatim, and deliberately unreachable.
      baseUrl: "http://sut.invalid:3000",
      expectedGreeting,
      provisionFault: {
        files: unbootableBundleFiles(),
        reason: /exited .* before its daemon answered/,
      },
      async dispose() {
        // Sessions are torn down by the cells themselves; temp dirs in afterAll.
      },
    }),
    VM_CASE_TIMEOUT_MS,
  );
}

describe.skipIf(reason !== null)("the attest-base image itself (tier 1)", () => {
  it(
    "stampsTheSameBaseRevisionInsideTheImageThatTheHostComputes",
    () => {
      // The revision is computed by a POSIX shell inside the VM at build time and
      // by Node on the host at check time; the two must agree on the real image.
      const release = parseBaseRelease(
        shuruCli(["run", "--from", CHECKPOINT, "--", "cat", "/etc/attest/base-release"]),
      );
      expect(release?.ATTEST_BASE_REVISION).toBe(ATTEST_BASE_REVISION);
      expect(release?.ATTEST_BASE_REVISION).toBe(
        computeAttestBaseRevision(join(repoRoot, "scripts/attest-base")),
      );
    },
    VM_CASE_TIMEOUT_MS,
  );
});
