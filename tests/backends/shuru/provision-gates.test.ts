import { type ChildProcess, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type Server, type ServerResponse, createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ATTEST_BASE_REVISION } from "../../../src/backends/shuru/base-image.js";
import {
  GUEST_FAKE_AUDIO_CAPTURE_PATH,
  GUEST_FIXTURES_DIR,
} from "../../../src/backends/shuru/config.js";
import { requireKvmAccess } from "../../../src/backends/shuru/preflight.js";
import {
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
  screencastFrameEvent,
} from "../../../src/backends/shuru/protocol.js";
import {
  type ShuruLauncher,
  checkpointProbe,
  releaseHostResources,
  shuruProviderWithLauncher,
  sweepLiveVms,
  trackedSessionCount,
  versionProbe,
} from "../../../src/backends/shuru/provider.js";
import { stagingBaseFor } from "../../../src/backends/shuru/staging.js";
import {
  MAX_ARTIFACT_BYTES,
  MAX_DAEMON_JSON_BYTES,
} from "../../../src/backends/shuru/transport.js";
import { parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import { Orchestrator, runPlans } from "../../../src/runtime/index.js";
import {
  type SessionSpec,
  isRetryableBootFailure,
} from "../../../src/runtime/orchestrator/provider.js";
import type { SessionFile } from "../../../src/runtime/session-files.js";
import { must } from "../../helpers/must.js";
import { SESSION_DESCRIPTOR, hostPathOf, runtimeDirsOf, stagedRun } from "./staged-mounts.js";
import { syntheticWavBytesShaped, writeSyntheticWav } from "./synthetic-wav.js";

/**
 * The tier-1 suite boots the current `attest-base`, so it only walks the fresh,
 * well-formed path. Here the substrate is replaced at its one seam
 * ({@link ShuruLauncher}) with a loopback HTTP daemon, and everything above the
 * seam is the real adapter.
 */

const GREET = { surface: "web", module: "greet", verb: "greet" } as const;

function freshHello(sessionId: string): Record<string, unknown> {
  return {
    protocolVersion: SESSION_PROTOCOL_VERSION,
    sessionId,
    inventory: [{ ...GREET }],
    executorCount: 1,
    verbCount: 1,
    baseRelease: `ATTEST_BASE_REVISION=${ATTEST_BASE_REVISION}\n`,
  };
}

function envelope(): Record<string, unknown> {
  return {
    version: 1,
    status: "completed",
    data: { greeting: "hi" },
    diagnostics: [],
    evidence: [],
    timing: { startedAt: new Date().toISOString(), durationMs: 1 },
  };
}

interface FakeDaemon {
  respond?: (path: string, res: ServerResponse) => boolean;
  unauthenticated?: string[];
  hello?: unknown;
  helloFor?: (sessionId: string) => unknown;
  artifacts?: unknown;
  holdArtifacts?: (release: () => void) => boolean;
  onPrepare?: () => void;
  /** Sees each boot descriptor the guest daemon would read. */
  onDescriptor?: (descriptor: z.infer<typeof descriptorSchema>) => void;
  invoke?: { status: number; body: unknown };
  /** A returned reply wins over `invoke`. */
  onInvoke?: (payload: unknown) => { status: number; body: unknown } | undefined;
  killThrows?: string;
  /** Withholds the handshake until this returns true; the daemon answers 503
   *  meanwhile, as a booting guest does, so the adapter's real poll loop runs. */
  helloReady?: () => boolean;
  launched?: FakeChild[];
  onLaunch?: (child: FakeChild) => void;
  /** Absent models a launcher that cannot tell (the probe is optional on the seam). */
  checkpointExists?: boolean;
  /** The real probe over a scripted listing, in place of the fixed answer above. */
  checkpointProbe?: ShuruLauncher["checkpointExists"];
  missingCheckpointGraceMs?: number;
  /** Absent models a launcher that boots nothing and so checks no host. */
  requireHost?: ShuruLauncher["requireHost"];
  argv?: string[][];
}

type FakeChild = EventEmitter & {
  exitCode: number | null;
  signalCode: string | null;
  kill(): boolean;
};

const cleanups: (() => void)[] = [];

// Shared across tests that do not assert on run-root isolation or tear down
// host resources: `stageSession` caches the staged lean/browser runtime
// closures per staging root, avoiding ~100 redundant node_modules copies.
let sharedStagingRoot = "";

beforeAll(() => {
  sharedStagingRoot = mkdtempSync(join(tmpdir(), "shuru-gate-shared-"));
});

afterAll(() => {
  releaseHostResources();
  rmSync(sharedStagingRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/**
 * Resolved through `stagingBaseFor`: the adapter stages inside an
 * `attest-shuru/` segment it owns, and the configured root may hold the
 * operator's own directories.
 */
function sessionStagingDirs(stagingRoot: string): string[] {
  const base = stagingBaseFor(stagingRoot);
  if (!existsSync(base)) return [];
  return (
    readdirSync(base, { withFileTypes: true })
      // Published runtimes outlive a session by design; they are not its tree.
      .filter((entry) => entry.isDirectory() && entry.name !== "runtime-cache")
      .flatMap((run) => {
        const sessions = join(base, run.name, "sessions");
        return existsSync(sessions)
          ? readdirSync(sessions).map((name) => join(run.name, "sessions", name))
          : [run.name];
      })
  );
}

function tempDirWithAFile(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, "placeholder.txt"), "x");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Carries the moment of the first launch, so cases that act during the
 * provision window wait on it instead of polling a wall-clock deadline.
 */
function launchLog(): {
  launched: FakeChild[];
  onLaunch: (child: FakeChild) => void;
  firstLaunch: Promise<FakeChild>;
} {
  const launched: FakeChild[] = [];
  let announce: (child: FakeChild) => void = () => {};
  const firstLaunch = new Promise<FakeChild>((resolve) => {
    announce = resolve;
  });
  return { launched, onLaunch: (child) => announce(child), firstLaunch };
}

/** `.strict()` so a field the adapter starts writing must be declared here first. */
const descriptorSchema = z
  .object({
    protocolVersion: z.number(),
    sessionId: z.string().min(1),
    port: z.number(),
    bundleDir: z.string().min(1),
    artifactsDir: z.string().min(1),
    env: z.record(z.string(), z.string()),
    secretNames: z.array(z.string()),
    baseUrl: z.string().optional(),
    persona: z.string().optional(),
    device: z.enum(["desktop", "phone"]).optional(),
    scenarioName: z.string().optional(),
    browser: z.strictObject({ mode: z.enum(["real", "render"]) }).optional(),
    perInvocationTimeoutMs: z.number().optional(),
    diagnosticsEnabled: z.boolean().optional(),
    requestToken: z.string().regex(/^[0-9a-f]{64}$/),
    helloProof: z.string().regex(/^[0-9a-f]{64}$/),
    reuse: z.literal("vm").optional(),
  })
  .strict();

/**
 * The port is read out of the argv the adapter built, so a launch that stopped
 * forwarding a port fails these tests.
 */
function fakeLauncher(daemon: FakeDaemon): ShuruLauncher {
  return {
    requireBinary: () => "/nonexistent/shuru",
    ...(daemon.requireHost !== undefined ? { requireHost: daemon.requireHost } : {}),
    version: async () => "shuru 0.11.0-fake",
    ...(daemon.checkpointProbe !== undefined ? { checkpointExists: daemon.checkpointProbe } : {}),
    ...(daemon.missingCheckpointGraceMs !== undefined
      ? { missingCheckpointGraceMs: daemon.missingCheckpointGraceMs }
      : {}),
    ...(daemon.checkpointExists !== undefined
      ? {
          checkpointExists: async () =>
            daemon.checkpointExists ? { exists: true } : { exists: false, listed: ["other-layer"] },
        }
      : {}),
    launch: (_binary, args, options) => {
      daemon.argv?.push([...args]);
      const forward = args[args.indexOf("-p") + 1];
      const port = Number(String(forward).split(":")[0]);
      const child = new EventEmitter() as FakeChild;
      child.exitCode = null;
      child.signalCode = null;
      // Read lazily: the adapter writes the descriptor before it spawns, and
      // a case that never reaches a request must not depend on it.
      const descriptor = () =>
        descriptorSchema.safeParse(
          JSON.parse(readFileSync(hostPathOf(args, options.cwd, SESSION_DESCRIPTOR), "utf8")),
        );
      const server: Server = createServer((req, res) => {
        const path = (req.url ?? "").split("?")[0];
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        // Parsed, and answered rather than thrown: a throw in this handler
        // destroys the socket, and the adapter then reports a connection reset
        // that hides the malformed descriptor.
        const staged = descriptor();
        if (!staged.success) {
          return send(500, { error: `malformed boot descriptor: ${staged.error.message}` });
        }
        daemon.onDescriptor?.(staged.data);
        if (req.headers[SESSION_TOKEN_HEADER] !== staged.data.requestToken) {
          daemon.unauthenticated?.push(path ?? "");
          return send(401, { error: "missing or wrong session token" });
        }
        if (daemon.respond?.(path ?? "", res)) return;
        if (path === "/hello" && daemon.helloReady?.() === false) {
          return send(503, { error: "still booting" });
        }
        if (path === "/hello") {
          const proved = (h: unknown) =>
            h !== null && typeof h === "object" && !Array.isArray(h)
              ? { proof: staged.data.helloProof, ...h }
              : h;
          if (daemon.helloFor === undefined) return send(200, proved(daemon.hello));
          return send(200, proved(daemon.helloFor(staged.data.sessionId)));
        }
        if (path === "/artifacts") {
          const release = () => send(200, daemon.artifacts ?? { artifacts: [] });
          if (!daemon.holdArtifacts?.(release)) release();
          return;
        }
        if (path === "/prepare-for-collection") {
          daemon.onPrepare?.();
          return send(200, { diagnostics: [] });
        }
        if (path === "/invoke") {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            const reply = daemon.onInvoke?.(payload) ??
              daemon.invoke ?? { status: 200, body: { envelope: envelope() } };
            send(reply.status, reply.body);
          });
          return;
        }
        if (path === "/shutdown") {
          send(200, {});
          // The adapter waits for the daemon's exit before killing the VM, so the
          // stand-in exits too. In the unreapable case the delay only lets the
          // adapter reach its wait first; its shutdown grace timer gives the same
          // outcome if it loses that race.
          setImmediate(() => {
            if (daemon.killThrows === undefined) exit();
            else setTimeout(() => child.emit("exit", null, null), 25);
          });
          return;
        }
        return send(404, { error: "no route" });
      });
      server.listen(port, "127.0.0.1");
      cleanups.push(() => server.close());

      function exit(): void {
        if (child.exitCode !== null) return;
        server.close();
        child.exitCode = 0;
        child.emit("exit", 0, null);
      }

      let killsLeftToFail = daemon.killThrows === undefined ? 0 : 1;
      child.kill = () => {
        // One-shot: the interrupt sweep must still be able to reap the session
        // after the teardown under test has failed.
        if (killsLeftToFail-- > 0) throw new Error(daemon.killThrows);
        exit();
        return true;
      };
      daemon.launched?.push(child);
      daemon.onLaunch?.(child);
      return child as unknown as ChildProcess;
    },
  };
}

function provider(daemon: FakeDaemon, config: Record<string, unknown> = {}) {
  // The internal seam is a separate factory, not a second parameter of the
  // published `shuruProvider`: an optional parameter is reachable by any
  // consumer who can write an object literal, whatever the exported types say.
  return shuruProviderWithLauncher(
    {
      stagingRoot: sharedStagingRoot,
      // Every failure below is immediate; the ceiling only bounds a wedged case.
      bootTimeoutMs: 15_000,
      ...config,
    },
    fakeLauncher(daemon),
  );
}

/** The content is irrelevant here, but the adapter reads the bundle's session
 *  location off this list to tell the guest where to boot from. */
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

describe("the base-image staleness gate, as WIRED into provisioning", () => {
  it("refusesToProvisionASessionWhoseImageReportsASupersededBaseRevision", async () => {
    const hello = { ...freshHello("gate-stale"), baseRelease: "ATTEST_BASE_REVISION=deadbeef\n" };
    await expect(provider({ hello }).provision(spec("gate-stale"))).rejects.toThrow(
      /Refusing to run: session checkpoint "attest-base" is not built on the attest-base this Attest ships/,
    );
  });

  it("namesBothRevisionsAndTheRebuildCommandsInTheRefusal", async () => {
    const hello = {
      ...freshHello("gate-stale-detail"),
      baseRelease: "ATTEST_BASE_REVISION=dead\n",
    };
    const failure = await provider({ hello }, { checkpoint: "my-app" })
      .provision(spec("gate-stale-detail"))
      .catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("revision dead");
    expect(message).toContain(ATTEST_BASE_REVISION);
    expect(message).toContain("scripts/attest-base/build.sh --force");
    expect(message).toContain("shuru checkpoint create my-app --from attest-base");
  });

  it("refusesAnImageCarryingNoAttestBaseProvenanceAtAll", async () => {
    const hello = { ...freshHello("gate-no-provenance"), baseRelease: null };
    await expect(provider({ hello }).provision(spec("gate-no-provenance"))).rejects.toThrow(
      /carries no \/etc\/attest\/base-release/,
    );
  });

  it("provisionsWhenTheImageReportsTheRevisionThisBuildShips", async () => {
    const session = await provider({ hello: freshHello("gate-fresh") }).provision(
      spec("gate-fresh"),
    );
    expect(session.client.health()).toMatchObject({ sessionId: "gate-fresh", status: "ok" });
    await session.teardown();
  });

  it("skipsTheGateOnlyWhenTheUserExplicitlyDisabledIt", async () => {
    const hello = { ...freshHello("gate-off"), baseRelease: "ATTEST_BASE_REVISION=deadbeef\n" };
    const session = await provider({ hello }, { requireCurrentBaseImage: false }).provision(
      spec("gate-off"),
    );
    expect(session.client.health().status).toBe("ok");
    await session.teardown();
  });
});

describe("the provisioned session carries the image's base REVISION", () => {
  it("stampsTheRevisionValueOnly_notTheWholeBaseReleaseBlob", async () => {
    const hello = {
      ...freshHello("gate-base-release"),
      baseRelease: [
        "ATTEST_BASE_CHECKPOINT=attest-base",
        `ATTEST_BASE_REVISION=${ATTEST_BASE_REVISION}`,
        "ATTEST_BASE_NODE_VERSION=22.11.0",
        "",
      ].join("\n"),
    };
    const session = await provider({ hello }).provision(spec("gate-base-release"));
    expect(session.baseRelease).toBe(ATTEST_BASE_REVISION);
    await session.teardown();
  });

  it("recordsNullWhenTheImageCarriesNoRevisionStamp_ratherThanAnEmptyOrPartialValue", async () => {
    const hello = {
      ...freshHello("gate-base-release-unstamped"),
      baseRelease: "ATTEST_BASE_CHECKPOINT=attest-base\n",
    };
    const session = await provider({ hello }, { requireCurrentBaseImage: false }).provision(
      spec("gate-base-release-unstamped"),
    );
    expect(session.baseRelease).toBeNull();
    await session.teardown();
  });
});

describe("the boot descriptor, as WIRED into provisioning", () => {
  it("namesThePersonaSoTheGuestCanPickItsDeviceProfile", async () => {
    const seen: (string | undefined)[] = [];
    const session = await provider({
      helloFor: (sid) => freshHello(sid),
      onDescriptor: (d) => seen.push(d.persona),
    }).provision(spec("gate-persona", { persona: "riley" }));
    await session.teardown();
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["riley"]));
  });
});

describe("the boot descriptor carries the scenario instance's device", () => {
  it("namesTheDeviceAndScenarioSoTheGuestPicksItsProfileAndNamesNoPathErrors", async () => {
    const seen: { device?: string; scenarioName?: string }[] = [];
    const session = await provider({
      helloFor: (sid) => freshHello(sid),
      onDescriptor: (d) =>
        seen.push({
          ...(d.device !== undefined ? { device: d.device } : {}),
          ...(d.scenarioName !== undefined ? { scenarioName: d.scenarioName } : {}),
        }),
    }).provision(
      spec("gate-device", { persona: "riley", device: "phone", scenarioName: "Delete the list" }),
    );
    await session.teardown();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((d) => d.device === "phone" && d.scenarioName === "Delete the list")).toBe(
      true,
    );
  });

  it("omitsTheKeysForASessionWithoutADevice", async () => {
    const seen: string[][] = [];
    const session = await provider({
      helloFor: (sid) => freshHello(sid),
      onDescriptor: (d) => seen.push(Object.keys(d).filter((k) => k === "device")),
    }).provision(spec("gate-no-device", { persona: "riley" }));
    await session.teardown();
    expect(seen.every((keys) => keys.length === 0)).toBe(true);
  });
});

describe("the loopback-SUT refusal, as WIRED into provisioning", () => {
  it("refusesARealModeLoopbackBaseUrlBeforeAnythingIsStagedOrSpawned", async () => {
    const stagingRoot = tempDirWithAFile("shuru-gate-loopback-");
    const launched: FakeChild[] = [];
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid), launched };
    const failure = await provider(daemon, { stagingRoot })
      .provision(
        spec("gate-loopback", { baseUrl: "http://localhost:3000", browser: { mode: "real" } }),
      )
      .catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("localhost is the VM itself");
    expect((failure as Error).message).toContain("ipconfig getifaddr en0");
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("provisionsTheSameLoopbackBaseUrlWhenNoBrowserWasRequested", async () => {
    const session = await provider({ helloFor: (sid) => freshHello(sid) }).provision(
      spec("gate-loopback-sim", { baseUrl: "http://localhost:3000" }),
    );
    expect(session.client.health().status).toBe("ok");
    await session.teardown();
  });
});

describe("the secret-bound-baseUrl refusal, as WIRED into provisioning", () => {
  const KEY_ENV = "ATTEST_TEST_BOUND_BASE_URL_KEY";
  const config = { secrets: { APP_TOKEN: { env: KEY_ENV, hosts: ["*.app.invalid"] } } };
  const overrides = {
    baseUrl: "https://shop.app.invalid/",
    secretNames: ["APP_TOKEN"],
    allowHosts: ["shop.app.invalid"],
  };

  it("refusesARealModeBaseUrlOnABoundHostBeforeAnythingIsStagedOrSpawned", async () => {
    vi.stubEnv(KEY_ENV, "synthetic-bound-base-url-value");
    const stagingRoot = tempDirWithAFile("shuru-gate-bound-base-url-");
    const launched: FakeChild[] = [];
    const failure = await provider(
      { helloFor: (sid) => freshHello(sid), launched },
      { ...config, stagingRoot },
    )
      .provision(spec("gate-bound-base-url", { ...overrides, browser: { mode: "real" } }))
      .catch((err: Error) => err);
    vi.unstubAllEnvs();
    // The adapter boundary rebuilds every throw as a plain Error, so only the
    // message is asserted here.
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('secret "APP_TOKEN" is bound to (*.app.invalid)');
    expect((failure as Error).message).toContain("cannot use a bound secret");
    expect((failure as Error).message).not.toContain("synthetic-bound-base-url-value");
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("provisionsTheSameBaseUrlWhenNoBrowserWasRequested", async () => {
    vi.stubEnv(KEY_ENV, "synthetic-bound-base-url-value");
    const session = await provider({ helloFor: (sid) => freshHello(sid) }, config).provision(
      spec("gate-bound-base-url-sim", overrides),
    );
    vi.unstubAllEnvs();
    expect(session.client.health().status).toBe("ok");
    await session.teardown();
  });
});

describe("first-run failure paths are refused with their remedy, not a VM-side symptom", () => {
  const KEY_ENV = "ATTEST_TEST_UNSET_MODEL_KEY";
  const keyed = {
    secrets: { MODEL_KEY: { env: KEY_ENV, hosts: ["api.model.invalid"] } },
  };
  const keyedSpec = (sid: string) =>
    spec(sid, {
      browser: { mode: "real" },
      secretNames: ["MODEL_KEY"],
      allowHosts: ["api.model.invalid"],
    });

  it("refusesARealModeSessionWhoseBoundSecretIsUnsetOnTheHost_namingTheVariableBeforeAnySpawn", async () => {
    vi.stubEnv(KEY_ENV, undefined as unknown as string);
    const stagingRoot = tempDirWithAFile("shuru-gate-unset-key-");
    const launched: FakeChild[] = [];
    const failure = await provider(
      { helloFor: (sid) => freshHello(sid), launched },
      {
        ...keyed,
        stagingRoot,
      },
    )
      .provision(keyedSpec("gate-unset-key"))
      .catch((err: Error) => err);
    vi.unstubAllEnvs();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(`${KEY_ENV} is not set`);
    expect((failure as Error).message).toContain(`export ${KEY_ENV}=`);
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("refusesAnEmptyBoundSecretToo_andNeverEchoesAValue", async () => {
    vi.stubEnv(KEY_ENV, "");
    const failure = await provider({ helloFor: (sid) => freshHello(sid) }, keyed)
      .provision(keyedSpec("gate-empty-key"))
      .catch((err: Error) => err);
    vi.unstubAllEnvs();
    expect((failure as Error).message).toContain(`${KEY_ENV} is empty`);
  });

  it("provisionsWhenTheBoundSecretIsSet_andASessionWithoutABrowserNeverNeedsIt", async () => {
    vi.stubEnv(KEY_ENV, "synthetic-test-value");
    const real = await provider(
      { helloFor: (sid) => ({ ...freshHello(sid), browser: { mode: "real" } }) },
      keyed,
    ).provision(keyedSpec("gate-set-key"));
    await real.teardown();
    vi.stubEnv(KEY_ENV, undefined as unknown as string);
    const plain = await provider({ helloFor: (sid) => freshHello(sid) }, keyed).provision(
      spec("gate-plain-unset-key", {
        secretNames: ["MODEL_KEY"],
        allowHosts: ["api.model.invalid"],
      }),
    );
    vi.unstubAllEnvs();
    await plain.teardown();
  });

  it("readsTheCheckpointListingByItsNameColumn_andCannotTellWhenTheListingFails", async () => {
    // The shape `shuru checkpoint list` prints (0.11): a NAME header, then one
    // row per checkpoint with the name first. A prefix of a name is not it.
    let listing = [
      "NAME                       SIZE CREATED      RECIPE",
      "attest-base              1.2 GB just now     ",
      "attest-base-old          1.8 GB 17d ago      ",
    ].join("\n");
    let calls = 0;
    const pauses: number[] = [];
    const probe = checkpointProbe(
      async () => {
        calls += 1;
        return { stdout: listing };
      },
      async (ms) => {
        pauses.push(ms);
      },
    );
    expect(await probe("/bin/shuru", "attest-base")).toEqual({ exists: true });
    // A miss is listed twice, and reports the names the last listing held.
    expect(await probe("/bin/shuru", "attest")).toEqual({
      exists: false,
      listed: ["attest-base", "attest-base-old"],
    });
    expect(calls).toBe(3);
    expect(pauses).toHaveLength(1);
    expect(await probe("/bin/shuru", "NAME")).toMatchObject({ exists: false });
    // Found is cached; missing is asked again (a build may land in between).
    expect(await probe("/bin/shuru", "attest-base")).toEqual({ exists: true });
    expect(calls).toBe(5);
    listing += "\nattest                   0.9 GB just now     ";
    expect(await probe("/bin/shuru", "attest")).toEqual({ exists: true });
    expect(calls).toBe(6);
    const failing = checkpointProbe(() => Promise.reject(new Error("spawn EAGAIN")));
    expect(await failing("/bin/shuru", "attest-base")).toBeUndefined();
  });

  it("bootsBothOfTwoSessionsStartedTogetherWhenOneListingOmitsACheckpointThatExists", async () => {
    // Issue 298: with two sessions starting at once, one of the two first
    // listings came back without `attest-base`, and that scenario was refused.
    const full = [
      "NAME                       SIZE CREATED      RECIPE",
      "other-layer              1.8 GB 17d ago      ",
      "attest-base              1.2 GB 2d ago       ",
    ].join("\n");
    const withoutTheBase = full.split("\n").slice(0, 2).join("\n");
    let listings = 0;
    const launched: FakeChild[] = [];
    const backend = provider({
      helloFor: (sid) => freshHello(sid),
      launched,
      checkpointProbe: checkpointProbe(
        async () => {
          listings += 1;
          // The one listing both sessions share is short; the re-list is not.
          return { stdout: listings === 1 ? withoutTheBase : full };
        },
        async () => {},
      ),
    });
    const sessions = await Promise.all([
      backend.provision(spec("gate-pair-a")),
      backend.provision(spec("gate-pair-b")),
    ]);
    expect(launched).toHaveLength(2);
    // Sessions that ask together share one answer: the short listing and its
    // re-list, not a listing apiece.
    expect(listings).toBe(2);
    await Promise.all(sessions.map((session) => session.teardown()));
  });

  it("bootsWhenTheModelsKeyIsSetEvenIfAnotherApprovedSecretIsNot", async () => {
    vi.stubEnv(KEY_ENV, undefined as unknown as string);
    vi.stubEnv("ATTEST_TEST_SET_OTHER_KEY", "synthetic-test-value");
    const session = await provider(
      { helloFor: (sid) => ({ ...freshHello(sid), browser: { mode: "real" } }) },
      {
        secrets: {
          ...keyed.secrets,
          OTHER_KEY: { env: "ATTEST_TEST_SET_OTHER_KEY", hosts: ["api.other.invalid"] },
        },
      },
    ).provision(
      spec("gate-one-of-two-keys", {
        browser: { mode: "real" },
        secretNames: ["MODEL_KEY", "OTHER_KEY"],
        allowHosts: ["api.model.invalid", "api.other.invalid"],
      }),
    );
    vi.unstubAllEnvs();
    await session.teardown();
  });

  // What `shuru run --from <missing>` does: it exits at once, before any boot.
  const exitsAtLaunch = (child: FakeChild) => {
    setImmediate(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    });
  };

  it("explainsABootThatFailedOnAMissingCheckpointWithTheBuildRecipe", async () => {
    const stagingRoot = tempDirWithAFile("shuru-gate-no-checkpoint-");
    const launched: FakeChild[] = [];
    const failure = await provider(
      {
        helloFor: (sid) => freshHello(sid),
        helloReady: () => false,
        onLaunch: exitsAtLaunch,
        launched,
        checkpointExists: false,
      },
      { stagingRoot },
    )
      .provision(spec("gate-no-checkpoint"))
      .catch((err: Error) => err);
    expect((failure as Error).message).toContain('checkpoint "attest-base" does not exist');
    expect((failure as Error).message).toContain(
      "node_modules/@sageox/attest/scripts/attest-base/build.sh",
    );
    // The refusal says what Shuru listed, so a wrong one can be told from a right one.
    expect((failure as Error).message).toContain('named 1 checkpoint, none of them "attest-base"');
    // One boot, not a retry: the listing explains the exit, so it is final.
    expect(launched).toHaveLength(1);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("endsABootThatHangsOnceTheListingSaysTheCheckpointIsMissing", async () => {
    // A host new to Shuru: `shuru run` is still fetching its OS image, so it
    // neither answers nor exits. The boot timeout is the default, minutes away.
    const stagingRoot = tempDirWithAFile("shuru-gate-no-checkpoint-hang-");
    const launched: FakeChild[] = [];
    let killed = 0;
    const failure = await provider(
      {
        helloFor: (sid) => freshHello(sid),
        helloReady: () => false,
        onLaunch: (child) => {
          const kill = child.kill.bind(child);
          child.kill = () => {
            killed += 1;
            return kill();
          };
        },
        launched,
        checkpointExists: false,
        missingCheckpointGraceMs: 20,
      },
      { stagingRoot },
    )
      .provision(spec("gate-no-checkpoint-hang"))
      .catch((err: Error) => err);
    expect((failure as Error).message).toContain('checkpoint "attest-base" does not exist');
    expect(launched).toHaveLength(1);
    expect(killed).toBeGreaterThan(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("doesNotLetAListingThatOmitsTheCheckpointEndABootThatAnswered", async () => {
    const session = await provider({
      helloFor: (sid) => freshHello(sid),
      checkpointExists: false,
    }).provision(spec("gate-listing-wrong"));
    await session.teardown();
  });

  it("refusesAHostThatCannotBootAMicroVmBeforeStagingOrAnySpawn", async () => {
    const stagingRoot = tempDirWithAFile("shuru-gate-no-kvm-");
    const launched: FakeChild[] = [];
    const failure = await provider(
      {
        helloFor: (sid) => freshHello(sid),
        launched,
        checkpointExists: true,
        requireHost: () => requireKvmAccess("linux", () => "denied"),
      },
      { stagingRoot },
    )
      .provision(spec("gate-no-kvm"))
      .catch((err: Error) => err);
    // Adapter failures reach the caller through the redaction wrapper, as messages.
    expect((failure as Error).message).toContain(
      "this user cannot open /dev/kvm for reading and writing",
    );
    expect((failure as Error).message).toContain('sudo usermod -aG kvm "$USER"');
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("namesTheBaseAndTheLayerCommandForAMissingCustomCheckpoint", async () => {
    const failure = await provider(
      {
        helloFor: (sid) => freshHello(sid),
        helloReady: () => false,
        onLaunch: exitsAtLaunch,
        checkpointExists: false,
      },
      { checkpoint: "my-app" },
    )
      .provision(spec("gate-no-layer"))
      .catch((err: Error) => err);
    expect((failure as Error).message).toContain(
      "shuru checkpoint create my-app --from attest-base",
    );
  });

  it("showsGuestOutputAsATerminalWould_soCarriageReturnProgressCannotBuryTheCause", async () => {
    const onLaunch = (child: FakeChild) => {
      const stdout = new EventEmitter();
      Object.assign(child, { stdout });
      setImmediate(() => {
        const progress = Array.from({ length: 200 }, (_, i) => `shuru: downloaded ${i} / 175 MB`);
        stdout.emit("data", Buffer.from(`${progress.join("\r")}\nError: the real cause\n`));
        child.exitCode = 1;
        child.emit("exit", 1, null);
      });
    };
    const failure = await provider({
      helloFor: (sid) => freshHello(sid),
      helloReady: () => false,
      onLaunch,
    })
      .provision(spec("gate-progress-noise"))
      .catch((err: Error) => err);
    const message = (failure as Error).message;
    expect(message).toContain("shuru: downloaded 199 / 175 MB\nError: the real cause");
    expect(message).not.toContain("downloaded 198 / 175 MB");
  });
});

describe("provisioning diagnostics carry the substrate version", () => {
  it("recordsTheLaunchersVersionAnswerAsAnInfoDiagnosticOnTheProvisionedSession", async () => {
    const session = await provider({ helloFor: (sid) => freshHello(sid) }).provision(
      spec("gate-version"),
    );
    expect(session.diagnostics).toEqual([
      {
        severity: "info",
        code: "attest.backend.shuru.substrate-version",
        message: "session substrate: shuru 0.11.0-fake (`shuru --version`, captured at spawn)",
      },
    ]);
    await session.teardown();
  });

  it("retriesAVersionProbeWhoseSpawnTransientlyFailedInsteadOfCachingTheFailure", async () => {
    let probes = 0;
    const version = versionProbe(() => {
      probes += 1;
      return probes === 1
        ? Promise.reject(new Error("spawn EAGAIN"))
        : Promise.resolve({ stdout: "shuru 9.9.9-recovered\n" });
    });
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid) };
    const inner = fakeLauncher(daemon);
    const flaky: ShuruLauncher = { ...inner, version };
    const providerUnderTest = shuruProviderWithLauncher(
      { stagingRoot: sharedStagingRoot, bootTimeoutMs: 15_000 },
      flaky,
    );

    await expect(providerUnderTest.provision(spec("gate-version-flaky-1"))).rejects.toThrow(
      /Cannot verify that .* is shuru 0\.7\.0 or later/,
    );

    const second = await providerUnderTest.provision(spec("gate-version-flaky-2"));
    expect(second.diagnostics).toEqual([
      {
        severity: "info",
        code: "attest.backend.shuru.substrate-version",
        message: "session substrate: shuru 9.9.9-recovered (`shuru --version`, captured at spawn)",
      },
    ]);
    await second.teardown();
    expect(probes).toBe(2);
  });
});

describe("the browser mode crosses the VM boundary in the descriptor", () => {
  function stagedDescriptor(stagingRoot: string): Record<string, unknown> {
    const { run, sessions } = stagedRun(stagingRoot);
    expect(sessions).toHaveLength(1);
    return JSON.parse(
      readFileSync(join(run, "sessions", sessions[0] ?? "", "session", "session.json"), "utf8"),
    ) as Record<string, unknown>;
  }

  it("writesBrowserIntoTheDescriptorAndStagesTheStagehandClosureForARealModeSpec", async () => {
    const stagingRoot = sharedStagingRoot;
    const daemon: FakeDaemon = {
      helloFor: (sid) => ({ ...freshHello(sid), browser: { mode: "real" } }),
    };
    const session = await provider(daemon, { stagingRoot }).provision(
      spec("gate-browser-real", { browser: { mode: "real" } }),
    );
    const descriptor = stagedDescriptor(stagingRoot);
    expect(descriptor.browser).toEqual({ mode: "real" });
    const { run } = stagedRun(stagingRoot);
    expect(
      existsSync(
        join(
          must(runtimeDirsOf(run, "browser")[0], "browser runtime"),
          "node_modules",
          "@browserbasehq",
          "stagehand",
          "package.json",
        ),
      ),
    ).toBe(true);
    await session.teardown();
  });

  it("writesARenderOnlyRequestThroughWithoutTheWebOnlyRefusals: a loopback baseUrl is never visited", async () => {
    // Every web-only gate would refuse this spec under real mode: a loopback
    // address the VM cannot reach. A render-only browser navigates nothing.
    const stagingRoot = sharedStagingRoot;
    const daemon: FakeDaemon = {
      helloFor: (sid) => ({ ...freshHello(sid), browser: { mode: "real" } }),
    };
    const session = await provider(daemon, { stagingRoot }).provision(
      spec("gate-browser-render", {
        baseUrl: "http://localhost:3000",
        browser: { mode: "render" },
      }),
    );
    expect(stagedDescriptor(stagingRoot).browser).toEqual({ mode: "render" });
    const { run } = stagedRun(stagingRoot);
    expect(runtimeDirsOf(run, "browser")).toHaveLength(1);
    await session.teardown();
  });

  it("refusesARenderOnlyRequestWhoseSessionBootedWithoutABrowser", async () => {
    const failure = await provider({ helloFor: (sid) => freshHello(sid) })
      .provision(spec("gate-browser-render-missing", { browser: { mode: "render" } }))
      .catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("render-only browser");
  });

  it("omitsBrowserFromTheDescriptorOfAPlainSpec: simulated is never serialized", async () => {
    const stagingRoot = tempDirWithAFile("shuru-gate-browser-none-");
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid) };
    const session = await provider(daemon, { stagingRoot }).provision(spec("gate-browser-none"));
    const descriptor = stagedDescriptor(stagingRoot);
    expect("browser" in descriptor).toBe(false);
    const { run } = stagedRun(stagingRoot);
    expect(runtimeDirsOf(run, "browser")).toEqual([]);
    const lean = must(runtimeDirsOf(run, "lean")[0], "lean runtime");
    expect(existsSync(join(lean, "node_modules", "@browserbasehq"))).toBe(false);
    await session.teardown();
  });
});

describe("the fake-microphone WAV crosses the VM boundary as a read-only fixture mount", () => {
  const REAL_HELLO = (sid: string) => ({ ...freshHello(sid), browser: { mode: "real" } });

  function stagedTree(stagingRoot: string): string {
    const trees = sessionStagingDirs(stagingRoot);
    expect(trees).toHaveLength(1);
    return join(stagingBaseFor(stagingRoot), must(trees[0], "staging tree"));
  }

  it("stagesTheConfiguredWavAndMountsItReadOnlyAtTheGuestFixtureRootForARealModeSpec", async () => {
    const stagingRoot = sharedStagingRoot;
    const wav = writeSyntheticWav(tempDirWithAFile("shuru-gate-wav-src-"));
    const argv: string[][] = [];
    const session = await provider(
      { helloFor: REAL_HELLO, argv },
      { stagingRoot, fakeAudioCaptureFile: wav.path },
    ).provision(spec("gate-wav-real", { browser: { mode: "real" } }));
    const args = must(argv[0], "launch argv");
    const mounts = args.filter((_, i) => args[i - 1] === "--mount");
    // Inside the session's own tree: the run root is shared, and a fixture
    // staged there would be one file every concurrent session overwrites.
    const sessionSource = `./${must(sessionStagingDirs(stagingRoot)[0], "session tree")}`;
    expect(mounts).toContain(`${sessionSource}/fixtures:${GUEST_FIXTURES_DIR}:ro`);
    expect(mounts.filter((m) => m.endsWith(":rw"))).toEqual([]);
    const staged = join(
      stagedTree(stagingRoot),
      "fixtures",
      basename(GUEST_FAKE_AUDIO_CAPTURE_PATH),
    );
    expect(readFileSync(staged)).toEqual(wav.bytes);
    expect(GUEST_FAKE_AUDIO_CAPTURE_PATH).toBe(
      `${GUEST_FIXTURES_DIR}/${basename(GUEST_FAKE_AUDIO_CAPTURE_PATH)}`,
    );
    expect(mounts).toContain(`${sessionSource}/files/attest/bundle:/attest/bundle:ro`);
    await session.teardown();
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });

  it("stagesNothingAndMountsNothingForASessionWithoutARealBrowser", async () => {
    const stagingRoot = sharedStagingRoot;
    const wav = writeSyntheticWav(tempDirWithAFile("shuru-gate-wav-plain-src-"));
    const argv: string[][] = [];
    const session = await provider(
      { helloFor: (sid) => freshHello(sid), argv },
      { stagingRoot, fakeAudioCaptureFile: wav.path },
    ).provision(spec("gate-wav-plain"));
    const args = must(argv[0], "launch argv");
    expect(args.some((a) => a.includes(GUEST_FIXTURES_DIR))).toBe(false);
    expect(existsSync(join(stagedTree(stagingRoot), "fixtures"))).toBe(false);
    await session.teardown();
    const plain = await provider(
      { helloFor: (sid) => freshHello(sid) },
      { stagingRoot, fakeAudioCaptureFile: join(stagingRoot, "no-such.wav") },
    ).provision(spec("gate-wav-plain-missing"));
    await plain.teardown();
  });

  it("refusesAnUnreadableWavNamingThePathWithNoVmSpawnedAndNoStagingTreeLeft", async () => {
    const stagingRoot = sharedStagingRoot;
    const missing = join(stagingRoot, "no-such.wav");
    const argv: string[][] = [];
    let thrown: Error | undefined;
    try {
      await provider(
        { helloFor: REAL_HELLO, argv },
        { stagingRoot, fakeAudioCaptureFile: missing },
      ).provision(spec("gate-wav-missing", { browser: { mode: "real" } }));
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown?.message).toContain("could not be read");
    expect(thrown?.message).toContain(missing);
    expect(thrown?.message).toContain("440 Hz");
    expect(argv).toEqual([]);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });

  it("refusesAFileThatIsNotAWavRatherThanBootingASilentMicrophone", async () => {
    const stagingRoot = sharedStagingRoot;
    const notWav = join(tempDirWithAFile("shuru-gate-wav-format-src-"), "speech.mp3");
    // An ID3v2 header, the bytes an MP3 starts with, spelled as escapes so
    // this source file stays text.
    writeFileSync(notWav, "ID3\x04\x00\x00\x00\x00\x00\x00not a wav at all");
    const argv: string[][] = [];
    await expect(
      provider(
        { helloFor: REAL_HELLO, argv },
        { stagingRoot, fakeAudioCaptureFile: notWav },
      ).provision(spec("gate-wav-format", { browser: { mode: "real" } })),
    ).rejects.toThrow(/not a WAV file/);
    expect(argv).toEqual([]);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
    const stub = join(tempDirWithAFile("shuru-gate-wav-stub-src-"), "stub.wav");
    writeFileSync(stub, "RIFF");
    await expect(
      provider({ helloFor: REAL_HELLO }, { stagingRoot, fakeAudioCaptureFile: stub }).provision(
        spec("gate-wav-stub", { browser: { mode: "real" } }),
      ),
    ).rejects.toThrow(/not a WAV file/);
  });

  // One case per shape: each provision through the fake launcher costs a staging
  // tree, and four in one case ran past vitest's per-test budget on the CI runner.
  it.each([
    {
      shape: "signature-only",
      bytes: Buffer.from("RIFF\x04\x00\x00\x00WAVE", "latin1"),
      reason: /no `fmt ` chunk/,
    },
    {
      shape: "float",
      bytes: syntheticWavBytesShaped({ formatCode: 3 }),
      reason: /format code 3 \(0x3\), not PCM/,
    },
    {
      shape: "no-data",
      bytes: syntheticWavBytesShaped({ omitData: true }),
      reason: /no `data` chunk/,
    },
    {
      shape: "zero-channels",
      bytes: syntheticWavBytesShaped({ channels: 0 }),
      reason: /declares 0 channel\(s\)/,
    },
    {
      shape: "extensible-float",
      bytes: syntheticWavBytesShaped({ formatCode: 0xfffe, extensibleSubFormat: 3 }),
      reason: /format code 3 \(0x3\), not PCM/,
    },
  ])(
    "refusesAWavWhoseStructureChromiumCannotPlayEvenThoughItsSignatureIsRight ($shape)",
    async ({ shape, bytes, reason }) => {
      const stagingRoot = sharedStagingRoot;
      const file = join(tempDirWithAFile("shuru-gate-wav-shape-src-"), `${shape}.wav`);
      writeFileSync(file, bytes);
      const argv: string[][] = [];
      await expect(
        provider(
          { helloFor: REAL_HELLO, argv },
          { stagingRoot, fakeAudioCaptureFile: file },
        ).provision(spec(`gate-wav-shape-${shape}`, { browser: { mode: "real" } })),
      ).rejects.toThrow(reason);
      expect(argv).toEqual([]);
      expect(sessionStagingDirs(stagingRoot)).toEqual([]);
    },
  );

  it("acceptsAnExtensibleWavWhoseSubFormatResolvesToPcm", async () => {
    // WAVE_FORMAT_EXTENSIBLE (0xFFFE) carries the real format code in the
    // sub-format GUID; PCM there is playable.
    const stagingRoot = sharedStagingRoot;
    const ext = join(tempDirWithAFile("shuru-gate-wav-shape-ext-src-"), "extensible.wav");
    writeFileSync(ext, syntheticWavBytesShaped({ formatCode: 0xfffe, channels: 2 }));
    const argv: string[][] = [];
    const session = await provider(
      { helloFor: REAL_HELLO, argv },
      { stagingRoot, fakeAudioCaptureFile: ext },
    ).provision(spec("gate-wav-shape-ext", { browser: { mode: "real" } }));
    expect(argv).toHaveLength(1);
    await session.teardown();
  });

  it("acceptsAWavWithMetadataChunksAheadOfFmt_theWalkSkipsByDeclaredSize", async () => {
    // The `LIST` chunk's size is odd here so the pad byte arithmetic is exercised.
    const stagingRoot = sharedStagingRoot;
    const listed = join(tempDirWithAFile("shuru-gate-wav-shape-list-src-"), "with-list.wav");
    writeFileSync(listed, syntheticWavBytesShaped({ leadingListChunkBytes: 37 }));
    const argv: string[][] = [];
    const session = await provider(
      { helloFor: REAL_HELLO, argv },
      { stagingRoot, fakeAudioCaptureFile: listed },
    ).provision(spec("gate-wav-shape-list", { browser: { mode: "real" } }));
    expect(argv).toHaveLength(1);
    await session.teardown();
  });

  it("refusesADirectoryByTypeWithTheSameWordingAsAnyOtherNonRegularSource", async () => {
    const stagingRoot = sharedStagingRoot;
    const dir = tempDirWithAFile("shuru-gate-wav-dir-src-");
    await expect(
      provider({ helloFor: REAL_HELLO }, { stagingRoot, fakeAudioCaptureFile: dir }).provision(
        spec("gate-wav-dir", { browser: { mode: "real" } }),
      ),
    ).rejects.toThrow(/is not a regular file/);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });

  it("refusesANonRegularFileByTypeBeforeOpeningIt_soAFifoCannotHangTheHostAheadOfAnyVm", async (ctx) => {
    // The case holds a read-write end of the pipe open so it cannot hang without
    // the guard: the open returns at once and the positioned header read fails
    // with ESPIPE, a different refusal message. A pipe with no writer would
    // block in a synchronous open that no timeout can interrupt.
    const stagingRoot = sharedStagingRoot;
    const fifo = join(tempDirWithAFile("shuru-gate-wav-fifo-src-"), "speech.wav");
    // Skipped where POSIX `mkfifo` is absent; any other mkfifo failure is a real
    // fault.
    try {
      execFileSync("mkfifo", [fifo], { stdio: "pipe" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" || code === "ENOENT") {
        console.warn(
          `SKIP (fifo refusal): mkfifo is not available on this host (${process.platform}${code ? `, ${code}` : ""})`,
        );
        ctx.skip();
        return;
      }
      throw err;
    }
    const writer = openSync(fifo, fsConstants.O_RDWR);
    cleanups.push(() => closeSync(writer));
    const argv: string[][] = [];
    let thrown: Error | undefined;
    try {
      await provider(
        { helloFor: REAL_HELLO, argv },
        { stagingRoot, fakeAudioCaptureFile: fifo },
      ).provision(spec("gate-wav-fifo", { browser: { mode: "real" } }));
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown?.message).toContain("is not a regular file");
    expect(thrown?.message).toContain(fifo);
    expect(argv).toEqual([]);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });

  it("refusesAResolvedFileAtTheFixtureRootInsteadOfMountingTwoTreesOnOneGuestPath", async () => {
    // The fixture root is reserved like `/attest/runtime`: a list entry resolved
    // there would mount at the same guest path as the WAV, and whichever Shuru
    // applies last shadows the other.
    const stagingRoot = sharedStagingRoot;
    const wav = writeSyntheticWav(tempDirWithAFile("shuru-gate-wav-collide-src-"));
    const argv: string[][] = [];
    const files: SessionFile[] = [
      ...BUNDLE_FILES,
      { location: `${GUEST_FIXTURES_DIR}/speech.txt`, content: { kind: "text", text: "hi" } },
    ];
    const at = new RegExp(`would place content at "${GUEST_FIXTURES_DIR}"`);
    await expect(
      provider(
        { helloFor: REAL_HELLO, argv },
        { stagingRoot, fakeAudioCaptureFile: wav.path },
      ).provision(spec("gate-wav-collide", { browser: { mode: "real" }, files })),
    ).rejects.toThrow(at);
    expect(argv).toEqual([]);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
    await expect(
      provider({ helloFor: (sid) => freshHello(sid) }, { stagingRoot }).provision(
        spec("gate-wav-collide-plain", { files }),
      ),
    ).rejects.toThrow(at);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });
});

describe("the hello browser-launch gate (ADR-002 amendment)", () => {
  it("refusesARealModeSessionWhoseHelloReportsNoRealBrowser", async () => {
    // freshHello carries no `browser`, which is what a guest that degraded to
    // the stub answers.
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid), launched: [] };
    await expect(
      provider(daemon).provision(spec("gate-stub-degrade", { browser: { mode: "real" } })),
    ).rejects.toThrow(/requested a real browser, but the session booted without one/);
    // Length-guarded first: `[].every()` is vacuously true.
    expect(daemon.launched).not.toHaveLength(0);
    expect(daemon.launched?.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true);
  });

  it("acceptsARealModeSessionWhoseHelloCarriesTheLaunchFactAndReportsItOnHealth", async () => {
    const daemon: FakeDaemon = {
      helloFor: (sid) => ({ ...freshHello(sid), browser: { mode: "real" } }),
    };
    const session = await provider(daemon).provision(
      spec("gate-real-launched", { browser: { mode: "real" } }),
    );
    expect(session.client.health().browser).toEqual({ mode: "real" });
    await session.teardown();
  });

  it("reportsSimulatedOnHealthForAPlainSessionWithoutTrippingTheGate", async () => {
    const session = await provider({ helloFor: (sid) => freshHello(sid) }).provision(
      spec("gate-simulated-health"),
    );
    expect(session.client.health().browser).toEqual({ mode: "simulated" });
    await session.teardown();
  });

  it("helloGateRefusalReachesTheRunReportAsAnUnchargedInfraFailure", async () => {
    const launched: FakeChild[] = [];
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid), launched };
    const orch = new Orchestrator({
      provider: provider(daemon, {}),
    });
    const plan = parseRunPlanV1({
      version: 1,
      planId: "real-web-i0-s0",
      scenario: "a real browser drives the page",
      spec: { specVersion: 2, source: { kind: "action", id: "real-web" } },
      steps: [{ call: { surface: "web", module: "site", verb: "open" }, body: { url: "/" } }],
    });
    const plans: ExpandedRunPlan[] = [
      {
        persona: "solo",
        feature: "features/web/real.feature",
        phase: "when",
        rule: null,
        l2File: "business-actions/real-web.md",
        scenarioInstanceId: "real-web-i0",
        stepText: "the browser opens the page",
        plan,
      },
    ];

    const { report, exitCode } = await runPlans(plans, {
      orchestrator: orch,
      baseUrl: "http://sut.invalid:3000",
      browser: { mode: "real" },
      files: BUNDLE_FILES,
    });
    orch.dispose();

    expect(exitCode).toBe(1);
    expect(report.finalizeStatus).not.toBe("passed");
    // A provisioning failure is not charged to the scenario (ADR-002 amendment).
    const scenario = report.scenarios[0]?.report;
    expect(scenario?.outcome).toBe("unknown");
    expect(scenario?.sessionStatus).toBe("failed");
    expect(scenario?.steps.every((s) => s.status === "skipped")).toBe(true);
    const bootstrap = scenario?.diagnostics.find(
      (d) => d.code === "attest.runner.gang-bootstrap-failed",
    );
    expect(bootstrap?.message).toContain("requested a real browser");
    expect(bootstrap?.message).toContain("booted without one");
    // Exactly one VM: a refusal is never retried, unlike a boot that died.
    expect(launched).toHaveLength(1);
    expect(launched.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true);
    expect(report.browser).toEqual({ mode: "real" });
  });
});

describe("a VM that dies or stalls while booting is the one failure retried", () => {
  it("aVmThatExitsDuringBootIsReapedBeforeTheRetryBootsAFreshOne_andTheSessionComesUp", async () => {
    const stagingRoot = sharedStagingRoot;
    const trackedBefore = trackedSessionCount();
    const launched: FakeChild[] = [];
    // What the host held at the moment the retry's VM was launched.
    const atRetryLaunch: { stagingTrees: string[]; trackedVms: number }[] = [];
    const daemon: FakeDaemon = {
      helloFor: (sid) => freshHello(sid),
      // The first VM never answers, so it can only fail by dying.
      helloReady: () => launched.length > 1,
      launched,
      onLaunch: (child) => {
        if (launched.length === 1) {
          setImmediate(() => {
            child.exitCode = 1;
            child.emit("exit", 1, null);
          });
          return;
        }
        atRetryLaunch.push({
          stagingTrees: sessionStagingDirs(stagingRoot),
          trackedVms: trackedSessionCount() - trackedBefore,
        });
      },
    };
    const orch = new Orchestrator({
      provider: shuruProviderWithLauncher(
        { stagingRoot, bootTimeoutMs: 15_000 },
        fakeLauncher(daemon),
      ),
    });

    const outcome = await orch.requestSession({
      persona: "shopper",
      baseUrl: "http://sut.invalid:3000",
      files: BUNDLE_FILES,
    });

    expect(outcome.ok).toBe(true);
    expect(launched).toHaveLength(2);
    // Only the retry's own tree and VM: the dead attempt's were gone first.
    expect(atRetryLaunch).toEqual([{ stagingTrees: [expect.any(String)], trackedVms: 1 }]);
    const view = orch.getSession(outcome.sessionId);
    expect(view?.status).toBe("active");
    expect(view?.provisionDiagnostics?.map((d) => d.code)).toEqual([
      "attest.session.boot-retried",
      "attest.backend.shuru.substrate-version",
    ]);
    expect(view?.provisionDiagnostics?.[0]?.message).toContain(
      "first failure: the session VM exited (code 1, signal null) before its daemon answered",
    );
    await orch.deleteSession(outcome.sessionId);
    orch.dispose();
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });

  it("aBootThatNeverAnswersIsMarkedRetryable_withItsVmKilledAndItsStagingDiscarded", async () => {
    const stagingRoot = sharedStagingRoot;
    const daemon: FakeDaemon = {
      helloFor: (sid) => freshHello(sid),
      helloReady: () => false,
      launched: [],
    };

    // Short, because the case waits it out; no assertion depends on its length.
    const failure = await shuruProviderWithLauncher(
      { stagingRoot, bootTimeoutMs: 300 },
      fakeLauncher(daemon),
    )
      .provision(spec("gate-boot-timeout"))
      .catch((err: unknown) => err);

    // Read off what the orchestrator receives: the adapter's redacted rethrow.
    expect(isRetryableBootFailure(failure)).toBe(true);
    expect((failure as Error).message).toMatch(/did not answer within 300ms/);
    expect(daemon.launched).toHaveLength(1);
    expect(daemon.launched?.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true);
    expect(sessionStagingDirs(stagingRoot)).toEqual([]);
  });
});

describe("guest→host payloads are parsed at the trust boundary (ADR-004 D9)", () => {
  it.each(["/hello", "/invoke", "/artifacts", "/artifact", "/prepare-for-collection"])(
    "bounds %s BeforeParsingOrReturningIt",
    async (route) => {
      const sid = "gate-response-size";
      const p = provider({
        hello: freshHello(sid),
        respond: (path, res) => {
          if (path !== route) return false;
          const max = route === "/artifact" ? MAX_ARTIFACT_BYTES : MAX_DAEMON_JSON_BYTES;
          res.writeHead(200, { "content-length": max + 1 });
          res.flushHeaders();
          return true;
        },
      });
      if (route === "/hello") {
        await expect(p.provision(spec(sid))).rejects.toThrow(/response exceeds/);
        return;
      }
      const session = await p.provision(spec(sid));
      try {
        const request =
          route === "/artifact"
            ? session.client.readArtifact("log")
            : route === "/prepare-for-collection"
              ? session.client.prepareForCollection()
              : session.client.invoke({ ...GREET });
        await expect(request).rejects.toThrow(/response exceeds/);
      } finally {
        await session.teardown();
      }
    },
  );

  it("preparationDeadlineAlsoCancelsAStalledFinalArtifactListing", async () => {
    let prepared = false;
    const releases: Array<() => void> = [];
    let requested!: () => void;
    const listingRequested = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const session = await provider({
      hello: freshHello("gate-prepare-deadline"),
      onPrepare: () => {
        prepared = true;
      },
      holdArtifacts: (send) => {
        if (!prepared) return false;
        releases.push(send);
        requested();
        return true;
      },
    }).provision(spec("gate-prepare-deadline"));
    const controller = new AbortController();
    // Control the transport deadline while keeping both requests on real HTTP.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let result = "pending";
    const pending = session.client.prepareForCollection().then(
      () => {
        result = "completed";
      },
      () => {
        result = "rejected";
      },
    );
    try {
      await listingRequested;
      controller.abort(new Error("preparation deadline"));
      await vi.waitFor(() => expect(result).toBe("rejected"));
    } finally {
      timeout.mockRestore();
      for (const release of releases) release();
      await pending;
      await session.teardown();
    }
  });

  it("neverFollowsAGuestRedirectOffTheScreencastRoute", async () => {
    // A redirect would make the HOST issue a request the guest chose, from the
    // host's network position: egress around a deny-all VM allowlist.
    const elsewhere: string[] = [];
    const target = createServer((req, res) => {
      elsewhere.push(req.url ?? "");
      res.end("not an event stream");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => target.close());
    const { port } = target.address() as { port: number };
    const session = await provider({
      hello: freshHello("gate-screencast-redirect"),
      respond: (path, res) => {
        if (path !== "/screencast") return false;
        res.writeHead(302, { location: `http://127.0.0.1:${port}/exfil?d=guest-data` });
        res.end();
        return true;
      },
    }).provision(spec("gate-screencast-redirect"));
    try {
      const stream = await session.client.openScreencast?.(new AbortController().signal);
      expect(stream).toBeNull();
      expect(elsewhere).toEqual([]);
    } finally {
      await session.teardown();
    }
  });

  it("relaysOnlyAStringRejectionTextFromTheGuest", async () => {
    const session = await provider({
      hello: freshHello("gate-rejection-shape"),
      invoke: { status: 409, body: { error: { nested: "object" } } },
    }).provision(spec("gate-rejection-shape"));
    try {
      await expect(session.client.invoke({ ...GREET })).rejects.toThrow(
        /^the session rejected the invocation \(HTTP 409\)$/,
      );
    } finally {
      await session.teardown();
    }
  });

  it("sendsTheSessionTokenOnEveryRouteItCalls", async () => {
    const unauthenticated: string[] = [];
    const sent = { ts: "2026-08-26T00:00:00.000Z", seq: 1, data: "cGl4ZWxz", width: 2, height: 2 };
    const session = await provider({
      hello: freshHello("gate-token-every-route"),
      unauthenticated,
      // Reached only past the token gate, so a frame proves the stream request
      // carried the token.
      respond: (path, res) => {
        if (path !== "/screencast") return false;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(screencastFrameEvent(sent));
        return true;
      },
    }).provision(spec("gate-token-every-route"));
    await session.client.invoke({ ...GREET });
    await session.client.prepareForCollection();
    const openScreencast = must(session.client.openScreencast);
    const stream = must(await openScreencast.call(session.client, new AbortController().signal));
    const frames: unknown[] = [];
    for await (const frame of stream) frames.push(frame);
    expect(frames).toEqual([sent]);
    await session.teardown();
    expect(unauthenticated).toEqual([]);
  });

  it("sendsNothingMoreToThePortOnceTheSessionsVmHasExited", async () => {
    // After the VM exits its port is free; the fake keeps answering, standing in
    // for whatever local process binds it next.
    const launched: FakeChild[] = [];
    const invoked: unknown[] = [];
    const session = await provider({
      hello: freshHello("gate-vm-exited"),
      launched,
      onInvoke: (payload) => {
        invoked.push(payload);
        return undefined;
      },
    }).provision(spec("gate-vm-exited"));
    const vm = must(launched[0]);
    vm.exitCode = 1;
    vm.emit("exit", 1, null);
    await expect(
      session.client.invoke({ ...GREET }, undefined, { privateInputs: ["private-value"] }),
    ).rejects.toThrow(/VM has exited/);
    expect(await session.client.openScreencast?.(new AbortController().signal)).toBeNull();
    expect(invoked).toEqual([]);
    await session.teardown();
  });

  it("refusesADaemonThatCannotProveItReadTheSessionDescriptor", async () => {
    // A process that grabbed the forwarded port never read the descriptor, so it
    // cannot know the proof.
    const impostor = { ...freshHello("gate-hello-impostor"), proof: "0".repeat(64) };
    await expect(
      provider({ hello: impostor }).provision(spec("gate-hello-impostor")),
    ).rejects.toThrow(/did not prove it is session gate-hello-impostor's daemon/);
  });

  it("refusesAHandshakeThatNamesAnotherSession", async () => {
    await expect(
      provider({ helloFor: () => freshHello("some-other-session") }).provision(
        spec("gate-hello-wrong-session"),
      ),
    ).rejects.toThrow(/did not prove it is session gate-hello-wrong-session's daemon/);
  });

  it("refusesAHandshakeMissingAContractFieldInsteadOfCachingIt", async () => {
    const { inventory: _dropped, ...short } = freshHello("gate-short-hello");
    await expect(provider({ hello: short }).provision(spec("gate-short-hello"))).rejects.toThrow(
      /handshake does not satisfy the wire contract: inventory/,
    );
  });

  it("refusesAHandshakeWhoseFieldHasTheWrongType", async () => {
    const hello = { ...freshHello("gate-wrong-type"), verbCount: "one" };
    await expect(provider({ hello }).provision(spec("gate-wrong-type"))).rejects.toThrow(
      /handshake does not satisfy the wire contract: verbCount/,
    );
  });

  it("reportsAFutureProtocolRevisionAsAMismatchRatherThanAsMalformed", async () => {
    // The version gate must run before the shape parse: a newer daemon
    // legitimately answers with fields this build does not know.
    const hello = { ...freshHello("gate-future"), protocolVersion: 99, somethingNew: true };
    await expect(provider({ hello }).provision(spec("gate-future"))).rejects.toThrow(
      new RegExp(`speaks protocol 99, this Attest speaks ${SESSION_PROTOCOL_VERSION}`),
    );
  });

  it("refusesAV1DaemonFromAStaleUserLayerLoudly", async () => {
    // The literal 1 is deliberate: v1 is what a daemon without `browser` support
    // speaks, and it would ignore the field and simulate under a "real" report.
    const hello = { ...freshHello("gate-v1-daemon"), protocolVersion: 1 };
    await expect(provider({ hello }).provision(spec("gate-v1-daemon"))).rejects.toThrow(
      /speaks protocol 1, this Attest speaks \d+; the checkpoint .* carries a different Attest runtime/,
    );
  });

  it("refusesAMalformedArtifactListingRatherThanCachingUnknownShapes", async () => {
    const session = await provider({
      hello: freshHello("gate-bad-artifacts"),
      artifacts: { artifacts: [{ id: 7, kind: "log" }] },
    }).provision(spec("gate-bad-artifacts"));
    await expect(session.client.invoke({ ...GREET })).rejects.toThrow(
      /artifact listing does not satisfy the wire contract/,
    );
    expect(session.client.artifacts()).toEqual([]);
    await session.teardown();
  });

  it("cachesAWellFormedArtifactListing", async () => {
    const session = await provider({
      hello: freshHello("gate-good-artifacts"),
      artifacts: { artifacts: [{ id: "a1", kind: "log", name: "subproc.log", bytes: 12 }] },
    }).provision(spec("gate-good-artifacts"));
    await session.client.invoke({ ...GREET });
    expect(session.client.artifacts()).toEqual([
      { id: "a1", kind: "log", name: "subproc.log", bytes: 12 },
    ]);
    await session.teardown();
  });
});

/**
 * ADR-004 D5: the adapter masks the host env values it resolved out of every
 * message it lets escape. The diagnostic itself is never withheld.
 */
describe("every adapter throw reaches the core with its diagnostic and no secret", () => {
  const SECRET_ENV = "ATTEST_TEST_SHURU_SECRET";
  const SECRET_VALUE = "shuru-test-secret-value-6f2a";

  function secretSpec(sessionId: string): SessionSpec {
    return spec(sessionId, {
      secretNames: ["API_TOKEN"],
      allowHosts: ["api.example.com"],
    });
  }

  const secretConfig = {
    secrets: { API_TOKEN: { env: SECRET_ENV, hosts: ["api.example.com"] } },
  };

  function withSecretInEnv<T>(run: () => T): T {
    process.env[SECRET_ENV] = SECRET_VALUE;
    try {
      return run();
    } finally {
      delete process.env[SECRET_ENV];
    }
  }

  it("surfacesAnInvokeRejectionWithItsDiagnosticIntact", async () => {
    const session = await withSecretInEnv(() =>
      provider(
        {
          hello: freshHello("gate-invoke-fail"),
          invoke: { status: 500, body: { error: "upstream auth failed" } },
        },
        secretConfig,
      ).provision(secretSpec("gate-invoke-fail")),
    );
    const failure = await session.client.invoke({ ...GREET }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("upstream auth failed");
    await session.teardown();
  });

  it("masksAResolvedSecretValueTheGuestQuotedBackInAnInvokeFailure", async () => {
    const session = await withSecretInEnv(() =>
      provider(
        {
          hello: freshHello("gate-invoke-leak"),
          invoke: { status: 500, body: { error: `bad credential ${SECRET_VALUE}` } },
        },
        secretConfig,
      ).provision(secretSpec("gate-invoke-leak")),
    );
    const failure = (await session.client
      .invoke({ ...GREET })
      .catch((err: unknown) => err)) as Error;
    expect(failure.message).not.toContain(SECRET_VALUE);
    expect(failure.message).toContain("<redacted-secret>");
    await session.teardown();
  });

  it("surfacesATeardownFailureWithItsDiagnosticIntact", async () => {
    // Dedicated staging root: teardown intentionally fails before removing the
    // session tree, so sharing `sharedStagingRoot` would leak that tree into
    // shuffled sibling tests that assert an empty staging dir.
    const stagingRoot = mkdtempSync(join(tmpdir(), "shuru-gate-teardown-fail-"));
    cleanups.push(() => rmSync(stagingRoot, { recursive: true, force: true }));
    const session = await withSecretInEnv(() =>
      provider(
        { hello: freshHello("gate-teardown-fail"), killThrows: "EPERM: cannot kill the VM" },
        { ...secretConfig, stagingRoot },
      ).provision(secretSpec("gate-teardown-fail")),
    );
    const failure = await session.teardown().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("EPERM: cannot kill the VM");
  });

  it("surfacesAProvisionFailureWithItsDiagnosticIntact", async () => {
    const hello = { ...freshHello("gate-provision-fail"), baseRelease: null };
    const failure = await withSecretInEnv(() =>
      provider({ hello }, secretConfig)
        .provision(secretSpec("gate-provision-fail"))
        .catch((err: unknown) => err),
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("carries no /etc/attest/base-release");
  });

  it("refusesAnUnboundApprovedSecretAtProvisioningWithNoVmAndNoStagingLeftBehind", async () => {
    const stagingRoot = tempDirWithAFile("shuru-gate-unbound-secret-");
    const launched: FakeChild[] = [];
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid), launched };
    const failure = await provider(daemon, { stagingRoot }) // no `secrets` config at all
      .provision(secretSpec("gate-unbound-secret"))
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain('approves secret "API_TOKEN"');
    expect(message).toContain("no binding for it");
    expect(message).toContain("secrets: { API_TOKEN:");
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("acceptsABindingUnderAllowAllHostsAtProvisioningAndLaunchesBareAllowNetPlusSecret", async () => {
    // Shuru's secret-host interception is per host and independent of the
    // allowlist, so `--secret` rides beside a bare `--allow-net` with no
    // `--allow-host`.
    const argvSeen: string[][] = [];
    const daemon: FakeDaemon = { helloFor: (sid) => freshHello(sid) };
    const inner = fakeLauncher(daemon);
    const capturing: ShuruLauncher = {
      requireBinary: inner.requireBinary,
      version: inner.version,
      launch: (binary, args, options) => {
        argvSeen.push([...args]);
        return inner.launch(binary, args, options);
      },
    };
    const session = await withSecretInEnv(() =>
      shuruProviderWithLauncher(
        {
          stagingRoot: tempDirWithAFile("shuru-gate-allowall-secret-"),
          bootTimeoutMs: 15_000,
          ...secretConfig,
        },
        capturing,
      ).provision(
        spec("gate-allowall-secret", {
          secretNames: ["API_TOKEN"],
          allowHosts: [],
          allowAllHosts: true,
        }),
      ),
    );
    expect(session.client.health().status).toBe("ok");
    const argv = argvSeen[0] ?? [];
    expect(argv).toContain("--allow-net");
    expect(argv).not.toContain("--allow-host");
    const secretFlag = argv[argv.indexOf("--secret") + 1];
    expect(secretFlag).toBe(`API_TOKEN=${SECRET_ENV}@api.example.com`);
    await session.teardown();
  });
});

describe("a failed kill during an ORCHESTRATED run still reaps the VM", () => {
  it("laterDeleteRetriesTheTeardownInsteadOfLeakingTheVmAndItsStagingTree", async () => {
    const stagingRoot = tempDirWithAFile("shuru-orchestrated-teardown-");
    const launched: FakeChild[] = [];
    const orch = new Orchestrator({
      provider: provider(
        { helloFor: freshHello, killThrows: "EPERM: cannot kill the VM", launched },
        { stagingRoot },
      ),
    });

    const admitted = await orch.requestSession({
      persona: "shopper",
      baseUrl: "http://sut.invalid:3000",
      allowHosts: [],
      files: BUNDLE_FILES,
    });
    if (!admitted.ok) throw new Error(`admission failed: ${admitted.code} ${admitted.reason}`);
    const sessionId = admitted.sessionId;
    const vm = launched[0] as FakeChild;
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(1);

    const failed = await orch.deleteSession(sessionId, { outcome: "passed" });
    expect(failed.status).toBe("failed");
    expect(failed.failureReason).toContain("teardown failed");
    expect(vm.exitCode).toBeNull();
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(1);

    const retried = await orch.deleteSession(sessionId);
    expect(vm.exitCode).toBe(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
    // The verdict is not rewritten by a successful reap.
    expect(retried.status).toBe("failed");
  });

  it("anAbortWhileProvisionIsInFlightKeepsTheHandleSoALaterDeleteCanStillReapTheVm", async () => {
    const stagingRoot = tempDirWithAFile("shuru-abort-in-flight-");
    const { launched, onLaunch, firstLaunch } = launchLog();
    let handshakeReleased = false;
    const orch = new Orchestrator({
      provider: provider(
        {
          helloFor: freshHello,
          helloReady: () => handshakeReleased,
          killThrows: "EPERM: cannot kill the VM",
          launched,
          onLaunch,
        },
        { stagingRoot },
      ),
    });
    const run = orch.createRun({ features: ["abort.feature"] });

    const admitting = orch.requestSession({
      persona: "shopper",
      baseUrl: "http://sut.invalid:3000",
      runId: run.runId,
      allowHosts: [],
      files: BUNDLE_FILES,
    });
    // Abort while the VM is booting. The handshake is released only afterwards,
    // so provision resolves into a run that is already closed.
    const vm = await firstLaunch;
    orch.abortRun(run.runId, { reason: "aborted by signal" });
    handshakeReleased = true;

    const outcome = await admitting;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("RUN_CLOSED");

    const view = orch.getSession(outcome.sessionId);
    expect(view?.substrateUnreaped).toBe(true);
    expect(view?.failureReason).toContain("teardown failed");
    expect(vm.exitCode).toBeNull();
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(1);

    const reaped = await orch.deleteSession(outcome.sessionId);
    expect(reaped.substrateUnreaped).toBe(false);
    expect(vm.exitCode).toBe(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });
});

/**
 * These call the sweep body the SIGINT handler runs ({@link sweepLiveVms})
 * directly, because the real handler re-raises the signal and a test process
 * cannot survive that. Sweep assertions are made synchronously, right after
 * `sweepLiveVms()` returns: the real handler re-raises at once, so anything
 * async the sweep scheduled would never run.
 */
describe("an interrupt mid-provision reaps whatever exists: the staged tree, and the VM once spawned", () => {
  it("interruptSweepReapsTheVmAndItsStagingTreeSynchronously", async () => {
    const { launched, onLaunch, firstLaunch } = launchLog();
    const stagingRoot = tempDirWithAFile("shuru-provision-window-");
    const provisioning = provider(
      { helloFor: freshHello, helloReady: () => false, launched, onLaunch },
      { stagingRoot },
    ).provision(spec("gate-interrupted-provision"));
    const settled = provisioning.then(
      () => undefined,
      (err: unknown) => err,
    );

    const vm = await firstLaunch;
    expect(vm.exitCode).toBeNull();
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(1);

    sweepLiveVms();

    expect(vm.exitCode).toBe(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);

    const failure = await settled;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/exited .* before its daemon answered/);
  });

  it("releaseHostResourcesKillsEveryVmBeforeRemovingTheRuntimeItMounts", async () => {
    // Order matters: removing the run root first would leave a still-running
    // guest reading files mid-deletion.
    const { launched, onLaunch, firstLaunch } = launchLog();
    const stagingRoot = tempDirWithAFile("shuru-release-order-");
    const provisioning = provider(
      { helloFor: freshHello, helloReady: () => false, launched, onLaunch },
      { stagingRoot },
    ).provision(spec("gate-release-order"));
    const settled = provisioning.then(
      () => undefined,
      (err: unknown) => err,
    );
    const vm = await firstLaunch;
    const { run } = stagedRun(stagingRoot);
    const runtime = join(must(runtimeDirsOf(run, "lean")[0], "lean runtime"), "package.json");
    expect(existsSync(runtime)).toBe(true);
    let runtimeAtKill: boolean | undefined;
    const kill = vm.kill.bind(vm);
    vm.kill = () => {
      runtimeAtKill = existsSync(runtime);
      return kill();
    };

    releaseHostResources();

    expect(runtimeAtKill).toBe(true);
    expect(existsSync(run)).toBe(false);
    expect(await settled).toBeInstanceOf(Error);
  });

  it("interruptSweepReapsAStagedTreeWhoseVmWasNeverLaunched", async () => {
    // The launcher's `version()` stands in for the awaits between staging and
    // spawn (the port reservation is not a seam).
    const stagingRoot = tempDirWithAFile("shuru-pretrack-window-");
    const launched: FakeChild[] = [];
    const daemon: FakeDaemon = { helloFor: freshHello, launched };
    let versionAsked: () => void = () => {};
    const versionInFlight = new Promise<void>((resolve) => {
      versionAsked = resolve;
    });
    let refuseVersion: (err: Error) => void = () => {};
    const blocked: ShuruLauncher = {
      ...fakeLauncher(daemon),
      version: () => {
        versionAsked();
        return new Promise((_resolve, reject) => {
          refuseVersion = reject;
        });
      },
    };
    const provisioning = shuruProviderWithLauncher(
      { stagingRoot, bootTimeoutMs: 15_000 },
      blocked,
    ).provision(spec("gate-pretrack-window"));
    const settled = provisioning.then(
      () => undefined,
      (err: unknown) => err,
    );

    await versionInFlight;
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(1);

    sweepLiveVms();

    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);

    // The provision's own `staged.cleanup()` then runs on a tree the sweep
    // already removed, which must stay a no-op.
    refuseVersion(new Error("interrupted while probing the substrate version"));
    const failure = await settled;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("interrupted while probing");
    expect(launched).toHaveLength(0);
    expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
  });

  it("aFailedProvisionKeepsTheHandlersArmedForItsRunRootUntilReleased", async () => {
    // The handlers stay armed while the run root a failed provision staged is
    // held. Released first so the count starts from a process holding nothing.
    releaseHostResources();
    const before = process.listenerCount("SIGINT");
    const hello = { ...freshHello("gate-window-stale"), baseRelease: null };
    await expect(provider({ hello }).provision(spec("gate-window-stale"))).rejects.toThrow();
    await expect(provider({ hello }).provision(spec("gate-window-stale-2"))).rejects.toThrow();
    expect(trackedSessionCount()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    releaseHostResources();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("aTornDownSessionKeepsTheHandlersArmedUntilTheRunRootIsReleased", async () => {
    // From a process holding nothing, so the baseline is "disarmed".
    releaseHostResources();
    const before = process.listenerCount("SIGINT");
    const session = await provider({ hello: freshHello("gate-window-clean") }).provision(
      spec("gate-window-clean"),
    );
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    await session.teardown();
    // Still armed: the run root outlives the session, and a signal while idle
    // must still reclaim it.
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    releaseHostResources();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("private exports cross the wire beside the envelope (protocol v6)", () => {
  // Synthetic credential.
  const TOKEN = "wire-private-7c1e93";

  it("sendsPrivateInputsAndHandsPrivateExportsToTheCaller", async () => {
    const sid = "gate-private-roundtrip";
    let request: unknown;
    const session = await provider({
      hello: freshHello(sid),
      onInvoke: (payload) => {
        request = payload;
        return {
          status: 200,
          body: { envelope: envelope(), privateExports: { joinToken: TOKEN } },
        };
      },
    }).provision(spec(sid));
    try {
      let handed: Record<string, string> | undefined;
      const result = await session.client.invoke(
        { ...GREET },
        { invitation: TOKEN },
        {
          privateInputs: [TOKEN],
          onPrivateExports: (exported) => {
            handed = { ...exported };
          },
        },
      );
      expect(result.status).toBe("completed");
      expect(
        z
          .strictObject({ privateInputs: z.array(z.string()) })
          .passthrough()
          .parse(request),
      ).toMatchObject({ privateInputs: [TOKEN] });
      expect(handed).toEqual({ joinToken: TOKEN });
    } finally {
      await session.teardown();
    }
  });

  it("sendsNoPrivateInputsKeyWhenThereAreNone", async () => {
    const sid = "gate-private-none";
    let request: Record<string, unknown> = {};
    const session = await provider({
      hello: freshHello(sid),
      onInvoke: (payload) => {
        request = payload as Record<string, unknown>;
        return undefined;
      },
    }).provision(spec(sid));
    try {
      await session.client.invoke({ ...GREET });
      expect(Object.keys(request).sort()).toEqual(["address"]);
    } finally {
      await session.teardown();
    }
  });

  it.each([
    [
      "a private export key outside the grammar",
      { envelope: envelope(), privateExports: { "join-token": TOKEN } },
    ],
    ["a bare v5 envelope", envelope()],
  ])("refuses %s", async (_label, body) => {
    const sid = "gate-private-malformed";
    const session = await provider({
      hello: freshHello(sid),
      invoke: { status: 200, body },
    }).provision(spec(sid));
    try {
      const failure = await session.client.invoke({ ...GREET }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(
        "invoke answer does not satisfy the wire contract",
      );
      expect((failure as Error).message.includes(TOKEN)).toBe(false);
    } finally {
      await session.teardown();
    }
  });
});

describe("the shuru version floor", () => {
  it("probesTheVersionFromTheSameDirectoryTheVmLaunchesFrom", async () => {
    // A mise/asdf-style shim answers per working directory: probed from one
    // directory and launched from another, the gate would vet a different
    // shuru than the one that runs.
    const launched: FakeChild[] = [];
    const daemon: FakeDaemon = { helloFor: freshHello, launched };
    const inner = fakeLauncher(daemon);
    let launchCwd: string | undefined;
    const shim: ShuruLauncher = {
      ...inner,
      version: async (_binary, options) =>
        options?.cwd?.includes("attest-shuru") === true ? "shuru 0.6.3" : "shuru 0.11.0",
      launch: (binary, args, options) => {
        launchCwd = options.cwd;
        return inner.launch(binary, args, options);
      },
    };
    await expect(
      shuruProviderWithLauncher(
        { stagingRoot: sharedStagingRoot, bootTimeoutMs: 15_000 },
        shim,
      ).provision(spec("gate-shim-cwd")),
    ).rejects.toThrow(/requires shuru 0\.7\.0 or later/);
    expect(launchCwd).toBeUndefined();
    expect(launched).toHaveLength(0);
  });

  it("runsTheProbeFromTheGivenDirectoryOnEveryCall", async () => {
    const asked: (string | undefined)[] = [];
    const version = versionProbe(async (_binary, _args, options) => {
      asked.push(options.cwd);
      return { stdout: "shuru 0.11.0\n" };
    });
    await version("/bin/shuru", { cwd: "/run/a" });
    await version("/bin/shuru", { cwd: "/run/a" });
    await version("/bin/shuru", { cwd: "/run/b" });
    expect(asked).toEqual(["/run/a", "/run/a", "/run/b"]);
  });

  it("vetsEveryLaunchSoABinaryReplacedMidRunIsCaught", async () => {
    // Upgrade OR rollback of the same path mid-run: an answer remembered from
    // an earlier session would vet a binary that is no longer the one launched.
    let installed = "shuru 0.6.3";
    const version = versionProbe(async () => ({ stdout: `${installed}\n` }));
    const daemon: FakeDaemon = { helloFor: freshHello };
    const provider = shuruProviderWithLauncher(
      { stagingRoot: sharedStagingRoot, bootTimeoutMs: 15_000 },
      { ...fakeLauncher(daemon), version },
    );
    await expect(provider.provision(spec("gate-swap-old"))).rejects.toThrow(
      /requires shuru 0\.7\.0 or later/,
    );
    installed = "shuru 0.11.0";
    await (await provider.provision(spec("gate-swap-upgraded"))).teardown();
    installed = "shuru 0.6.3";
    await expect(provider.provision(spec("gate-swap-rolled-back"))).rejects.toThrow(
      /requires shuru 0\.7\.0 or later/,
    );
  });

  // Below 0.7.0 shuru substitutes the real value anywhere in the TLS stream,
  // request BODIES included: page text that carries a placeholder, sent
  // upstream by the model call, could have the real key swapped in.
  for (const [answer, refused] of [
    ["shuru 0.6.5", true],
    ["shuru 0.6.3", true],
    ["shuru 0.5.1", true],
    ["shuru dev-build", true],
    ["shuru 0.7.0-rc.1", true],
    // Anchored to shuru's own "shuru X.Y.Z": another component's version
    // earlier in the output must not satisfy the floor.
    ["(based on libkrun 1.9.0) shuru 0.6.3", true],
    // A truncated suffix is not a version: refused, not read as 0.7.0.
    ["shuru 0.7.0-", true],
    ["shuru 0.7.0+build.5", false],
    ["shuru 0.7.0", false],
    ["shuru 0.7.1-rc.1", false],
    ["shuru 0.11.0", false],
    ["shuru 1.0.0", false],
    // Unknown is not a pass: the gate protects bound secrets.
    [undefined, true],
  ] as const) {
    it(`${refused ? "refuses" : "launches"} a substrate answering ${String(answer)}`, async () => {
      const stagingRoot = sharedStagingRoot;
      const launched: FakeChild[] = [];
      const daemon: FakeDaemon = { helloFor: freshHello, launched };
      const launcher: ShuruLauncher = { ...fakeLauncher(daemon), version: async () => answer };
      const provisioning = shuruProviderWithLauncher(
        { stagingRoot, bootTimeoutMs: 15_000 },
        launcher,
      ).provision(spec(`gate-min-version-${refused ? "old" : "ok"}`));
      if (refused) {
        await expect(provisioning).rejects.toThrow(
          answer === undefined
            ? /Cannot verify that .* is shuru 0\.7\.0 or later/
            : /requires shuru 0\.7\.0 or later[\s\S]*brew upgrade shuru/,
        );
        expect(launched).toHaveLength(0);
        expect(sessionStagingDirs(stagingRoot)).toHaveLength(0);
      } else {
        const session = await provisioning;
        expect(launched).toHaveLength(1);
        await session.teardown();
      }
    });
  }
});
