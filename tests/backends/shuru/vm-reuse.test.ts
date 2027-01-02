import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ATTEST_BASE_REVISION } from "../../../src/backends/shuru/base-image.js";
import { resolveShuruConfig } from "../../../src/backends/shuru/config.js";
import {
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
} from "../../../src/backends/shuru/protocol.js";
import {
  type ShuruLauncher,
  releaseHostResources,
  shuruProviderWithLauncher,
  trackedSessionCount,
} from "../../../src/backends/shuru/provider.js";
import {
  SessionReuseVerdict,
  type WarmVm,
  WarmVmPool,
  reuseKeyFor,
} from "../../../src/backends/shuru/vm-reuse.js";
import type { InvokeOptions } from "../../../src/runtime/daemon.js";
import type { SessionSpec } from "../../../src/runtime/orchestrator/provider.js";
import type { SessionFile } from "../../../src/runtime/session-files.js";
import { SESSION_DESCRIPTOR, hostPathOf } from "./staged-mounts.js";

// Session reuse, host side: which sessions leave their VM to the
// pool and which VMs are killed instead. The substrate is replaced at the
// launcher seam by a loopback daemon that also plays the guest supervisor.

const GREET = { surface: "web", module: "greet", verb: "greet" } as const;
// Not a credential: the literal the isolation-attack app plants and greps for.
const CANARY = "LEAKCANARY-7f3a9c2e5b1d4f60";

const bootDescriptorSchema = z.looseObject({
  sessionId: z.string(),
  requestToken: z.string().regex(/^[0-9a-f]{64}$/),
  helloProof: z.string().regex(/^[0-9a-f]{64}$/),
  reuse: z.literal("vm").optional(),
});

const rearmRequestSchema = z.strictObject({
  sessionId: z.string(),
  env: z.record(z.string(), z.string()),
  scenarioName: z.string().optional(),
  requestToken: z.string().regex(/^[0-9a-f]{64}$/),
  helloProof: z.string().regex(/^[0-9a-f]{64}$/),
});

type FakeVm = EventEmitter & {
  exitCode: number | null;
  signalCode: string | null;
  kill(): boolean;
  /** The boot descriptor's `reuse` field, as the guest would read it. */
  bootReuse: string | undefined;
  rearms: z.infer<typeof rearmRequestSchema>[];
};

interface Guest {
  vms: FakeVm[];
  /** How many earlier VMs were still running at the moment each VM was launched. */
  aliveAtLaunch: number[];
  /** The status the supervisor answers `/rearm` with; 200 opens the session. */
  rearmStatus: number;
  /** The envelope status and private exports the next invokes answer with. */
  envelopeStatus: "completed" | "failed" | "timeout";
  privateExports?: Record<string, string>;
  cleanupDiagnostics: unknown[];
}

const servers: Server[] = [];
let stagingRoot = "";

beforeAll(() => {
  stagingRoot = mkdtempSync(join(tmpdir(), "shuru-vm-reuse-"));
});
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});
afterAll(() => {
  releaseHostResources();
  rmSync(stagingRoot, { recursive: true, force: true });
});

function newGuest(): Guest {
  return {
    vms: [],
    aliveAtLaunch: [],
    rearmStatus: 200,
    envelopeStatus: "completed",
    cleanupDiagnostics: [],
  };
}

function launcherFor(guest: Guest): ShuruLauncher {
  return {
    requireBinary: () => "/nonexistent/shuru",
    version: async () => "shuru 0.11.0-fake",
    launch: (_binary, args, options) => {
      guest.aliveAtLaunch.push(guest.vms.filter((earlier) => earlier.exitCode === null).length);
      const port = Number(String(args[args.indexOf("-p") + 1]).split(":")[0]);
      const boot = bootDescriptorSchema.parse(
        JSON.parse(readFileSync(hostPathOf(args, options.cwd, SESSION_DESCRIPTOR), "utf8")),
      );
      let session = {
        sessionId: boot.sessionId,
        requestToken: boot.requestToken,
        helloProof: boot.helloProof,
      };
      const vm = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as string | null,
        bootReuse: boot.reuse,
        rearms: [] as z.infer<typeof rearmRequestSchema>[],
        kill: () => {
          if (vm.exitCode === null) {
            server.close();
            vm.exitCode = 0;
            vm.emit("exit", 0, null);
          }
          return true;
        },
      }) satisfies FakeVm;
      const hello = () => ({
        protocolVersion: SESSION_PROTOCOL_VERSION,
        sessionId: session.sessionId,
        proof: session.helloProof,
        inventory: [{ ...GREET }],
        executorCount: 1,
        verbCount: 1,
        baseRelease: `ATTEST_BASE_REVISION=${ATTEST_BASE_REVISION}\n`,
      });
      const server = createServer((req, res) => {
        const path = (req.url ?? "").split("?")[0];
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          if (req.headers[SESSION_TOKEN_HEADER] !== session.requestToken) {
            return send(401, { error: "missing or wrong session token" });
          }
          if (path === "/hello") return send(200, hello());
          if (path === "/artifacts") return send(200, { artifacts: [] });
          if (path === "/prepare-for-collection") {
            return send(200, { diagnostics: guest.cleanupDiagnostics });
          }
          if (path === "/invoke") {
            return send(200, {
              envelope: {
                version: 1,
                status: guest.envelopeStatus,
                data: { greeting: "hi" },
                diagnostics: [],
                evidence: [],
                timing: { startedAt: new Date().toISOString(), durationMs: 1 },
              },
              ...(guest.privateExports !== undefined
                ? { privateExports: guest.privateExports }
                : {}),
            });
          }
          if (path === "/rearm") {
            if (boot.reuse !== "vm") return send(404, { error: "no route" });
            const next = rearmRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
            vm.rearms.push(next);
            if (guest.rearmStatus !== 200) return send(guest.rearmStatus, { error: "refused" });
            session = next;
            return send(200, hello());
          }
          if (path === "/shutdown") {
            send(200, {});
            setImmediate(() => vm.kill());
            return;
          }
          return send(404, { error: "no route" });
        });
      });
      server.listen(port, "127.0.0.1");
      servers.push(server);
      guest.vms.push(vm);
      return vm as unknown as ChildProcess;
    },
  };
}

function provider(guest: Guest, config: Record<string, unknown> = {}) {
  return shuruProviderWithLauncher(
    { stagingRoot, bootTimeoutMs: 15_000, ...config },
    launcherFor(guest),
  );
}

const BUNDLE_FILES: SessionFile[] = [
  { location: "/attest/bundle/manifest.json", content: { kind: "text", text: "{}\n" } },
];

function spec(sessionId: string, overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files: BUNDLE_FILES,
    ...overrides,
  };
}

/** One scenario's life as the orchestrator drives it. Returns the provisioning diagnostics' codes. */
async function runSession(
  adapter: ReturnType<typeof provider>,
  sessionId: string,
  options: {
    overrides?: Partial<SessionSpec>;
    invoke?: InvokeOptions;
    prepare?: boolean;
    outcome?: "passed" | "failed" | "skipped" | "unstated";
  } = {},
): Promise<string[]> {
  const session = await adapter.provision(spec(sessionId, options.overrides));
  await session.client.invoke({ ...GREET }, undefined, options.invoke);
  if (options.prepare !== false) await session.client.prepareForCollection();
  const outcome = options.outcome ?? "passed";
  await session.teardown(outcome === "unstated" ? undefined : outcome);
  return (session.diagnostics ?? []).map((d) => d.code);
}

const alive = (guest: Guest) => guest.vms.filter((vm) => vm.exitCode === null).length;

describe('with `sessionReuse: "off"`, every session boots and kills its own VM', () => {
  it("neverAsksTheGuestToSuperviseAndNeverRearms", async () => {
    const guest = newGuest();
    const adapter = provider(guest, { sessionReuse: "off" });
    await runSession(adapter, "off-1");
    const codes = await runSession(adapter, "off-2");

    expect(guest.vms).toHaveLength(2);
    expect(guest.vms.map((vm) => vm.bootReuse)).toEqual([undefined, undefined]);
    expect(guest.vms.flatMap((vm) => vm.rearms)).toEqual([]);
    expect(alive(guest)).toBe(0);
    expect(codes).not.toContain("attest.backend.shuru.vm-reused");
  });
});

describe("by default: which sessions share a VM", () => {
  it("opensTheNextCleanSessionInTheSameVmUnderFreshSecretsAndSaysSoInItsDiagnostics", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    const first = await runSession(adapter, "clean-1");
    const second = await runSession(adapter, "clean-2", {
      overrides: { env: { TIER: "pro" }, scenarioName: "Second" },
    });

    expect(guest.vms).toHaveLength(1);
    const [vm] = guest.vms as [FakeVm];
    expect(vm.bootReuse).toBe("vm");
    expect(vm.rearms).toHaveLength(1);
    expect(vm.rearms[0]).toMatchObject({
      sessionId: "clean-2",
      env: { TIER: "pro" },
      scenarioName: "Second",
    });
    expect(first).not.toContain("attest.backend.shuru.vm-reused");
    expect(second).toContain("attest.backend.shuru.vm-reused");
    // Parked again after the second session, and still in the interrupt sweep.
    expect(alive(guest)).toBe(1);
    expect(trackedSessionCount()).toBeGreaterThanOrEqual(1);
  });

  it("killsTheVmOfASessionThatReceivedAPrivateInput", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    await runSession(adapter, "private-in", { invoke: { privateInputs: [CANARY] } });
    expect(alive(guest)).toBe(0);

    await runSession(adapter, "after-private-in");
    expect(guest.vms).toHaveLength(2);
    expect(guest.vms.flatMap((vm) => vm.rearms)).toEqual([]);
  });

  it("killsTheVmOfASessionThatExportedAPrivateValue", async () => {
    const guest = newGuest();
    guest.privateExports = { handed: CANARY };
    const adapter = provider(guest);
    await runSession(adapter, "private-out", { invoke: { onPrivateExports: () => {} } });
    expect(alive(guest)).toBe(0);

    guest.privateExports = undefined;
    await runSession(adapter, "after-private-out");
    expect(guest.vms).toHaveLength(2);
    expect(guest.vms.flatMap((vm) => vm.rearms)).toEqual([]);
  });

  it("neverAsksForASupervisedGuestWhenTheSessionHasSecretNames", async () => {
    const guest = newGuest();
    const adapter = provider(guest, {
      secrets: { API_KEY: { env: "ATTEST_VM_REUSE_TEST_KEY", hosts: ["api.example.com"] } },
    });
    const withSecret = {
      overrides: { secretNames: ["API_KEY"], allowHosts: ["api.example.com"] },
    };
    await runSession(adapter, "secret-1", withSecret);
    await runSession(adapter, "secret-2", withSecret);

    expect(guest.vms.map((vm) => vm.bootReuse)).toEqual([undefined, undefined]);
    expect(guest.vms.flatMap((vm) => vm.rearms)).toEqual([]);
    expect(alive(guest)).toBe(0);
  });

  // A driver that throws comes back as a "failed" envelope, not as a rejected
  // request, and may have stopped halfway through changing the guest.
  it.each(["timeout", "failed"] as const)(
    "killsTheVmAfterAnInvocationThatEnds: %s",
    async (status) => {
      const guest = newGuest();
      guest.envelopeStatus = status;
      const adapter = provider(guest);
      await runSession(adapter, "not-completed");
      expect(alive(guest)).toBe(0);
    },
  );

  // Every invocation here completed: the failed check ran on the host, and
  // whatever state made it fail is still in the guest.
  it.each(["failed", "skipped", "unstated"] as const)(
    "killsTheVmOfAScenarioWhoseOutcomeIsNotPassed: %s",
    async (outcome) => {
      const guest = newGuest();
      await runSession(provider(guest), "not-passed", { outcome });
      expect(alive(guest)).toBe(0);
    },
  );

  it("bootsAnotherVmWhenTheMicrophoneFileWasRegeneratedAtTheSamePath", () => {
    const wav = join(stagingRoot, "speech.wav");
    const config = resolveShuruConfig({ fakeAudioCaptureFile: wav });
    writeFileSync(wav, "one");
    const before = reuseKeyFor(spec("a"), config);
    expect(reuseKeyFor(spec("b"), config)).toBe(before);
    writeFileSync(wav, "two");
    expect(reuseKeyFor(spec("c"), config)).not.toBe(before);
    rmSync(wav);
    expect(reuseKeyFor(spec("d"), config)).toBeUndefined();
  });

  it("neverSharesAVmBetweenSessionsWhoseHomeOrTempDirectoryDiffers", () => {
    const config = resolveShuruConfig({});
    const key = (env: Record<string, string>) => reuseKeyFor(spec("a", { env }), config);
    expect(key({ HOME: "/work/a" })).not.toBe(key({ HOME: "/work/b" }));
    expect(key({ TMPDIR: "/work/a" })).not.toBe(key({}));
    expect(key({ GREETING: "a" })).toBe(key({ GREETING: "b" }));
  });

  it("killsTheVmWhenSessionCleanupReportedAProblem", async () => {
    const guest = newGuest();
    guest.cleanupDiagnostics = [
      { severity: "error", code: "attest.session.cleanup-failed", message: "browser close failed" },
    ];
    const adapter = provider(guest);
    await runSession(adapter, "dirty-cleanup");
    expect(alive(guest)).toBe(0);
  });

  it("killsTheVmOfASessionTheGuestNeverDisposed", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    await runSession(adapter, "never-prepared", { prepare: false });
    expect(alive(guest)).toBe(0);
  });

  it("killsAVmWhoseGuestRefusesTheRearmAndBootsAFreshOne", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    await runSession(adapter, "refused-1");
    guest.rearmStatus = 409;
    const codes = await runSession(adapter, "refused-2");

    expect(guest.vms).toHaveLength(2);
    const [first, second] = guest.vms as [FakeVm, FakeVm];
    expect(first.rearms).toHaveLength(1);
    expect(first.exitCode).toBe(0);
    expect(second.rearms).toEqual([]);
    expect(codes).not.toContain("attest.backend.shuru.vm-reused");
  });

  it("doesNotShareAVmAcrossDifferentFilesPersonaOrNetworkPosture", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    await runSession(adapter, "key-base");
    await runSession(adapter, "key-files", {
      overrides: {
        files: [
          { location: "/attest/bundle/manifest.json", content: { kind: "text", text: "{ }\n" } },
        ],
      },
    });
    await runSession(adapter, "key-persona", { overrides: { persona: "admin" } });
    await runSession(adapter, "key-hosts", { overrides: { allowHosts: ["api.example.com"] } });

    expect(guest.vms).toHaveLength(4);
    expect(guest.vms.flatMap((vm) => vm.rearms)).toEqual([]);
  });
});

describe("by default: idle VMs never add to what the run would hold without it", () => {
  it("evictsAnIdleVmOfAnotherKeyAndSeesItGoneBeforeBootingAFreshOne", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    // Serial run: without reuse it holds one VM at a time, whatever the key.
    await runSession(adapter, "bound-a");
    await runSession(adapter, "bound-b", { overrides: { persona: "admin" } });
    await runSession(adapter, "bound-c", { overrides: { persona: "auditor" } });

    expect(guest.vms).toHaveLength(3);
    expect(guest.aliveAtLaunch).toEqual([0, 0, 0]);
    expect(alive(guest)).toBe(1);
  });

  it("keepsIdlePlusLiveWithinTheMostSessionsEverLiveAtOnce", async () => {
    const guest = newGuest();
    const adapter = provider(guest);
    // Two at once: without reuse the run peaks at two VMs.
    await Promise.all([runSession(adapter, "pair-1"), runSession(adapter, "pair-2")]);
    expect(alive(guest)).toBe(2);

    const other = { overrides: { persona: "admin" } };
    await Promise.all([runSession(adapter, "pair-3", other), runSession(adapter, "pair-4", other)]);
    // Each launch found at most one other VM running: never a third.
    expect(Math.max(...guest.aliveAtLaunch)).toBeLessThanOrEqual(1);
    expect(alive(guest)).toBe(2);
  });
});

function fakeWarmVm(): WarmVm & { killed: boolean; released: boolean } {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: () => {
      child.exitCode = 0;
      vm.killed = true;
      child.emit("exit", 0, null);
      return true;
    },
  });
  const vm = {
    child: child as unknown as ChildProcess,
    // Nothing listens: the graceful shutdown request fails fast and the kill follows.
    baseUrl: "http://127.0.0.1:1",
    requestToken: "0".repeat(64),
    substrateVersion: "shuru 0.11.0-fake",
    killed: false,
    released: false,
    release: () => {
      vm.released = true;
    },
  };
  return vm;
}

async function preparedVerdict(pool: WarmVmPool, vm: WarmVm): Promise<SessionReuseVerdict> {
  const verdict = new SessionReuseVerdict(pool, "key", vm);
  verdict.collectionPrepared(Promise.resolve({ diagnostics: [] }));
  await Promise.resolve();
  return verdict;
}

describe("the reuse verdict does not depend on invokes running one at a time", () => {
  it("keepsATimeoutThatSettledWhileAnEarlierInvokeWasStillRunning", async () => {
    const pool = new WarmVmPool();
    const verdict = await preparedVerdict(pool, fakeWarmVm());
    const first = verdict.invokeStarted(undefined);
    const second = verdict.invokeStarted(undefined);
    second("timeout", false);
    first("completed", false);

    expect(verdict.park()).toBe(false);
    expect(pool.idleCount()).toBe(0);
  });

  it("keepsAPrivateExportThatSettledWhileAnEarlierInvokeWasStillRunning", async () => {
    const pool = new WarmVmPool();
    const verdict = await preparedVerdict(pool, fakeWarmVm());
    const first = verdict.invokeStarted(undefined);
    const second = verdict.invokeStarted(undefined);
    second("completed", true);
    first("completed", false);

    expect(verdict.park()).toBe(false);
  });

  it("refusesToParkWhileAnInvokeHasNotReturnedAndParksOnceAllReturnedClean", async () => {
    const pool = new WarmVmPool();
    const vm = fakeWarmVm();
    const verdict = await preparedVerdict(pool, vm);
    const first = verdict.invokeStarted(undefined);
    const second = verdict.invokeStarted(undefined);
    first("completed", false);
    expect(verdict.park()).toBe(false);

    second("completed", false);
    // Settling twice must not free a slot that a third invoke holds.
    second("completed", false);
    expect(verdict.park()).toBe(true);
    expect(pool.idleCount()).toBe(1);
    await pool.drain();
    expect(vm.killed).toBe(true);
  });
});

describe("an idle VM does not outlive its time limit", () => {
  it("aParkedVmDoesNotHoldTheProcessOpen_neitherItsProcessNorItsOutputPipes", async () => {
    // A real child with piped output, as `shuru run` has: a fake one has no
    // pipes, and it was the pipes that kept a finished run alive until the
    // idle limit.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", () => undefined);
    const gone = new Promise((resolve) => child.once("exit", resolve));
    const holding = () =>
      process.getActiveResourcesInfo().filter((kind) => /^(ProcessWrap|PipeWrap)$/.test(kind))
        .length;
    try {
      const running = holding();
      const pool = new WarmVmPool();
      pool.park("key", {
        child,
        baseUrl: "http://127.0.0.1:9",
        requestToken: "unused",
        substrateVersion: undefined,
        release: () => undefined,
      });
      expect(running - holding()).toBe(3);
      await pool.drain();
      expect(pool.idleCount()).toBe(0);
    } finally {
      child.kill("SIGKILL");
      await gone;
    }
  });

  it("shutsDownAndReleasesAVmNoSessionClaimedWithinTheLimit", async () => {
    const pool = new WarmVmPool(40);
    const vm = fakeWarmVm();
    pool.park("key", vm);
    expect(pool.idleCount()).toBe(1);

    for (let i = 0; i < 100 && !vm.released; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pool.idleCount()).toBe(0);
    expect(vm.killed).toBe(true);
    expect(vm.released).toBe(true);
  });
});

describe("a VM that is stopping still counts against the VM limit", () => {
  /** Ignores the kill until told to exit, as a loaded host makes a real VM do. */
  function slowVm() {
    const vm = fakeWarmVm();
    const child = vm.child as unknown as EventEmitter & { exitCode: number | null };
    (child as unknown as { kill: () => boolean }).kill = () => true;
    return Object.assign(vm, {
      exit: () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      },
    });
  }
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it("holdsAFreshBootUntilAnIdleVmThatTimedOutIsReallyGone", async () => {
    const pool = new WarmVmPool(20);
    const first = pool.admit();
    const vm = slowVm();
    pool.park("key", vm);
    first();
    await until(() => pool.idleCount() === 0);

    pool.admit();
    let booted = false;
    const boot = pool.makeRoomForBoot().then(() => {
      booted = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(booted).toBe(false);
    vm.exit();
    await boot;
    expect(vm.released).toBe(true);
  });

  it("refusesToBootBesideAVmThatCannotBeKilled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pool = new WarmVmPool();
      pool.admit();
      const outcome = pool.discard(slowVm()).then(
        () => "booted",
        (err: Error) => err.message,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcome).toMatch(/could not be killed/);
    } finally {
      vi.useRealTimers();
    }
  });
});
