import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { superviseSessions } from "../../../src/backends/shuru/guest/session-supervisor.js";
import {
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
  type SessionDescriptor,
} from "../../../src/backends/shuru/protocol.js";
import { sessionHelloSchema } from "../../../src/backends/shuru/wire.js";
import { generateContractBundleInto } from "../../runtime/contract-bundle.js";

// EXPERIMENTAL session reuse, guest side. The supervisor runs in this process
// with a stand-in for the `/proc` and filesystem reset (covered on its own in
// guest-reset.test.ts); each session's daemon is the shipped `dist/` entry.

const distEntry = fileURLToPath(
  new URL("../../../dist/backends/shuru/guest/daemon-entry.js", import.meta.url),
);
const reason = existsSync(distEntry) ? null : `no built dist/ at ${distEntry} — run \`pnpm build\``;

// Not a credential: the literal the isolation-attack app plants and greps for.
const CANARY = "LEAKCANARY-7f3a9c2e5b1d4f60";

const FIRST = { requestToken: "1".repeat(64), helloProof: "2".repeat(64) };
const SECOND = { requestToken: "3".repeat(64), helloProof: "4".repeat(64) };

const errorSchema = z.strictObject({ error: z.string() });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Two adjacent free ports: the supervisor's and, one up, its session daemon's. */
async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = createServer();
    await new Promise<void>((resolve) => first.listen(0, "0.0.0.0", resolve));
    const address = first.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const second = createServer();
    const pairFree = await new Promise<boolean>((resolve) => {
      second.once("error", () => resolve(false));
      second.listen(address.port + 1, "0.0.0.0", () => resolve(true));
    });
    await new Promise<void>((resolve) => first.close(() => resolve()));
    if (pairFree) {
      await new Promise<void>((resolve) => second.close(() => resolve()));
      return address.port;
    }
  }
  throw new Error("no adjacent free port pair");
}

function bootDescriptor(port: number, extra: Partial<SessionDescriptor> = {}): SessionDescriptor {
  const bundleDir = freshDir("attest-guest-rearm-bundle-");
  generateContractBundleInto(bundleDir, freshDir("attest-guest-rearm-src-"));
  return {
    protocolVersion: SESSION_PROTOCOL_VERSION,
    sessionId: "guest-rearm-first",
    port,
    bundleDir,
    artifactsDir: join(freshDir("attest-guest-rearm-artifacts-"), "artifacts"),
    env: {},
    secretNames: [],
    ...FIRST,
    ...extra,
  };
}

async function awaitHello(
  base: string,
  token: string,
): Promise<z.infer<typeof sessionHelloSchema>> {
  for (let i = 0; i < 300; i++) {
    const hello = await fetch(`${base}/hello`, {
      headers: { [SESSION_TOKEN_HEADER]: token },
    }).catch(() => undefined);
    if (hello?.status === 200) return sessionHelloSchema.parse(await hello.json());
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the daemon never answered its hello");
}

interface Supervised {
  base: string;
  resets: number;
  exits: number[];
}

async function supervise(
  options: { reset?: () => Promise<void>; extra?: Partial<SessionDescriptor> } = {},
): Promise<Supervised> {
  const port = await freePortPair();
  const state: Supervised = { base: `http://127.0.0.1:${port}`, resets: 0, exits: [] };
  const supervisor = await superviseSessions(
    bootDescriptor(port, { reuse: "vm", ...options.extra }),
    {
      entryPath: distEntry,
      exit: (code) => state.exits.push(code),
      captureBaseline: () => ({
        reset: async () => {
          state.resets += 1;
          await options.reset?.();
        },
      }),
    },
  );
  cleanups.push(() => supervisor.close());
  await awaitHello(state.base, FIRST.requestToken);
  return state;
}

function rearm(base: string, token: string): Promise<Response> {
  return fetch(`${base}/rearm`, {
    method: "POST",
    headers: { [SESSION_TOKEN_HEADER]: token, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "guest-rearm-second", env: {}, ...SECOND }),
  });
}

async function invoke(base: string, payload: Record<string, unknown>): Promise<number> {
  const res = await fetch(`${base}/invoke`, {
    method: "POST",
    headers: { [SESSION_TOKEN_HEADER]: FIRST.requestToken, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  await res.arrayBuffer();
  return res.status;
}

describe.skipIf(reason !== null)("a guest that did not opt into reuse", () => {
  it("answersNoRearmRouteAndKeepsItsSession", async () => {
    const port = await freePortPair();
    const descriptorPath = join(freshDir("attest-guest-rearm-descriptor-"), "session.json");
    writeFileSync(descriptorPath, JSON.stringify(bootDescriptor(port)));
    const daemon: ChildProcess = spawn(process.execPath, [distEntry, descriptorPath], {
      stdio: "ignore",
    });
    cleanups.push(() => void daemon.kill("SIGKILL"));
    const base = `http://127.0.0.1:${port}`;
    await awaitHello(base, FIRST.requestToken);

    expect((await rearm(base, FIRST.requestToken)).status).toBe(404);
    expect((await awaitHello(base, FIRST.requestToken)).sessionId).toBe("guest-rearm-first");
  }, 60_000);
});

describe.skipIf(reason !== null)("the supervisor of a reused guest", () => {
  it("opensTheNextSessionInANewDaemonProcessAfterOneResetAndRetiresTheOldToken", async () => {
    const vm = await supervise();
    // Only the session the guest currently holds may replace itself.
    expect((await rearm(vm.base, SECOND.requestToken)).status).toBe(401);
    expect(vm.resets).toBe(0);

    const answered = await rearm(vm.base, FIRST.requestToken);
    expect(answered.status).toBe(200);
    const next = sessionHelloSchema.parse(await answered.json());
    expect(next.sessionId).toBe("guest-rearm-second");
    expect(next.proof).toBe(SECOND.helloProof);
    expect(vm.resets).toBe(1);

    const stale = await fetch(`${vm.base}/hello`, {
      headers: { [SESSION_TOKEN_HEADER]: FIRST.requestToken },
    });
    expect(stale.status).toBe(401);
    expect((await awaitHello(vm.base, SECOND.requestToken)).sessionId).toBe("guest-rearm-second");
    expect(vm.exits).toEqual([]);
  }, 60_000);

  it("refusesToRearmAfterTheSessionExportedAPrivateValue", async () => {
    const vm = await supervise();
    const status = await invoke(vm.base, {
      address: { surface: "web", module: "greet", verb: "handOver" },
      body: { value: CANARY },
    });
    expect(status).toBe(200);

    const refused = await rearm(vm.base, FIRST.requestToken);
    expect(refused.status).toBe(409);
    expect(errorSchema.parse(await refused.json()).error).toMatch(/held a secret/);
    // Refused before anything was touched: no reset, same session still up.
    expect(vm.resets).toBe(0);
    expect((await awaitHello(vm.base, FIRST.requestToken)).sessionId).toBe("guest-rearm-first");
  }, 60_000);

  it("refusesToRearmAfterAPrivateInputEnteredTheSession", async () => {
    const vm = await supervise();
    const status = await invoke(vm.base, {
      address: { surface: "web", module: "greet", verb: "greet" },
      body: { name: "sam" },
      privateInputs: [CANARY],
    });
    expect(status).toBe(200);
    expect((await rearm(vm.base, FIRST.requestToken)).status).toBe(409);
    expect(vm.resets).toBe(0);
  }, 60_000);

  it("refusesToRearmASessionThatWasGivenSecretNames", async () => {
    const vm = await supervise({ extra: { secretNames: ["FIXTURE_API_KEY"] } });
    expect((await rearm(vm.base, FIRST.requestToken)).status).toBe(409);
    expect(vm.resets).toBe(0);
  }, 60_000);

  it("endsTheVmInsteadOfOpeningASessionWhenTheResetCannotBeProven", async () => {
    const vm = await supervise({
      reset: () => Promise.reject(new Error("guest reset: /tmp/x could not be removed")),
    });
    const failed = await rearm(vm.base, FIRST.requestToken);
    expect(failed.status).toBe(500);
    expect(errorSchema.parse(await failed.json()).error).toMatch(/could not be removed/);
    // The exit is requested once the answer is on the wire.
    for (let i = 0; i < 50 && vm.exits.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(vm.exits).toEqual([1]);
    // No session was opened in the dirty guest.
    const nobody = await fetch(`${vm.base}/hello`, {
      headers: { [SESSION_TOKEN_HEADER]: SECOND.requestToken },
    });
    expect(nobody.status).toBe(503);
  }, 60_000);
});
