import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hostSessionProvider } from "../../../src/backends/host/index.js";
import type { SessionFile, SessionSpec } from "../../../src/index.js";
import { contractBundleFiles } from "../../runtime/contract-bundle.js";
import { describeSessionProviderContract } from "../../runtime/provider-contract.js";

const SECRET = "FAKE-HOST-SECRET-not-a-real-credential-5647382910";
const GREET = { surface: "web", module: "greet", verb: "greet" } as const;
const ENV_PROBE = { surface: "web", module: "greet", verb: "envProbe" } as const;

const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-host-test-"));
  tmpDirs.push(dir);
  return dir;
}
let files: SessionFile[];
beforeAll(() => {
  vi.stubEnv("FIXTURE_API_KEY", SECRET);
  files = contractBundleFiles(freshDir(), freshDir());
});
afterAll(() => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const spec = (sessionId: string, overrides: Partial<SessionSpec> = {}): SessionSpec => ({
  sessionId,
  persona: "casey",
  baseUrl: "http://sut.example.com",
  secretNames: ["FIXTURE_API_KEY"],
  allowHosts: [],
  files,
  ...overrides,
});

describeSessionProviderContract("sessions on this machine", async () => ({
  // The shared cells keep their sessions open until the end.
  provider: hostSessionProvider({ name: "test-device", maxSessions: 100 }),
  expectedCapabilities: {
    enforcesNetworkAllowlist: false,
    supportsRealBrowser: false,
    supportsExecutorPackages: true,
  },
  secrets: { supported: true, envName: "FIXTURE_API_KEY", value: SECRET },
  network: { supported: false, reason: "a session in this process has this machine's network" },
  makeSpec: spec,
  async dispose() {},
}));

describe("one device", () => {
  it("runs the next session only after the last one ended", async () => {
    const order: string[] = [];
    const provider = hostSessionProvider({
      name: "phone",
      prepare: async ({ sessionId }) => {
        order.push(`prepare ${sessionId}`);
        return { release: () => void order.push(`release ${sessionId}`) };
      },
    });
    const first = await provider.provision(spec("a"));
    const second = provider.provision(spec("b"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["prepare a"]);
    await first.teardown();
    await (await second).teardown();
    expect(order).toEqual(["prepare a", "release a", "prepare b", "release b"]);
  });

  it("refuses a scenario that needs two at once, instead of waiting forever", async () => {
    const provider = hostSessionProvider({ name: "phone" });
    const alice = await provider.provision(spec("alice", { scenarioInstanceId: "call" }));
    await expect(provider.provision(spec("bob", { scenarioInstanceId: "call" }))).rejects.toThrow(
      /needs at least 2 sessions at once, and "phone" runs 1/,
    );
    await alice.teardown();
    const retried = await provider.provision(spec("alice", { scenarioInstanceId: "call" }));
    await retried.teardown();
  });

  it("gives its place back when the device cannot be prepared", async () => {
    let boots = 0;
    const provider = hostSessionProvider({
      name: "phone",
      prepare: async () => {
        if (++boots === 1) throw new Error(`no phone for ${SECRET}`);
        return undefined;
      },
    });
    const failure = await provider.provision(spec("a")).catch((error: Error) => error.message);
    expect(failure).toBe("no phone for <redacted-secret>");
    await (await provider.provision(spec("b"))).teardown();
  });
});

describe("what prepare hands the session", () => {
  it("reaches the executors and the report, and is undone once", async () => {
    const release = vi.fn();
    let dir = "";
    const provider = hostSessionProvider({
      name: "phone",
      prepare: async (session) => {
        dir = session.dir;
        return {
          env: { DEVICE_ID: "phone-7" },
          diagnostics: [{ severity: "info", code: "phone.device", message: "ran on phone-7" }],
          release,
        };
      },
    });
    const session = await provider.provision(spec("a"));
    expect(session.diagnostics?.[0]?.message).toBe("ran on phone-7");
    const probe = await session.client.invoke(ENV_PROBE, { name: "DEVICE_ID" });
    expect(JSON.stringify(probe.data)).toContain("phone-7");
    await Promise.all([session.teardown(), session.teardown()]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(existsSync(dir)).toBe(false);
  });

  it("never carries an approved secret into the report", async () => {
    const provider = hostSessionProvider({
      name: "phone",
      prepare: async () => ({
        diagnostics: [
          {
            severity: "info",
            code: "phone.device",
            message: `paired with ${SECRET}`,
            detail: { pairing: [SECRET] },
          },
        ],
      }),
    });
    const session = await provider.provision(spec("a"));
    await session.teardown();
    expect(session.diagnostics?.[0]).toMatchObject({
      message: "paired with <redacted-secret>",
      detail: { pairing: ["<redacted-secret>"] },
    });
  });

  it("is undone when the session then fails to start", async () => {
    const release = vi.fn();
    const provider = hostSessionProvider({ name: "phone", prepare: async () => ({ release }) });
    await expect(provider.provision(spec("a", { files: [] }))).rejects.toThrow(/manifest\.json/);
    expect(release).toHaveBeenCalledTimes(1);
    const next = await provider.provision(spec("b"));
    expect((await next.client.invoke(GREET, { name: "Ada" })).data).toBeDefined();
    await next.teardown();
  });
});
