import { describe, expect, it } from "vitest";

import type { SessionSpec } from "../../../src/index.js";
import { AttestError } from "../../../src/index.js";
import type { ScreencastFrame } from "../../../src/runtime/daemon.js";
import {
  Orchestrator,
  type RequestSessionOutcome,
  SessionPool,
} from "../../../src/runtime/index.js";
import { deferred, flush, manualScheduler } from "../harness.js";
import { type FakeDaemonClient, FakeProvider, timeoutEnvelope } from "./fake-provider.js";

interface Harness {
  orch: Orchestrator;
  provider: FakeProvider;
  pool: SessionPool;
  scheduler: ReturnType<typeof manualScheduler>;
}

function makeHarness(poolInit: Parameters<SessionPool["init"]>[0] = { cap: 4 }): Harness {
  const scheduler = manualScheduler();
  const pool = new SessionPool({ scheduler });
  pool.init({ queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000, ...poolInit });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool });
  return { orch, provider, pool, scheduler };
}

const BASE = "https://sut.example";
const A: { surface: "web"; module: string; verb: string } = {
  surface: "web",
  module: "home",
  verb: "load",
};

/** Registration is synchronous, but the `.then` continuations that flip the
 *  counters need a microtask. */
async function waitForQueued(pool: SessionPool, n: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (pool.stats().queued >= n) return;
    await flush();
  }
  throw new Error(`only ${pool.stats().queued}/${n} queued`);
}

function reqOk(o: RequestSessionOutcome): Extract<RequestSessionOutcome, { ok: true }> {
  if (!o.ok) throw new Error(`expected admission ok, got ${o.code}: ${o.reason}`);
  return o;
}

describe("partial start is impossible", () => {
  it("gangCannotFragmentIntoInsufficientCapacity: gang of 3 with 2 free admits none, FIFO preserved", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 3 });
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    expect(pool.stats().active).toBe(1);

    const scen = "scen_partial";
    const members = ["a", "b", "c"].map((p) =>
      orch.requestSession({ persona: p, baseUrl: BASE, gangSize: 3, scenarioInstanceId: scen }),
    );
    const trailing = orch.requestSession({ persona: "late", baseUrl: BASE });
    await waitForQueued(pool, 4);

    expect(pool.stats()).toMatchObject({ active: 1, queued: 4 });
    expect(provider.clients.size).toBe(1);
    const pending = orch.snapshot().sessions.filter((s) => s.status === "pending");
    expect(pending).toHaveLength(4);

    await orch.deleteSession(occupier.sessionId);
    const gang = await Promise.all(members);
    expect(gang.every((o) => o.ok)).toBe(true);
    expect(pool.stats()).toMatchObject({ active: 3, queued: 1 });
    // Cumulative: the fake's clients map records every provision, torn down or not.
    expect(provider.clients.size).toBe(4);

    for (const o of gang) await orch.deleteSession(reqOk(o).sessionId);
    expect(reqOk(await trailing).session.sessionId).toBeDefined();
    await orch.deleteSession(reqOk(await trailing).sessionId);
    expect(pool.stats().active).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("cross-scenario deadlock is impossible", () => {
  it("interleavedGangsNeverFragment: A and B contend at cap 2; A runs whole, B waits, then B runs whole", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 2 });
    const scenA = "scen_A";
    const scenB = "scen_B";

    // Arrivals interleave A1, B1, A2, B2; FIFO is by first-member arrival, so
    // gang A is ahead.
    const a1 = orch.requestSession({
      persona: "a1",
      baseUrl: BASE,
      gangSize: 2,
      scenarioInstanceId: scenA,
    });
    const b1 = orch.requestSession({
      persona: "b1",
      baseUrl: BASE,
      gangSize: 2,
      scenarioInstanceId: scenB,
    });
    const a2 = orch.requestSession({
      persona: "a2",
      baseUrl: BASE,
      gangSize: 2,
      scenarioInstanceId: scenA,
    });
    const b2 = orch.requestSession({
      persona: "b2",
      baseUrl: BASE,
      gangSize: 2,
      scenarioInstanceId: scenB,
    });

    const [ra1, ra2] = await Promise.all([a1, a2]);
    expect(ra1.ok && ra2.ok).toBe(true);
    await waitForQueued(pool, 2);
    expect(pool.stats()).toMatchObject({ active: 2, queued: 2 });
    expect(provider.clients.size).toBe(2);
    const active = orch.snapshot().sessions.filter((s) => s.status === "active");
    expect(active.every((s) => s.scenarioInstanceId === scenA)).toBe(true);

    await orch.deleteSession(reqOk(ra1).sessionId);
    await orch.deleteSession(reqOk(ra2).sessionId);
    const [rb1, rb2] = await Promise.all([b1, b2]);
    expect(rb1.ok && rb2.ok).toBe(true);
    expect(pool.stats()).toMatchObject({ active: 2, queued: 0 });
    expect(provider.clients.size).toBe(4);

    await orch.deleteSession(reqOk(rb1).sessionId);
    await orch.deleteSession(reqOk(rb2).sessionId);
    expect(pool.stats().active).toBe(0);
  });
});

describe("assembly timeout reaps a partial gang", () => {
  it("underAssembledGangReapedToFailed: pending members block finalize until the sweep fails them", async () => {
    const { orch, pool } = makeHarness({ cap: 4, gangAssemblyTimeoutMs: 1_000 });
    const run = orch.createRun();
    const scen = "scen_reap";
    const m1 = orch.requestSession({
      persona: "p1",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 3,
      scenarioInstanceId: scen,
      scenarioName: "Reaped scenario",
    });
    const m2 = orch.requestSession({
      persona: "p2",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 3,
      scenarioInstanceId: scen,
      scenarioName: "Reaped scenario",
    });
    await waitForQueued(pool, 2);

    const blocked = orch.finalizeRun(run.runId);
    expect(blocked).toMatchObject({ ok: false, code: "SESSIONS_NOT_TERMINAL" });
    expect(blocked.ok === false && blocked.sessionIds).toHaveLength(2);

    const reaped = pool.sweepStalledGangs(Date.now() + 10 * 60 * 1000);
    expect(reaped).toHaveLength(1);
    const [o1, o2] = await Promise.all([m1, m2]);
    expect(o1).toMatchObject({ ok: false, code: "GANG_ASSEMBLY_TIMEOUT" });
    expect(o2).toMatchObject({ ok: false, code: "GANG_ASSEMBLY_TIMEOUT" });

    const recs = orch.snapshot().sessions.filter((s) => s.scenarioInstanceId === scen);
    expect(recs).toHaveLength(2);
    expect(recs.every((s) => s.status === "failed")).toBe(true);
    expect(recs.every((s) => s.scenarioName === "Reaped scenario")).toBe(true);

    const done = orch.finalizeRun(run.runId);
    expect(done.ok).toBe(true);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
  });

  it("watchdogDrivesSweepSoAPartialGangIsReapedWithoutAManualSweep: the orchestrator's own timer reaps a stalled gang (finding .1)", async () => {
    // Nothing here calls pool.sweepStalledGangs(): the orchestrator's watchdog must.
    let now = 1_000_000;
    const clock = { now: () => now };
    let watchdogTick: (() => void) | undefined;
    const watchdogScheduler = {
      schedule(_delayMs: number, fn: () => void): () => void {
        watchdogTick = fn;
        return () => {
          watchdogTick = undefined;
        };
      },
    };
    const pool = new SessionPool({ clock, scheduler: manualScheduler() });
    pool.init({ cap: 4, gangAssemblyTimeoutMs: 1_000, queueTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    const orch = new Orchestrator({ provider, pool, clock, scheduler: watchdogScheduler });

    expect(watchdogTick).toBeDefined();

    const run = orch.createRun();
    const scen = "scen_watchdog";
    const m1 = orch.requestSession({
      persona: "p1",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 3,
      scenarioInstanceId: scen,
    });
    const m2 = orch.requestSession({
      persona: "p2",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 3,
      scenarioInstanceId: scen,
    });
    await waitForQueued(pool, 2);
    expect(orch.finalizeRun(run.runId)).toMatchObject({ ok: false, code: "SESSIONS_NOT_TERMINAL" });

    now += 10_000;
    watchdogTick?.();

    const [o1, o2] = await Promise.all([m1, m2]);
    expect(o1).toMatchObject({ ok: false, code: "GANG_ASSEMBLY_TIMEOUT" });
    expect(o2).toMatchObject({ ok: false, code: "GANG_ASSEMBLY_TIMEOUT" });

    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
    orch.dispose();
  });
});

describe("capacity-wait timeout is bounded", () => {
  it("queuedMemberTimesOutAndReleasesNoSlot: the per-member queue timer fails a capacity-blocked session", async () => {
    const { orch, pool, scheduler } = makeHarness({ cap: 1, queueTimeoutMs: 1_000 });
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const queued = orch.requestSession({ persona: "waiter", baseUrl: BASE });
    await waitForQueued(pool, 1);

    scheduler.fireAll();
    const outcome = await queued;
    expect(outcome).toMatchObject({ ok: false, code: "SESSION_QUEUE_TIMEOUT" });
    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });

    await orch.deleteSession(occupier.sessionId);
    expect(pool.stats().active).toBe(0);
  });
});

describe("cancellation after admission never provisions an abandoned session", () => {
  it("sharedSignalAbortDoesNotProvisionTheSingletonAdmittedByCancellingItsHeadGang", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 2 });
    try {
      const otherRun = orch.createRun();
      const occupier = reqOk(
        await orch.requestSession({ persona: "occupier", baseUrl: BASE, runId: otherRun.runId }),
      );
      const cancelledRun = orch.createRun();
      const controller = new AbortController();
      const members = ["first", "second"].map((persona) =>
        orch.requestSession({
          persona,
          baseUrl: BASE,
          runId: cancelledRun.runId,
          scenarioInstanceId: "blocked-gang",
          gangSize: 2,
          signal: controller.signal,
        }),
      );
      const singleton = orch.requestSession({
        persona: "cancelled-singleton",
        baseUrl: BASE,
        runId: cancelledRun.runId,
        signal: controller.signal,
      });
      const unrelated = orch.requestSession({
        persona: "unrelated",
        baseUrl: BASE,
        runId: otherRun.runId,
      });
      expect(pool.stats()).toEqual({ cap: 2, active: 1, queued: 4 });

      // Removing the final head-gang member pumps the singleton BEFORE abort
      // dispatch reaches its listener, which admission has already detached.
      controller.abort();
      const cancelled = await Promise.all([...members, singleton]);
      for (const outcome of cancelled) {
        expect(outcome).toMatchObject({ ok: false, code: "REQUEST_ABORTED" });
        expect(orch.getSession(outcome.sessionId)).toMatchObject({ status: "failed" });
        await orch.deleteSession(outcome.sessionId, { outcome: "failed" });
        await orch.deleteSession(outcome.sessionId);
      }
      const survivor = reqOk(await unrelated);
      expect(provider.provisionedSpecs.map((spec) => spec.persona)).toEqual([
        "occupier",
        "unrelated",
      ]);
      // Repeated cleanup must not return a slot held by either unrelated session.
      expect(pool.stats()).toEqual({ cap: 2, active: 2, queued: 0 });
      expect(provider.teardownCount).toBe(0);
      expect(orch.finalizeRun(cancelledRun.runId)).toMatchObject({
        ok: true,
        run: { finalizeStatus: "failed" },
      });
      await orch.deleteSession(occupier.sessionId, { outcome: "passed" });
      await orch.deleteSession(survivor.sessionId, { outcome: "passed" });
      expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
      expect(orch.finalizeRun(otherRun.runId)).toMatchObject({
        ok: true,
        run: { finalizeStatus: "passed" },
      });
    } finally {
      orch.dispose();
    }
  });

  it("runClosedWhileQueuedNeverProvisionsAndReturnsItsSlotToAnotherRun", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    try {
      const otherRun = orch.createRun();
      const occupier = reqOk(
        await orch.requestSession({ persona: "occupier", baseUrl: BASE, runId: otherRun.runId }),
      );
      const closedRun = orch.createRun();
      const queued = orch.requestSession({
        persona: "closed-run",
        baseUrl: BASE,
        runId: closedRun.runId,
      });
      const unrelated = orch.requestSession({
        persona: "unrelated",
        baseUrl: BASE,
        runId: otherRun.runId,
      });
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 2 });
      orch.abortRun(closedRun.runId);
      await orch.deleteSession(occupier.sessionId, { outcome: "passed" });

      const refused = await queued;
      const survivor = reqOk(await unrelated);
      expect(provider.provisionedSpecs.map((spec) => spec.persona)).toEqual([
        "occupier",
        "unrelated",
      ]);
      expect(refused).toMatchObject({ ok: false, code: "RUN_CLOSED" });
      expect(orch.getSession(refused.sessionId)).toMatchObject({
        status: "failed",
        failureReason: `run ${closedRun.runId} closed before the session started`,
      });
      await orch.deleteSession(refused.sessionId);
      await orch.deleteSession(refused.sessionId);
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
      expect(provider.teardownCount).toBe(1);
      expect(orch.getRun(closedRun.runId)?.finalizeStatus).toBe("aborted");
      expect((await orch.invoke(survivor.sessionId, A)).status).toBe("completed");
      await orch.deleteSession(survivor.sessionId, { outcome: "passed" });
      expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
      expect(orch.finalizeRun(otherRun.runId)).toMatchObject({
        ok: true,
        run: { finalizeStatus: "passed" },
      });
    } finally {
      orch.dispose();
    }
  });
});

describe("single persona is a gang of one", () => {
  it("singletonAdmitsAndInvokesOnTheGangCodePath: no special-casing for a lone persona", async () => {
    const { orch, pool } = makeHarness({ cap: 2 });
    const outcome = reqOk(await orch.requestSession({ persona: "solo", baseUrl: BASE }));
    expect(orch.getSession(outcome.sessionId)?.status).toBe("active");
    expect(pool.stats()).toMatchObject({ cap: 2, active: 1 });

    const env = await orch.invoke(outcome.sessionId, A);
    expect(env.status).toBe("completed");

    await orch.deleteSession(outcome.sessionId);
    expect(pool.stats().active).toBe(0);
  });
});

describe("finalize honors caller-asserted verdicts", () => {
  it("handsTheScenarioVerdictToTheBackend, which may keep a substrate only after a pass", async () => {
    const seen: unknown[] = [];
    const fake = new FakeProvider();
    const orch = new Orchestrator({
      provider: {
        capabilities: fake.capabilities,
        provision: async (spec) => {
          const session = await fake.provision(spec);
          return {
            ...session,
            teardown: (outcome) => {
              seen.push(outcome);
              return session.teardown();
            },
          };
        },
      },
    });
    for (const outcome of ["passed", "failed", undefined] as const) {
      const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
      await orch.deleteSession(s.sessionId, outcome === undefined ? {} : { outcome });
    }
    expect(seen).toEqual(["passed", "failed", undefined]);
  });

  it("sessionEndsCleanButScenarioFailed: business verdict is separate from lifecycle status", async () => {
    const { orch } = makeHarness({ cap: 2 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));

    const view = await orch.deleteSession(s.sessionId, {
      outcome: "failed",
      reason: "assertion X did not hold",
    });
    expect(view.status).toBe("ended");
    expect(view.scenarioOutcome).toBe("failed");
    expect(view.scenarioOutcomeReason).toBe("assertion X did not hold");

    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
    expect(done.ok && done.run.summary).toMatchObject({
      scenarios: { total: 1, cleanlyEnded: 1, failed: 0 },
    });
  });

  it("callerAssertedRunVerdictWinsOverDerivation: an explicit mixed verdict is honored", async () => {
    const { orch } = makeHarness({ cap: 2 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
    const done = orch.finalizeRun(run.runId, { status: "mixed", reason: "some flaky" });
    expect(done.ok && done.run.finalizeStatus).toBe("mixed");
    expect(done.ok && done.run.finalizeReason).toBe("some flaky");
  });

  it("allCleanAndPassedDerivesPassed: the happy derivation", async () => {
    const { orch } = makeHarness({ cap: 2 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("passed");
  });
});

describe("invalid-session teardown removes capacity", () => {
  it("invalidatedSessionIsTornDownReleasesSlotAndRejectsFurtherInvokes", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    // Models the daemon's respond-before-drain path: an invoke returns a timeout
    // envelope and flips the daemon invalid.
    provider.onProvision = (client: FakeDaemonClient) => {
      client.invokeImpl = async () => {
        client.markInvalid();
        return timeoutEnvelope();
      };
    };
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    expect(pool.stats().active).toBe(1);

    const env = await orch.invoke(s.sessionId, A);
    expect(env.status).toBe("timeout");
    expect(provider.teardownCount).toBe(1);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(s.sessionId)?.status).toBe("failed");

    await expect(orch.invoke(s.sessionId, A)).rejects.toBeInstanceOf(AttestError);

    const fresh = reqOk(await orch.requestSession({ persona: "q", baseUrl: BASE }));
    expect(orch.getSession(fresh.sessionId)?.status).toBe("active");
    await orch.deleteSession(fresh.sessionId);
  });

  it("invokeThrowIsTornDownReleasesSlotAndRejectsFurtherInvokes: the daemon rejects the invoke once invalid", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    // Here the daemon throws on invoke instead of responding before the drain.
    provider.onProvision = (client: FakeDaemonClient) => {
      client.invokeImpl = async () => {
        throw new Error("invoke capped: verb timed out and could not drain");
      };
    };
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    expect(pool.stats().active).toBe(1);

    await expect(orch.invoke(s.sessionId, A)).rejects.toBeInstanceOf(Error);
    expect(provider.teardownCount).toBe(1);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(s.sessionId)?.status).toBe("failed");

    await expect(orch.invoke(s.sessionId, A)).rejects.toBeInstanceOf(AttestError);

    const fresh = reqOk(await orch.requestSession({ persona: "q", baseUrl: BASE }));
    expect(orch.getSession(fresh.sessionId)?.status).toBe("active");
    await orch.deleteSession(fresh.sessionId);
  });

  it("daemonAlreadyInvalidBeforeInvokeIsReapedAndRejects: the pre-invoke health gate tears down and never calls the daemon", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    const client = provider.clients.get(s.sessionId);
    if (!client) throw new Error("expected a provisioned client");
    let invokeCalls = 0;
    client.invokeImpl = async () => {
      invokeCalls += 1;
      return timeoutEnvelope();
    };
    client.markInvalid();

    await expect(orch.invoke(s.sessionId, A)).rejects.toBeInstanceOf(AttestError);
    expect(invokeCalls).toBe(0);
    expect(provider.teardownCount).toBe(1);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(s.sessionId)?.status).toBe("failed");
  });
});

// ---------------------------------------------------------------------------

describe("provision failure fails only this member", () => {
  it("provisionSpawnFailureReleasesSlotAndMarksFailed: a fresh session admits on the freed slot", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 1 });
    provider.failNextProvision = "spawn failed: backend refused";
    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE });

    expect(outcome).toMatchObject({ ok: false, code: "SESSION_PROVISION_FAILED" });
    const view = orch.getSession(outcome.sessionId);
    expect(view?.status).toBe("failed");
    expect(view?.failureReason).toBe("spawn failed: backend refused");
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    const fresh = reqOk(await orch.requestSession({ persona: "q", baseUrl: BASE }));
    expect(orch.getSession(fresh.sessionId)?.status).toBe("active");
    await orch.deleteSession(fresh.sessionId);
  });

  it("provisionFailureRedactsApprovedSecretFromReason: a provision error embedding an env-binding secret is scrubbed", async () => {
    // An opaque token with no credential shape, so only value masking removes it.
    // The core masks the env values it resolved; a secret value is the adapter's
    // to scrub (ADR-004 D5).
    const SECRET = "OPAQUEPROVSECRET5566778899";
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.failNextProvision = `backend refused: bad token ${SECRET}`;
    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      env: { FIXTURE_API_KEY: SECRET },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.reason).not.toContain(SECRET);
    expect(outcome.reason).toContain("<redacted-secret>");
    const view = orch.getSession(outcome.sessionId);
    expect(view?.failureReason).not.toContain(SECRET);
    expect(view?.failureReason).toContain("<redacted-secret>");
    // Negative control: with no env value the same token survives, so the
    // redaction above comes from the plain-env channel.
    provider.failNextProvision = `backend refused: bad token ${SECRET}`;
    const leaked = await orch.requestSession({ persona: "q", baseUrl: BASE });
    expect(leaked.ok).toBe(false);
    if (leaked.ok) throw new Error("unreachable");
    expect(leaked.reason).toContain(SECRET);
  });

  it("provisionErrorReachesFailureReasonWithCoreHeldEnvValuesMasked", async () => {
    // The value matches no credential shape, so only exact masking removes it.
    // The core does not withhold the message when the session declares a secret
    // name: masking adapter-resolved values is the adapter's job
    // (`redactAdapterError`).
    const CORE_HELD = "OPAQUECOREENVVALUE998877";
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.failNextProvision = `vm refused to boot: image "attest-base" not found (env ${CORE_HELD})`;
    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      secretNames: ["API_TOKEN"],
      env: { FEATURE_TIER: CORE_HELD },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.reason).toContain('image "attest-base" not found');
    expect(outcome.reason).not.toContain(CORE_HELD);
    expect(outcome.reason).toContain("<redacted-secret>");
  });

  it("gangMemberProvisionFailureLeavesSiblingsUnaffected: only the failing member fails", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 4 });
    const scen = "scen_provfail";
    provider.failNextProvision = "spawn failed: one member";
    const members = ["a", "b", "c"].map((p) =>
      orch.requestSession({ persona: p, baseUrl: BASE, gangSize: 3, scenarioInstanceId: scen }),
    );
    const results = await Promise.all(members);

    const failed = results.filter((r) => !r.ok);
    const ok = results.filter((r) => r.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ ok: false, code: "SESSION_PROVISION_FAILED" });
    expect(ok).toHaveLength(2);
    expect(pool.stats()).toMatchObject({ active: 2 });
    for (const s of ok) {
      expect(orch.getSession((s as { sessionId: string }).sessionId)?.status).toBe("active");
    }
    for (const s of ok) await orch.deleteSession((s as { sessionId: string }).sessionId);
  });
});

// ---------------------------------------------------------------------------

describe("delete during provision preserves the caller verdict and the cap", () => {
  it("deleteThenProvisionFailureKeepsTheEndedPassedVerdict: the catch does not resurrect a deleted session to failed", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 1 });
    const gate = deferred<void>();
    provider.provisionGate = gate.promise;
    provider.failNextProvision = "spawn failed after delete";
    const reqP = orch.requestSession({ persona: "p", baseUrl: BASE });
    const starting = await waitForStarting(orch);

    const deleted = await orch.deleteSession(starting.sessionId, { outcome: "passed" });
    expect(deleted.status).toBe("ended");
    expect(deleted.scenarioOutcome).toBe("passed");

    gate.resolve();
    const outcome = await reqP;
    expect(outcome.ok).toBe(true);
    const view = orch.getSession(starting.sessionId);
    expect(view?.status).toBe("ended");
    expect(view?.scenarioOutcome).toBe("passed");
    expect(view?.failureReason).toBeUndefined();
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
  });

  it("deleteMidProvisionDefersSlotReleaseUntilProvisionSettles: a queued admit cannot oversubscribe the cap", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 1 });
    const gate = deferred<void>();
    provider.provisionGate = gate.promise; // gates ONLY session A (one-shot)

    const aP = orch.requestSession({ persona: "a", baseUrl: BASE });
    const a = await waitForStarting(orch);
    expect(pool.stats()).toMatchObject({ cap: 1, active: 1 });

    let bResolved = false;
    const bP = orch.requestSession({ persona: "b", baseUrl: BASE }).then((r) => {
      bResolved = true;
      return r;
    });
    await waitForQueued(pool, 1);

    await orch.deleteSession(a.sessionId);
    await flush();
    expect(bResolved).toBe(false);
    expect(pool.stats()).toMatchObject({ cap: 1, active: 1, queued: 1 });

    gate.resolve();
    const rb = reqOk(await bP);
    expect(bResolved).toBe(true);
    expect(orch.getSession(rb.sessionId)?.status).toBe("active");
    expect(provider.teardownCount).toBe(1);
    expect(pool.stats()).toMatchObject({ cap: 1, active: 1 });

    await orch.deleteSession(rb.sessionId);
    await reqP_settle(aP);
    expect(pool.stats().active).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("caller-asserted outcome is last-write-wins", () => {
  it("laterPassedOutcomeClearsAStaleFailureReason: no phantom reason survives the correction", async () => {
    const { orch } = makeHarness({ cap: 2 });
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));

    await orch.deleteSession(s.sessionId, { outcome: "failed", reason: "assertion X failed" });
    const corrected = await orch.deleteSession(s.sessionId, { outcome: "passed" });
    expect(corrected.scenarioOutcome).toBe("passed");
    expect(corrected.scenarioOutcomeReason).toBeUndefined();
    expect(orch.getSession(s.sessionId)?.scenarioOutcomeReason).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------

describe("derived run verdict never greens an unverified scenario", () => {
  it("sessionEndedWithNoAssertedOutcomeDerivesFailedNotPassed", async () => {
    const { orch } = makeHarness({ cap: 2 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));

    const view = await orch.deleteSession(s.sessionId);
    expect(view.status).toBe("ended");
    expect(view.scenarioOutcome).toBeUndefined();

    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe("teardown failure marks the session failed, not cleanly ended", () => {
  it("providerTeardownThrowMarksSessionFailedReleasesSlotAndFailsTheRun", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 1 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));
    expect(pool.stats().active).toBe(1);

    // Deleted with a passed verdict so only the teardown throw can flip the run
    // off `passed`.
    provider.failNextTeardown = "vm kill timed out";
    const view = await orch.deleteSession(s.sessionId, { outcome: "passed" });

    expect(view.status).toBe("failed");
    expect(view.failureReason).toContain("teardown failed");
    expect(view.failureReason).toContain("vm kill timed out");
    expect(view.scenarioOutcome).toBe("passed");

    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });

    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
  });

  it("failedTeardownIsRetriedByALaterDeleteSoTheSubstrateIsNotLeakedForever", async () => {
    // Driven through deleteSession, the path a run takes, so a short-circuit on
    // the terminal record that skips the retry fails it.
    const { orch, provider } = makeHarness({ cap: 1 });
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));

    provider.failNextTeardown = "EPERM: cannot kill the VM";
    const failed = await orch.deleteSession(s.sessionId, { outcome: "passed" });
    expect(failed.status).toBe("failed");
    // `teardownCount` counts ATTEMPTS; only `reaped` says the substrate is gone.
    expect(provider.teardownCount).toBe(1);
    expect(provider.reaped.has(s.sessionId)).toBe(false);

    const retried = await orch.deleteSession(s.sessionId);
    expect(provider.teardownCount).toBe(2);
    expect(provider.reaped.has(s.sessionId)).toBe(true);
    // A successful reap does not rewrite the verdict: the session's lifecycle
    // did break.
    expect(retried.status).toBe("failed");
    expect(retried.scenarioOutcome).toBe("passed");

    await orch.deleteSession(s.sessionId);
    expect(provider.teardownCount).toBe(2);
  });

  it("concurrentDeletesDuringAFailingTeardownRunOneAttemptNotTwo", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    provider.failNextTeardown = "EPERM: cannot kill the VM";
    const [first, concurrent] = await Promise.all([
      orch.deleteSession(s.sessionId),
      orch.deleteSession(s.sessionId),
    ]);
    expect(provider.teardownCount).toBe(1);
    expect(first.status).toBe("failed");
    expect(concurrent.status).toBe("ending");
    await orch.deleteSession(s.sessionId);
    expect(provider.reaped.has(s.sessionId)).toBe(true);
  });

  it("finalizeDuringInFlightTeardownBlocksInsteadOfLockingInFalseGreen", async () => {
    const { orch, pool, provider } = makeHarness({ cap: 1 });
    const run = orch.createRun();
    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId }));

    // deleteSession runs synchronously up to the teardown await, where the
    // record is held non-terminal (`ending`).
    provider.failNextTeardown = "vm kill timed out";
    const deleting = orch.deleteSession(s.sessionId, { outcome: "passed" });

    expect(orch.getSession(s.sessionId)?.status).toBe("ending");
    const premature = orch.finalizeRun(run.runId);
    expect(premature.ok).toBe(false);
    expect(!premature.ok && premature.code).toBe("SESSIONS_NOT_TERMINAL");

    const view = await deleting;
    expect(view.status).toBe("failed");
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    const done = orch.finalizeRun(run.runId);
    expect(done.ok && done.run.finalizeStatus).toBe("failed");
  });

  it("teardownFailureReasonIsPlainEnvMasked: a config value quoted by a broken teardown never reaches the report", async () => {
    // `failureReason` is persisted into run-report.json and printed by the CLI
    // with no redaction downstream.
    const CORE_HELD = "OPAQUECOREENVVALUE998877";
    const { orch, provider } = makeHarness({ cap: 1 });
    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, env: { FEATURE_TIER: CORE_HELD } }),
    );

    provider.failNextTeardown = `vm kill timed out (FEATURE_TIER=${CORE_HELD})`;
    const view = await orch.deleteSession(s.sessionId, { outcome: "passed" });

    expect(view.status).toBe("failed");
    expect(view.failureReason).not.toContain(CORE_HELD);
    expect(view.failureReason).toContain("<redacted-secret>");
    expect(view.failureReason).toContain("vm kill timed out");
    expect(orch.getSession(s.sessionId)?.failureReason).not.toContain(CORE_HELD);
    expect(
      orch.snapshot().sessions.find((x) => x.sessionId === s.sessionId)?.failureReason,
    ).not.toContain(CORE_HELD);
  });

  it("teardownFailureKeepsItsDiagnosticEvenWhenTheSessionDeclaresSecretNames", async () => {
    // A teardown failure is the operator's only signal that a VM may still be
    // running.
    const { orch, provider } = makeHarness({ cap: 1 });
    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, secretNames: ["API_TOKEN"] }),
    );

    provider.failNextTeardown = "vm 12ab refused SIGKILL after 30s";
    const view = await orch.deleteSession(s.sessionId, { outcome: "passed" });

    expect(view.failureReason).toContain("vm 12ab refused SIGKILL after 30s");
  });

  it("invokeRejectionIsPlainEnvMaskedAndNotReRaisedRaw: the adapter's third error channel gets the same treatment", async () => {
    // The daemon client is adapter code (ADR-004 decision 9), so an invoke
    // rejection can quote a value. It lands in `failureReason` and, via the
    // re-raised error, in the runner's persisted step reason.
    const CORE_HELD = "OPAQUECOREENVVALUE998877";
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.onProvision = (client: FakeDaemonClient) => {
      client.invokeImpl = async () => {
        throw new Error(`guest connection reset (FEATURE_TIER=${CORE_HELD})`);
      };
    };
    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, env: { FEATURE_TIER: CORE_HELD } }),
    );

    const rejection = await orch.invoke(s.sessionId, A).then(
      () => {
        throw new Error("expected the invoke to reject");
      },
      (e: unknown) => e as Error,
    );

    expect(rejection.message).not.toContain(CORE_HELD);
    expect(rejection.message).toContain("<redacted-secret>");
    expect(rejection.message).toContain("guest connection reset");
    // The unmasked original must not ride on `.cause`.
    expect((rejection as Error & { cause?: unknown }).cause).toBeUndefined();

    const view = orch.getSession(s.sessionId);
    expect(view?.status).toBe("failed");
    expect(view?.failureReason).not.toContain(CORE_HELD);
    expect(view?.failureReason).toContain("guest connection reset");
  });

  it("preparationRejectionMasksPlainEnvBeforeDiagnosticsAndStoredFailureReason", async () => {
    const value = "OPAQUEPREPARATIONVALUE998877";
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.onProvision = (client) => {
      client.prepareImpl = async () => {
        throw new Error(`cleanup failed for ${value}`);
      };
    };
    const session = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, env: { FEATURE_TIER: value } }),
    );
    const result = await orch.prepareSessionForCollection(session.sessionId);
    expect(result.diagnostics[0]?.code).toBe("attest.session.prepare-failed");
    expect(result.diagnostics[0]?.message).toBe("cleanup failed for <redacted-secret>");
    const final = await orch.deleteSession(session.sessionId);
    expect(final.status).toBe("failed");
    expect(final.failureReason).toBe("cleanup failed for <redacted-secret>");
  });

  it("invokeRejectionKeepsItsDiagnosticEvenWhenTheSessionDeclaresSecretNames", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.onProvision = (client: FakeDaemonClient) => {
      client.invokeImpl = async () => {
        throw new Error("guest vm 12ab exited during verb dispatch");
      };
    };
    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, secretNames: ["STRIPE_KEY"] }),
    );

    const rejection = await orch.invoke(s.sessionId, A).then(
      () => {
        throw new Error("expected the invoke to reject");
      },
      (e: unknown) => e as Error,
    );

    expect(rejection.message).toContain("guest vm 12ab exited during verb dispatch");
  });
});

// ---------------------------------------------------------------------------

describe("a declared allowlist is refused by a backend that cannot enforce one", () => {
  it("nonEnforcingBackendPlusDeclaredHostsFailsTheSessionWithTheGapNamed", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      allowHosts: ["api.example.com"],
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_ENFORCE_ALLOWLIST");
    expect(outcome.reason).toContain("api.example.com");
    expect(outcome.reason).toContain("enforcesNetworkAllowlist");
    expect(outcome.reason).toContain("remedy");
    // Refused before admission: no pool slot and no session record.
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(outcome.sessionId)).toBeUndefined();
  });

  it("nonEnforcingBackendWithNoDeclarationRunsAndTheCapabilityIsReadableForTheReport", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };

    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    expect(orch.backendCapabilities().enforcesNetworkAllowlist).toBe(false);
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("anAdapterThatDeclaresNothingIsTreatedAsNonEnforcing: silence is never credited as a guarantee", async () => {
    // A third-party adapter compiled against an older copy of the package has no
    // `capabilities` field; silence reads as "does not enforce".
    const provider = new FakeProvider();
    // biome-ignore lint/performance/noDelete: modeling an adapter without the field at all
    delete (provider as { capabilities?: unknown }).capabilities;
    const orch = new Orchestrator({ provider });

    expect(orch.backendCapabilities().enforcesNetworkAllowlist).toBe(false);
    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      allowHosts: ["api.example.com"],
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_ENFORCE_ALLOWLIST");
    orch.dispose();
  });

  it("enforcingBackendReceivesTheDeclaredHosts: the amendment does not disturb the normal path", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };

    const s = reqOk(
      await orch.requestSession({
        persona: "p",
        baseUrl: BASE,
        allowHosts: ["api.example.com"],
      }),
    );
    expect(specs[0]?.allowHosts).toEqual(["api.example.com"]);
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("allowAllHostsIsRefusedByANonEnforcingBackendExactlyLikeAList", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      allowAllHosts: true,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_ENFORCE_ALLOWLIST");
    expect(outcome.reason).toContain("allowAllHosts");
    expect(outcome.reason).toContain("enforcesNetworkAllowlist");
    expect(outcome.reason).toContain("remedy");
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(outcome.sessionId)).toBeUndefined();
  });

  it("enforcingBackendReceivesTheAllowAllGrantOnTheSpec", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };

    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, allowAllHosts: true }),
    );
    expect(specs[0]?.allowAllHosts).toBe(true);
    expect(specs[0]?.allowHosts).toEqual([]);
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("bothNetworkPosturesAtOnceAreRefusedAsAMalformedRequestEvenOnAnEnforcingBackend", async () => {
    // The default harness backend enforces allowlists, which proves this gate
    // fires before either capability gate could credit a posture.
    const { orch, pool } = makeHarness({ cap: 1 });

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      allowHosts: ["api.example.com"],
      allowAllHosts: true,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("INVALID_NETWORK_REQUEST");
    expect(outcome.reason).toContain("mutually exclusive");
    expect(outcome.reason).toContain("api.example.com");
    expect(outcome.reason).toContain("remedy");
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(outcome.sessionId)).toBeUndefined();
  });

  it("providerProvisioningDiagnosticsSurfaceOnTheSessionView", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.provisionDiagnostics = [
      {
        severity: "info",
        code: "attest.backend.fake.substrate-version",
        message: "session substrate: fake 1.2.3",
      },
    ];

    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    expect(orch.getSession(s.sessionId)?.provisionDiagnostics).toEqual(
      provider.provisionDiagnostics,
    );
    // Still readable after deletion: the runner folds these into the scenario
    // report after it deletes the session.
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
    expect(orch.getSession(s.sessionId)?.provisionDiagnostics).toEqual(
      provider.provisionDiagnostics,
    );
  });
});

// ---------------------------------------------------------------------------

describe("executor packages reach only a backend that stages them", () => {
  const packages = [
    {
      name: "@acme/attest-greeter",
      version: "1.0.0",
      files: [{ path: "package.json", content: { kind: "text" as const, text: "{}" } }],
    },
  ];

  it("refusesPackagesOnANonDeclaringBackendBeforeProvisioning: naming the package and the capability", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      executorPackages: packages,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_STAGE_EXECUTOR_PACKAGES");
    expect(outcome.reason).toContain("@acme/attest-greeter");
    expect(outcome.reason).toContain("supportsExecutorPackages");
    expect(provider.clients.size).toBe(0);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
  });

  it("handsADeclaringBackendThePackagesVerbatim", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.capabilities = { ...provider.capabilities, supportsExecutorPackages: true };
    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };
    const s = reqOk(
      await orch.requestSession({ persona: "p", baseUrl: BASE, executorPackages: packages }),
    );
    expect(specs[0]?.executorPackages).toEqual(packages);
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });
});

describe("a real-browser request is refused by a non-declaring backend", () => {
  it("realModeAgainstNonDeclaringBackendRefusedBeforeProvisioning", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 1 });
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      browser: { mode: "real" },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_LAUNCH_REAL_BROWSER");
    expect(outcome.reason).toContain("supportsRealBrowser");
    expect(outcome.reason).toContain("--dry-run");
    expect(outcome.reason).toContain("remedy");
    expect(outcome.reason).toContain('"orchestrator-test-fake"');
    expect(provider.clients.size).toBe(0);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    expect(orch.getSession(outcome.sessionId)).toBeUndefined();
  });

  it("anAdapterThatDeclaresNothingIsNeverCreditedWithABrowser", async () => {
    const provider = new FakeProvider();
    // biome-ignore lint/performance/noDelete: modeling an adapter without the field at all
    delete (provider as { capabilities?: unknown }).capabilities;
    const orch = new Orchestrator({ provider });

    expect(orch.backendCapabilities().supportsRealBrowser).toBe(false);
    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      browser: { mode: "real" },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.code).toBe("BACKEND_CANNOT_LAUNCH_REAL_BROWSER");
    orch.dispose();
  });

  it("declaringBackendReceivesTheBrowserFieldVerbatim: the gate does not disturb the normal path", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };

    const s = reqOk(
      await orch.requestSession({
        persona: "p",
        baseUrl: BASE,
        browser: { mode: "real" },
      }),
    );
    expect(specs[0]?.browser).toEqual({ mode: "real" });
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("absenceMeansSimulatedAndIsNeverSerialized: no browser field on the spec of a plain request", async () => {
    const { orch, provider } = makeHarness({ cap: 1 });
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };
    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };

    const s = reqOk(await orch.requestSession({ persona: "p", baseUrl: BASE }));
    expect(specs).toHaveLength(1);
    expect("browser" in (specs[0] ?? {})).toBe(false);
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });
});

// ---------------------------------------------------------------------------

describe("artifact collection survives teardown (evidence path)", () => {
  it("collectArtifactsReturnsClientRetrievedEvidenceGroupedBySessionAfterTeardown", async () => {
    const { orch, provider } = makeHarness({ cap: 4 });
    const run = orch.createRun();
    provider.onProvision = (client, spec) => {
      client.setArtifacts([
        { id: `${spec.persona}/console.log`, name: "console.log", kind: "log", bytes: 7 },
      ]);
      client.setArtifactContent(`${spec.persona}/console.log`, `${spec.persona}!`);
      client.setInventory([{ surface: "web", module: "home", verb: "load" }]);
    };
    const a = reqOk(await orch.requestSession({ persona: "pa", baseUrl: BASE, runId: run.runId }));
    const b = reqOk(await orch.requestSession({ persona: "pb", baseUrl: BASE, runId: run.runId }));

    expect(orch.inventory(a.sessionId)).toEqual([{ surface: "web", module: "home", verb: "load" }]);

    await orch.deleteSession(a.sessionId, { outcome: "passed" });
    await orch.deleteSession(b.sessionId, { outcome: "passed" });

    expect(orch.sessionArtifacts(a.sessionId)).toEqual([
      { id: "pa/console.log", name: "console.log", kind: "log", bytes: 7 },
    ]);
    expect(
      new TextDecoder().decode(await orch.readSessionArtifact(a.sessionId, "pa/console.log")),
    ).toBe("pa!");
    expect(orch.inventory(a.sessionId)).toEqual([{ surface: "web", module: "home", verb: "load" }]);

    const collected = orch.collectArtifacts(run.runId);
    expect(collected).toHaveLength(2);
    const bySession = new Map(collected.map((c) => [c.sessionId, c.artifacts]));
    expect(bySession.get(a.sessionId)).toEqual([
      { id: "pa/console.log", name: "console.log", kind: "log", bytes: 7 },
    ]);
    expect(bySession.get(b.sessionId)).toEqual([
      { id: "pb/console.log", name: "console.log", kind: "log", bytes: 7 },
    ]);
  });
});

// ---------------------------------------------------------------------------

describe("a session's live screencast is opened through the orchestrator", () => {
  const framesFrom = (data: string[]): AsyncIterable<ScreencastFrame> => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<ScreencastFrame> {
      let seq = 0;
      for (const d of data) {
        yield { ts: new Date(0).toISOString(), seq: seq++, data: d, width: 8, height: 6 };
      }
    },
  });

  it("anActiveSessionsFramesReachTheCallerWithTheAbortSignalItPassedIn", async () => {
    const { orch, provider } = makeHarness({ cap: 2 });
    const signals: AbortSignal[] = [];
    provider.onProvision = (client) => {
      client.openScreencast = async (signal) => {
        signals.push(signal);
        return framesFrom(["AQID", "BAUG"]);
      };
    };
    const s = reqOk(await orch.requestSession({ persona: "watched", baseUrl: BASE }));

    const controller = new AbortController();
    const stream = await orch.openSessionScreencast(s.sessionId, controller.signal);
    expect(stream).not.toBeNull();

    const seen: string[] = [];
    for await (const frame of stream as AsyncIterable<ScreencastFrame>) seen.push(frame.data);
    expect(seen).toEqual(["AQID", "BAUG"]);
    // Aborting the caller's signal is the whole stop mechanism, so it must
    // reach the adapter unwrapped.
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBe(controller.signal);

    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("aBackendWithNoLiveViewAnswersNullInsteadOfClaimingOne", async () => {
    // The default fake client does not define `openScreencast`.
    const { orch } = makeHarness({ cap: 2 });
    const s = reqOk(await orch.requestSession({ persona: "blind", baseUrl: BASE }));
    expect(await orch.openSessionScreencast(s.sessionId, new AbortController().signal)).toBeNull();
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("anUnknownOrFinishedSessionIsNullNotAThrow", async () => {
    // A throw would turn a mistyped dashboard route into a server error.
    const { orch, provider } = makeHarness({ cap: 2 });
    let opens = 0;
    provider.onProvision = (client) => {
      client.openScreencast = async () => {
        opens += 1;
        return framesFrom(["AQID"]);
      };
    };
    const signal = new AbortController().signal;
    expect(await orch.openSessionScreencast("never-existed", signal)).toBeNull();

    const s = reqOk(await orch.requestSession({ persona: "over", baseUrl: BASE }));
    await orch.deleteSession(s.sessionId, { outcome: "passed" });
    // The handle is retained after teardown, so the status has to decide this.
    expect(await orch.openSessionScreencast(s.sessionId, signal)).toBeNull();
    expect(opens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe("session spec forwarding to the provider", () => {
  it("provisionReceivesPersonaScenarioIdentityPlainEnvAndSecretNamesOnly", async () => {
    const scheduler = manualScheduler();
    const pool = new SessionPool({ scheduler });
    pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    const orch = new Orchestrator({ provider, pool });
    const run = orch.createRun();

    let captured: SessionSpec | undefined;
    provider.onProvision = (_client, spec) => {
      captured = spec;
    };

    const s = reqOk(
      await orch.requestSession({
        persona: "shopper",
        baseUrl: BASE,
        runId: run.runId,
        scenarioInstanceId: "scen_spec",
        scenarioName: "Checkout",
        env: { FEATURE_TIER: "pro" },
        secretNames: ["API_TOKEN"],
      }),
    );

    expect(captured).toBeDefined();
    expect(captured?.sessionId).toBe(s.sessionId);
    expect(captured?.persona).toBe("shopper");
    expect(captured?.baseUrl).toBe(BASE);
    expect(captured?.runId).toBe(run.runId);
    expect(captured?.scenarioInstanceId).toBe("scen_spec");
    expect(captured?.scenarioName).toBe("Checkout");
    expect(captured?.env).toEqual({ FEATURE_TIER: "pro" });
    expect(captured?.secretNames).toEqual(["API_TOKEN"]);
    expect(captured?.allowHosts).toEqual([]);
    // Pins the whole key surface: a host path or credential value reintroduced
    // under any name fails here (ADR-004 decisions 5 and 9).
    expect(Object.keys(captured ?? {}).sort()).toEqual([
      "allowHosts",
      "baseUrl",
      "env",
      "files",
      "persona",
      "runId",
      "scenarioInstanceId",
      "scenarioName",
      "secretNames",
      "sessionId",
    ]);

    await orch.deleteSession(s.sessionId, { outcome: "passed" });
  });

  it("provisionReceivesTheDeclaredAllowlistAndAnEmptyOneByDefault", async () => {
    // The list must be present on every spec: an adapter that had to interpret
    // an absent one could pick fail-open (ADR-004 decision 6). Empty is deny-all.
    const scheduler = manualScheduler();
    const pool = new SessionPool({ scheduler });
    pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    const orch = new Orchestrator({ provider, pool });

    const specs: SessionSpec[] = [];
    provider.onProvision = (_client, spec) => {
      specs.push(spec);
    };

    const declared = reqOk(
      await orch.requestSession({
        persona: "shopper",
        baseUrl: BASE,
        allowHosts: ["api.example.com", "cdn.example.com:8443"],
      }),
    );
    const bare = reqOk(await orch.requestSession({ persona: "browser", baseUrl: BASE }));

    expect(specs[0]?.allowHosts).toEqual(["api.example.com", "cdn.example.com:8443"]);
    expect(specs[1]?.allowHosts).toEqual([]);

    await orch.deleteSession(declared.sessionId, { outcome: "passed" });
    await orch.deleteSession(bare.sessionId, { outcome: "passed" });
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe("minted ids do not collide under a frozen clock", () => {
  it("createManyRunsUnderConstantClockYieldsDistinctIds", () => {
    const provider = new FakeProvider();
    // A constant timestamp, so only the random suffix can distinguish the ids.
    const orch = new Orchestrator({ provider, clock: { now: () => 1_700_000_000_000 } });

    const ids = new Set<string>();
    const total = 5_000;
    for (let i = 0; i < total; i += 1) ids.add(orch.createRun().runId);

    expect(ids.size).toBe(total);
    orch.dispose();
  });
});

async function reqP_settle(p: Promise<RequestSessionOutcome>): Promise<void> {
  await p.catch(() => undefined);
}

/** The session id of an in-flight requestSession is not knowable synchronously,
 *  so tests that act mid-provision find it this way. */
async function waitForStarting(orch: Orchestrator): Promise<{ sessionId: string }> {
  for (let i = 0; i < 200; i += 1) {
    const starting = orch.snapshot().sessions.find((s) => s.status === "starting");
    if (starting) return starting;
    await flush();
  }
  throw new Error("no session reached `starting`");
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe("session start time is pool admission", () => {
  it("queuedSessionStatesNoStartUntilAdmittedThenStartsAtAdmission", async () => {
    let now = 1_000;
    const scheduler = manualScheduler();
    const pool = new SessionPool({ scheduler });
    pool.init({ cap: 1, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const orch = new Orchestrator({
      provider: new FakeProvider(),
      pool,
      clock: { now: () => now },
    });

    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    expect(occupier.session.startedAt).toBe(new Date(1_000).toISOString());

    now = 2_000;
    const queued = orch.requestSession({ persona: "waiter", baseUrl: BASE });
    await waitForQueued(pool, 1);
    const waiting = orch.snapshot().sessions.find((s) => s.persona === "waiter");
    expect(waiting).toMatchObject({ status: "pending", createdAt: new Date(2_000).toISOString() });
    expect(waiting?.startedAt).toBeUndefined();

    now = 5_000;
    await orch.deleteSession(occupier.sessionId);
    const admitted = reqOk(await queued);
    expect(admitted.session.createdAt).toBe(new Date(2_000).toISOString());
    expect(admitted.session.startedAt).toBe(new Date(5_000).toISOString());

    now = 9_000;
    const ended = await orch.deleteSession(admitted.sessionId);
    expect(ended).toMatchObject({
      startedAt: new Date(5_000).toISOString(),
      endedAt: new Date(9_000).toISOString(),
    });
    orch.dispose();
  });

  it("sessionWhoseRunClosedWhileQueuedNeverStatesAStartThoughItTookASlot", async () => {
    // Acquisition and the terminal stamp happen in the same turn, so only the
    // lifecycle, not a timestamp comparison, can tell that it never ran.
    const { orch, pool } = makeHarness({ cap: 1 });
    const run = orch.createRun();
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const queued = orch.requestSession({ persona: "waiter", baseUrl: BASE, runId: run.runId });
    await waitForQueued(pool, 1);
    orch.abortRun(run.runId);

    await orch.deleteSession(occupier.sessionId);
    expect(await queued).toMatchObject({ ok: false, code: "RUN_CLOSED" });

    const waiter = orch.snapshot().sessions.find((s) => s.persona === "waiter");
    expect(waiter).toMatchObject({ status: "failed" });
    expect(waiter?.endedAt).toBeDefined();
    expect(waiter?.startedAt).toBeUndefined();
    orch.dispose();
  });

  it("sessionThatTimesOutInTheQueueNeverStatesAStart", async () => {
    const { orch, pool, scheduler } = makeHarness({ cap: 1, queueTimeoutMs: 1_000 });
    reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const queued = orch.requestSession({ persona: "waiter", baseUrl: BASE });
    await waitForQueued(pool, 1);
    scheduler.fireAll();
    expect((await queued).ok).toBe(false);
    const failed = orch.snapshot().sessions.find((s) => s.persona === "waiter");
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed?.endedAt).toBeDefined();
    expect(failed?.startedAt).toBeUndefined();
    orch.dispose();
  });
});
