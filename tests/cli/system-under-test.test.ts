import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED_EXIT_CODE, createSignalScope } from "../../src/cli/signal-scope.js";
import {
  LOG_TAIL_LINES,
  type RunningSystemUnderTest,
  logTail,
  startSystemUnderTest,
} from "../../src/cli/system-under-test.js";
import { parseAttestConfig } from "../../src/index.js";

// Real processes: what these tests prove is that the whole process group is
// gone, which no fake can show. POSIX only, like the feature itself.
const posix = process.platform !== "win32";

let dir: string;
const started: RunningSystemUnderTest[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "attest-sut-"));
});

afterEach(async () => {
  // A failed assertion must not leak a server into the rest of the suite.
  for (const system of started.splice(0)) await system.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** The parsed config block, so defaults are the ones users get. */
function sut(block: Record<string, unknown>) {
  const config = parseAttestConfig({
    project: {
      name: "sut",
      acceptanceRoot: pathToFileURL(`${dir}/`),
      features: "features/**/*.feature",
      businessActions: "business-actions/*.md",
      verifications: "verifications/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: [],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: false,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
    systemUnderTest: block,
  });
  if (config.systemUnderTest === undefined) throw new Error("systemUnderTest did not parse");
  return config.systemUnderTest;
}

/**
 * A server that starts a grandchild in its own process group, records both
 * pids, and listens once `listen` is true. `ignoreTerm` makes the whole group
 * ignore SIGTERM, so only SIGKILL stops it.
 */
function writeServer(opts: { listen: boolean; ignoreTerm?: boolean; exitCode?: number }): string {
  const script = join(dir, "server.mjs");
  writeFileSync(
    script,
    `
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
${opts.ignoreTerm === true ? 'process.on("SIGTERM", () => {});' : ""}
const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(
      opts.ignoreTerm === true
        ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'
        : "setInterval(() => {}, 1000)",
    )}], { stdio: "ignore" });
writeFileSync(${JSON.stringify(join(dir, "pids.json"))}, JSON.stringify({ server: process.pid, grandchild: grandchild.pid }));
for (let i = 1; i <= 30; i++) console.log("boot line " + i);
console.error("SUT_PORT=" + process.env.SUT_PORT);
${opts.exitCode !== undefined ? `process.exit(${opts.exitCode});` : ""}
${
  opts.listen
    ? `createServer((req, res) => { res.writeHead(req.url === "/health" ? 200 : 404); res.end(); }).listen(Number(process.env.SUT_PORT), "127.0.0.1", () => console.log("listening"));`
    : "setInterval(() => {}, 1000);"
}
`,
  );
  return script;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function pids(): { server: number; grandchild: number } {
  return JSON.parse(readFileSync(join(dir, "pids.json"), "utf8"));
}

describe.skipIf(!posix)("starting and stopping the system under test", () => {
  it("stopLeavesNoProcessOfTheGroupBehind: the server and its grandchild are gone", async () => {
    const port = await freePort();
    const logPath = join(dir, "runs", "system-under-test.log");
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: true })],
        env: { SUT_PORT: String(port) },
        ready: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 20_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath,
    });
    if (!result.ok) throw new Error(result.message);
    started.push(result.system);
    expect(result.reused).toBe(false);
    const { server, grandchild } = pids();
    expect(result.system.pgid).toBe(server);
    expect(alive(grandchild)).toBe(true);

    await result.system.stop();
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    // Nothing it printed was dropped, and the declared env reached it.
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("boot line 30");
    expect(log).toContain(`SUT_PORT=${port}`);
  }, 30_000);

  it("aGroupThatIgnoresSigtermIsKilledAfterTheGrace", async () => {
    const port = await freePort();
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: true, ignoreTerm: true })],
        env: { SUT_PORT: String(port) },
        ready: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 20_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
      // A short grace keeps the test fast; the escalation path is the same.
      deps: { stopGraceMs: 300 },
    });
    if (!result.ok) throw new Error(result.message);
    started.push(result.system);
    const { server, grandchild } = pids();
    await result.system.stop();
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 30_000);

  it("aReadyTimeoutStopsTheGroupAndQuotesTheLastLogLines", async () => {
    const port = await freePort();
    const logPath = join(dir, "system-under-test.log");
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: false })],
        env: { SUT_PORT: String(port) },
        ready: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 1_500 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(`did not answer http://127.0.0.1:${port}/health within 1.5s`);
    // Twenty lines, not all thirty: the first quoted line is boot line 12.
    const quoted = result.message.split("\n").slice(1);
    expect(quoted).toHaveLength(LOG_TAIL_LINES);
    expect(quoted[0]).toBe("  boot line 12");
    const { server, grandchild } = pids();
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 30_000);

  it("aCommandThatExitsBeforeReadyFailsAtOnceInsteadOfWaitingOutTheTimeout", async () => {
    const port = await freePort();
    const before = Date.now();
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: false, exitCode: 3 })],
        env: { SUT_PORT: String(port) },
        ready: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 60_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("exited with code 3 before");
    expect(Date.now() - before).toBeLessThan(30_000);
    // Its grandchild was in the group, so it went too.
    expect(alive(pids().grandchild)).toBe(false);
  }, 60_000);

  it("aSignalDuringTheReadyWaitStopsTheGroupAtOnce", async () => {
    const port = await freePort();
    const stop = new AbortController();
    const before = Date.now();
    const pending = startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: false })],
        env: { SUT_PORT: String(port) },
        ready: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 60_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
      signal: stop.signal,
    });
    await vi.waitFor(() => expect(existsSync(join(dir, "pids.json"))).toBe(true), {
      timeout: 20_000,
      interval: 50,
    });
    stop.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("stopped by a signal");
    // Not the 60 s ready budget: the wait ended with the signal.
    expect(Date.now() - before).toBeLessThan(30_000);
    const { server, grandchild } = pids();
    expect(groupAlive(server)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 60_000);

  it("anAlreadyAbortedStartSpawnsNothing", async () => {
    const stop = new AbortController();
    stop.abort();
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: [writeServer({ listen: false })],
        ready: { url: "http://127.0.0.1:9/health", timeoutMs: 60_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
      signal: stop.signal,
    });
    expect(result.ok).toBe(false);
    expect(existsSync(join(dir, "pids.json"))).toBe(false);
    expect(existsSync(join(dir, "system-under-test.log"))).toBe(false);
  }, 30_000);

  it("aMissingCommandIsReportedNotAwaited", async () => {
    const result = await startSystemUnderTest({
      config: sut({
        command: join(dir, "no-such-server"),
        ready: { url: "http://127.0.0.1:9/health", timeoutMs: 60_000 },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("could not be started");
  }, 30_000);
});

describe("reusing a system that is already up", () => {
  let server: Server;
  let port: number;

  beforeEach(async () => {
    server = createServer((_req, res) => {
      // A root that redirects (to a login page, say) is up.
      res.writeHead(302, { location: "/login" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("reuseExistingStartsNothingWhenTheUrlAlreadyAnswersAThreeHundred", async () => {
    const marker = join(dir, "started");
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`],
        ready: { url: `http://127.0.0.1:${port}/` },
        reuseExisting: true,
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
    });
    expect(result.ok && result.reused).toBe(true);
    if (!result.ok) return;
    expect(result.system.pgid).toBeNull();
    await result.system.stop();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(dir, "system-under-test.log"))).toBe(false);
    // Not ours to stop: the server is still answering.
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    expect(response.status).toBe(302);
  });

  it("withoutReuseExistingAnAnsweringUrlIsRefusedBeforeAnythingStarts", async () => {
    const marker = join(dir, "started");
    const url = `http://127.0.0.1:${port}/`;
    const result = await startSystemUnderTest({
      config: sut({
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`],
        ready: { url },
      }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Names the URL and both ways out.
    expect(result.message).toContain(`${url} already answers`);
    expect(result.message).toContain(`Stop the server answering at ${url}`);
    expect(result.message).toContain("reuseExisting: true");
    // Probed before spawning: nothing ran, so nothing could have bound late.
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(dir, "system-under-test.log"))).toBe(false);
  });
});

describe("on Windows", () => {
  it("refusesToStartAProcessItCouldNotStopAsAGroup", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const result = await startSystemUnderTest({
      config: sut({ command: "server.exe", ready: { url: "http://127.0.0.1:9/" } }),
      appDir: pathToFileURL(`${dir}/`),
      logPath: join(dir, "system-under-test.log"),
      deps: { platform: "win32", fetch: fetchSpy as unknown as typeof fetch },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("reuseExisting: true");
  });
});

describe("the log tail", () => {
  it("saysSoWhenTheSystemPrintedNothing", () => {
    const path = join(dir, "empty.log");
    writeFileSync(path, "");
    expect(logTail(path)).toBe("  (it printed nothing)");
  });
});

describe("the signal scope", () => {
  function fakeProcess() {
    const handlers = new Map<string, Set<() => void>>();
    const exits: number[] = [];
    return {
      exits,
      handlers,
      deps: {
        on: (signal: string, handler: () => void) => {
          if (!handlers.has(signal)) handlers.set(signal, new Set());
          handlers.get(signal)?.add(handler);
        },
        off: (signal: string, handler: () => void) => handlers.get(signal)?.delete(handler),
        exit: (code: number) => exits.push(code),
      },
      fire: (signal: string) => {
        for (const handler of handlers.get(signal) ?? []) handler();
      },
    };
  }

  it("runsEveryRegisteredCleanupToTheEndBeforeExiting: no handler cuts another short", async () => {
    const fake = fakeProcess();
    const scope = createSignalScope(fake.deps);
    const order: string[] = [];
    let releaseSessions: () => void = () => {};
    scope.register(
      () =>
        new Promise<void>((resolve) => {
          releaseSessions = () => {
            order.push("sessions torn down");
            resolve();
          };
        }),
    );
    scope.register(async () => {
      order.push("system stopped");
    });
    fake.fire("SIGINT");
    fake.fire("SIGINT");
    await Promise.resolve();
    expect(fake.exits).toEqual([]);
    releaseSessions();
    await vi.waitFor(() => expect(fake.exits).toEqual([130]));
    expect(order).toEqual(["system stopped", "sessions torn down"]);
  });

  it("aSignalMarksTheScopeStoppedAndAbortsItsSignalBeforeAnyCleanupRuns", async () => {
    const fake = fakeProcess();
    const scope = createSignalScope(fake.deps);
    const seen: { stopped: boolean; aborted: boolean }[] = [];
    scope.register(async () => {
      seen.push({ stopped: scope.stopped, aborted: scope.signal.aborted });
    });
    expect(scope.stopped).toBe(false);
    expect(scope.signal.aborted).toBe(false);
    fake.fire("SIGTERM");
    expect(scope.stopped).toBe(true);
    expect(await scope.teardown).toBe(INTERRUPTED_EXIT_CODE);
    expect(seen).toEqual([{ stopped: true, aborted: true }]);
    expect(fake.exits).toEqual([INTERRUPTED_EXIT_CODE]);
  });

  it("aCleanupRegisteredWhileTheTeardownRunsStillRunsBeforeTheExit", async () => {
    const fake = fakeProcess();
    const scope = createSignalScope(fake.deps);
    const order: string[] = [];
    scope.register(async () => {
      // Work that passed its last check just before the signal registers its
      // own teardown now; it must not be left running past the exit.
      scope.register(async () => {
        order.push("late session torn down");
      });
      order.push("system stopped");
    });
    fake.fire("SIGINT");
    await scope.teardown;
    expect(order).toEqual(["system stopped", "late session torn down"]);
    expect(fake.exits).toEqual([INTERRUPTED_EXIT_CODE]);
  });

  it("keepsItsListenersAfterASignalSoASecondCtrlCCannotKillTheTeardown", async () => {
    const fake = fakeProcess();
    const scope = createSignalScope(fake.deps);
    let release: () => void = () => {};
    const dispose = scope.register(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    fake.fire("SIGINT");
    dispose();
    expect(fake.handlers.get("SIGINT")?.size).toBe(1);
    expect(fake.handlers.get("SIGTERM")?.size).toBe(1);
    fake.fire("SIGINT");
    release();
    await scope.teardown;
    expect(fake.exits).toEqual([INTERRUPTED_EXIT_CODE]);
  });

  it("detachesItsListenersOnceNothingIsLeftToTearDown", () => {
    const fake = fakeProcess();
    const scope = createSignalScope(fake.deps);
    const disposeA = scope.register(async () => {});
    const disposeB = scope.register(async () => {});
    expect(fake.handlers.get("SIGINT")?.size).toBe(1);
    expect(fake.handlers.get("SIGTERM")?.size).toBe(1);
    disposeA();
    expect(fake.handlers.get("SIGINT")?.size).toBe(1);
    disposeB();
    expect(fake.handlers.get("SIGINT")?.size).toBe(0);
    expect(fake.handlers.get("SIGTERM")?.size).toBe(0);
  });
});
