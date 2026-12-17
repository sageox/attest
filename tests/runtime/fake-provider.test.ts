import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type SessionFile, type SessionSpec, generateBundle } from "../../src/index.js";
// By source path: the fake provider is excluded from the package root and
// from the published build (ADR-004 decision 11).
import { createFakeSessionProvider } from "../../src/runtime/fake-provider.js";
import { resolveBundleSessionFiles } from "../../src/runtime/index.js";
import {
  type ContractBundleShape,
  contractBundleFiles,
  expectedGreeting,
} from "./contract-bundle.js";
import {
  describeOrchestratorContract,
  describeResolvedFileListFreshness,
  describeSessionProviderContract,
} from "./provider-contract.js";

const FAKE_SECRET = "FAKE-CONTRACT-SECRET-not-a-real-credential-1029384756";

const fixtureRoot = new URL("../fixtures/runtime-bundle-app/", import.meta.url);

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
  return contractBundleFiles(
    freshDir("attest-fake-provider-"),
    freshDir("attest-fake-provider-src-"),
    shape,
  );
}

describeSessionProviderContract("fake in-process provider over a generated bundle", async () => {
  const files = contractFiles();
  const artifactsRoot = freshDir("attest-fake-provider-artifacts-");
  // Injected rather than set on process.env so nothing leaks into sibling tests.
  const provider = createFakeSessionProvider({
    artifactsRoot,
    resolveSecret: (name) => (name === "FIXTURE_API_KEY" ? FAKE_SECRET : undefined),
  });
  return {
    provider,
    // This substrate is the host process, so it has no boundary to enforce an
    // allowlist on (ADR-004 D6).
    expectedCapabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    secrets: { supported: true, envName: "FIXTURE_API_KEY", value: FAKE_SECRET },
    network: {
      supported: false,
      reason:
        "this adapter runs executors in the host process, where an executor's `fetch` is the host's — it declares no enforcement, and the core refuses to hand it a non-empty allowlist",
    },
    makeSpec(sessionId: string, overrides?: Partial<SessionSpec>): SessionSpec {
      return {
        sessionId,
        persona: "casey",
        baseUrl: "http://sut.example.com",
        secretNames: ["FIXTURE_API_KEY"],
        allowHosts: [],
        files,
        ...overrides,
      };
    },
    async dispose() {
      // Temp dirs are removed in afterAll; the provider holds no other state.
    },
  };
});

describeResolvedFileListFreshness("fake in-process provider", async () => {
  const provider = createFakeSessionProvider({
    artifactsRoot: freshDir("attest-fake-freshness-artifacts-"),
  });
  const second = { prefix: "shout:", greeting: "howdy" };
  return {
    provider,
    first: { files: contractFiles(), greeting: expectedGreeting("Ada") },
    second: { files: contractFiles(second), greeting: expectedGreeting("Ada", second) },
    makeSpec: (sessionId, files) => ({
      sessionId,
      persona: "casey",
      baseUrl: "http://sut.example.com",
      allowHosts: [],
      files,
    }),
    async dispose() {
      // Temp dirs are removed in afterAll.
    },
  };
});

describeOrchestratorContract("fake in-process provider over a generated bundle", async () => {
  const artifactsRoot = freshDir("attest-fake-orch-");
  return {
    provider: createFakeSessionProvider({ artifactsRoot }),
    files: contractFiles(),
    baseUrl: "http://sut.example.com",
    expectedGreeting,
    provisionFault: {
      // In the host process a provisioning fault is an immediate throw: a
      // session with no resolved files has nothing to boot from.
      files: [],
      reason: /carries no bundle manifest\.json/,
    },
    async dispose() {
      // Temp dirs are removed in afterAll; the provider holds no other state.
    },
  };
});

// Substrate-independent, so not run on a real backend: a VM would re-prove it
// at the cost of a boot.
describe("the fake adapter masks what it resolved before its throw leaves it", () => {
  it("aBundleLoadThrowIsMaskedOfTheAdapterResolvedSecret", async () => {
    // The throw comes from a hand-authored runtime entry that quotes the fake
    // credential: code the adapter merely imports. The core passes only names
    // (ADR-004 D5), so only the adapter can mask the values it resolved.
    const files: SessionFile[] = [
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
        content: { kind: "text", text: `throw new Error("boot failed for ${FAKE_SECRET}");` },
      },
    ];
    const provider = createFakeSessionProvider({ resolveSecret: () => FAKE_SECRET });

    const failure = await provider
      .provision({
        sessionId: "redacted-fail",
        persona: "casey",
        baseUrl: "http://sut.example.com",
        secretNames: ["FIXTURE_API_KEY"],
        allowHosts: [],
        files,
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    const message = (failure as Error).message;
    expect(message).not.toContain(FAKE_SECRET);
    expect(message).toContain("<redacted-secret>");
    // V8 embeds the unmasked message in `stack`, so the frames are kept but
    // masked, and the raw error is not carried on `.cause`.
    const stack = (failure as Error).stack ?? "";
    expect(stack).not.toContain(FAKE_SECRET);
    expect(stack).toContain("<redacted-secret>");
  });

  // The rejection is forced through the injected scheduler, the one seam that
  // makes `client.dispose()` reject: the daemon swallows each executor and
  // resource close failure.
  it("teardownRejectionIsRedactedLikeProvisionAndInvoke", async () => {
    const provider = createFakeSessionProvider({
      artifactsRoot: freshDir("attest-fake-teardown-redaction-"),
      resolveSecret: () => FAKE_SECRET,
      scheduler: {
        schedule() {
          throw new Error(`teardown timer failed using token ${FAKE_SECRET}`);
        },
      },
    });
    const session = await provider.provision({
      sessionId: "redacted-teardown",
      persona: "casey",
      baseUrl: "http://sut.example.com",
      secretNames: ["FIXTURE_API_KEY"],
      allowHosts: [],
      files: contractFiles(),
    });

    const failure = await session.teardown().then(
      () => undefined,
      (e: unknown) => e,
    );

    // Guard against a vacuous pass: teardown must actually have rejected.
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).not.toContain(FAKE_SECRET);
    expect(message).toContain("<redacted-secret>");
    expect((failure as Error).stack ?? "").not.toContain(FAKE_SECRET);
  });
});

// A bundle whose web executor pins casey to a phone in `browser.devices`, with
// a per-device verb: the shape of a suite whose personas are all pinned, where
// the compiler expands nothing and the session spec carries no device.
describe("the fake provider resolves a pinned persona's device like the guest", () => {
  function pinnedFiles(): SessionFile[] {
    const bundleDir = freshDir("attest-fake-pinned-");
    generateBundle({
      bundleDir,
      acceptanceRoot: "acceptance",
      envAllowlist: [],
      networkAllowlist: [],
      drivers: [
        {
          surface: "web",
          module: "list",
          sourceUrl: new URL("../fixtures/driver-cases/device-verbs/list.ts", import.meta.url),
        },
      ],
      executors: [
        {
          id: "web",
          exportName: "createRuntimeWebStub",
          config: { browser: { devices: { casey: "phone" }, device: "desktop" } },
          evidence: {},
          sourceUrl: new URL(
            "../fixtures/runtime-bundle-app/executors/runtime-web-stub.ts",
            import.meta.url,
          ),
        },
      ],
    });
    return resolveBundleSessionFiles(bundleDir);
  }

  async function removePath(spec: Partial<SessionSpec>, persona: string) {
    const provider = createFakeSessionProvider({
      artifactsRoot: freshDir("attest-fake-pinned-art-"),
    });
    const session = await provider.provision({
      sessionId: `pinned-${persona}`,
      persona,
      baseUrl: "http://sut.example.com",
      allowHosts: [],
      files: pinnedFiles(),
      ...spec,
    });
    try {
      return await session.client.invoke({ surface: "web", module: "list", verb: "remove" });
    } finally {
      await session.teardown();
    }
  }

  it("usesThePinnedDeviceWhenTheSpecCarriesNone", async () => {
    const envelope = await removePath({}, "casey");
    expect(envelope.status).toBe("completed");
    expect(envelope.data).toEqual({ path: "sheet" });
  });

  it("theSpecsDeviceWinsOverThePin", async () => {
    const envelope = await removePath({ device: "desktop" }, "casey");
    expect(envelope.data).toEqual({ path: "menu" });
  });

  it("fallsBackToTheSessionWideDeviceForAnUnpinnedPersona", async () => {
    const envelope = await removePath({}, "drew");
    expect(envelope.data).toEqual({ path: "menu" });
  });
});
