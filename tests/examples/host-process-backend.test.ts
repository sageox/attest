import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  HOST_PROCESS_NO_ISOLATION_CODE,
  hostProcessProvider,
} from "../../examples/host-process-backend/host-process-backend.js";
import type { SessionFile, SessionSpec } from "../../src/index.js";
import {
  type ContractBundleShape,
  contractBundleFiles,
  expectedGreeting,
} from "../runtime/contract-bundle.js";
import {
  describeOrchestratorContract,
  describeResolvedFileListFreshness,
  describeSessionProviderContract,
} from "../runtime/provider-contract.js";

const SECRET = "HOST-CONTRACT-SECRET-not-a-real-credential-5647382910";

const tmpDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function contractFiles(shape: ContractBundleShape = {}): SessionFile[] {
  return contractBundleFiles(freshDir("attest-host-"), freshDir("attest-host-src-"), shape);
}
const provider = (artifactsRoot = freshDir("attest-host-artifacts-")) =>
  hostProcessProvider({ acknowledgeNoIsolation: true, artifactsRoot });
const spec = (sessionId: string, files: SessionFile[]): SessionSpec => ({
  sessionId,
  persona: "casey",
  baseUrl: "http://sut.example.com",
  allowHosts: [],
  files,
});

describeSessionProviderContract("host-process example backend", async () => {
  const files = contractFiles();
  // The adapter reads the host environment, as it does for a real project.
  const before = process.env.FIXTURE_API_KEY;
  process.env.FIXTURE_API_KEY = SECRET;
  return {
    provider: provider(),
    expectedCapabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    secrets: { supported: true, envName: "FIXTURE_API_KEY", value: SECRET },
    network: {
      supported: false,
      reason: "sessions run in the host process, where an executor's `fetch` is the host's",
    },
    makeSpec: (sessionId, overrides) => ({
      ...spec(sessionId, files),
      secretNames: ["FIXTURE_API_KEY"],
      ...overrides,
    }),
    async dispose() {
      if (before === undefined) Reflect.deleteProperty(process.env, "FIXTURE_API_KEY");
      else process.env.FIXTURE_API_KEY = before;
    },
  };
});

describeResolvedFileListFreshness("host-process example backend", async () => {
  const second = { prefix: "shout:", greeting: "howdy" };
  return {
    provider: provider(),
    first: { files: contractFiles(), greeting: expectedGreeting("Ada") },
    second: { files: contractFiles(second), greeting: expectedGreeting("Ada", second) },
    makeSpec: spec,
    async dispose() {},
  };
});

describeOrchestratorContract("host-process example backend", async () => ({
  provider: provider(),
  files: contractFiles(),
  baseUrl: "http://sut.example.com",
  expectedGreeting,
  provisionFault: { files: [], reason: /carries no bundle manifest\.json/ },
  async dispose() {},
}));

describe("the host-process example backend is an explicit, recorded opt-in", () => {
  it("refuses to be constructed without the acknowledgement", () => {
    for (const config of [{}, { acknowledgeNoIsolation: false }, undefined]) {
      expect(() => hostProcessProvider(config as never)).toThrow(/acknowledgeNoIsolation: true/);
    }
  });

  it("records that the session had no isolation, and removes its evidence at teardown", async () => {
    const artifactsRoot = freshDir("attest-host-teardown-");
    const session = await provider(artifactsRoot).provision({
      ...spec("sid-host-1", contractFiles()),
      runId: "run-host-1",
    });
    expect(session.diagnostics?.map((d) => [d.severity, d.code])).toEqual([
      ["info", HOST_PROCESS_NO_ISOLATION_CODE],
    ]);
    // Stands in for captured output: the daemon creates the directory lazily.
    const sessionDir = join(artifactsRoot, "run-host-1", "sid-host-1");
    mkdirSync(join(sessionDir, "subproc"), { recursive: true });
    writeFileSync(join(sessionDir, "subproc", "transcript.log"), "captured");
    await session.teardown();
    expect(existsSync(sessionDir)).toBe(false);
  });
});
