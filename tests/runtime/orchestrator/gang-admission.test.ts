import { describe, expect, it } from "vitest";

import {
  Orchestrator,
  type RequestSessionOutcome,
  SessionPool,
} from "../../../src/runtime/index.js";
import { flush, manualScheduler } from "../harness.js";
import { FakeProvider } from "./fake-provider.js";

const BASE = "https://sut.example";

function makeHarness(poolInit: Parameters<SessionPool["init"]>[0], clock?: { now: () => number }) {
  const scheduler = manualScheduler();
  // The pool and the orchestrator MUST share one clock: slot hold time is
  // stamped by the orchestrator and compared against the pool's thresholds.
  const pool = new SessionPool({ scheduler, ...(clock ? { clock } : {}) });
  pool.init({ queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000, ...poolInit });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool, ...(clock ? { clock } : {}) });
  return { orch, provider, pool, scheduler };
}

function reqOk(o: RequestSessionOutcome): { sessionId: string } {
  if (!o.ok) throw new Error(`expected ok, got ${o.code}`);
  return o;
}

async function waitForQueued(pool: SessionPool, n: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (pool.stats().queued >= n) return;
    await flush();
  }
  throw new Error(`only ${pool.stats().queued}/${n} queued`);
}

describe("gang admission — happy path", () => {
  it("concurrentMembersAdmitTogether: N creates with one scenarioInstanceId + gangSize=N admit as a unit", async () => {
    const { orch, pool } = makeHarness({ cap: 4 });
    const scen = "scen_happy";
    const [r1, r2] = await Promise.all([
      orch.requestSession({ persona: "a", baseUrl: BASE, gangSize: 2, scenarioInstanceId: scen }),
      orch.requestSession({ persona: "b", baseUrl: BASE, gangSize: 2, scenarioInstanceId: scen }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(orch.getSession(reqOk(r1).sessionId)?.status).toBe("active");
    expect(orch.getSession(reqOk(r2).sessionId)?.status).toBe("active");
    expect(pool.stats().active).toBe(2);

    await orch.deleteSession(reqOk(r1).sessionId);
    await orch.deleteSession(reqOk(r2).sessionId);
    expect(pool.stats().active).toBe(0);
  });
});

describe("gang too_large", () => {
  it("eachMemberBecomesFailedRecordAttachedToRunGroupedAndTitled", async () => {
    const { orch, pool } = makeHarness({ cap: 1 });
    const run = orch.createRun();
    const scen = "scen_toolarge";
    const r1 = await orch.requestSession({
      persona: "x",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
      scenarioName: "Too large scenario",
    });
    const r2 = await orch.requestSession({
      persona: "y",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
      scenarioName: "Too large scenario",
    });
    expect(r1).toMatchObject({ ok: false, code: "GANG_TOO_LARGE" });
    expect(r2).toMatchObject({ ok: false, code: "GANG_TOO_LARGE" });
    expect(pool.stats().active).toBe(0);

    const recs = orch.snapshot().sessions.filter((s) => s.scenarioInstanceId === scen);
    expect(recs).toHaveLength(2);
    expect(recs.every((s) => s.status === "failed")).toBe(true);
    expect(recs.every((s) => s.runId === run.runId)).toBe(true);
    expect(recs.every((s) => s.scenarioName === "Too large scenario")).toBe(true);
    expect(recs.map((s) => s.persona).sort()).toEqual(["x", "y"]);
    expect(orch.getRun(run.runId)?.sessionIds).toHaveLength(2);
  });
});

describe("gang admission — DELETE does not partial-start the gang", () => {
  it("deleteQueuedMemberStopsSiblingFromAdmittingWhenCapacityFrees", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 2, gangAssemblyTimeoutMs: 5 * 60 * 1000 });
    const run = orch.createRun();
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const scen = "scen_delete-partial";

    const m1 = orch.requestSession({
      persona: "p1",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
    });
    const m2 = orch.requestSession({
      persona: "p2",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
    });
    await waitForQueued(pool, 2);

    const p2 = orch
      .snapshot()
      .sessions.find((s) => s.scenarioInstanceId === scen && s.persona === "p2");
    if (p2 === undefined) throw new Error("expected a pending p2 session");
    expect(p2.status).toBe("pending");
    await orch.deleteSession(p2.sessionId);
    await m2;
    expect(pool.stats().queued).toBe(1);

    await orch.deleteSession(occupier.sessionId);
    await flush();
    expect(pool.stats()).toMatchObject({ active: 0, queued: 1 });
    // Only the occupier was provisioned: the surviving member never started as
    // a partial gang.
    expect(provider.clients.size).toBe(1);
    const p1 = orch
      .snapshot()
      .sessions.find((s) => s.scenarioInstanceId === scen && s.persona === "p1");
    expect(p1?.status).toBe("pending");

    pool.sweepStalledGangs(Date.now() + 6 * 60 * 1000);
    expect(await m1).toMatchObject({ ok: false, code: "GANG_ASSEMBLY_TIMEOUT" });
  });
});

describe("gang request without a rendezvous key is rejected at the boundary", () => {
  it("gangSizeGreaterThanOneWithoutScenarioInstanceIdFailsFastAndDoesNotWedgeTheQueue", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 4 });
    // Without the boundary guard the pool would mint a synthetic one-session
    // gang of size 2 that can never assemble and blocks the FIFO queue until
    // the assembly timeout.
    const bad = await orch.requestSession({ persona: "p", baseUrl: BASE, gangSize: 2 });
    expect(bad).toMatchObject({ ok: false, code: "INVALID_GANG_REQUEST" });

    expect(pool.stats()).toEqual({ cap: 4, active: 0, queued: 0 });
    expect(provider.clients.size).toBe(0);
    expect(orch.snapshot().sessions).toHaveLength(0);

    const ok = reqOk(await orch.requestSession({ persona: "q", baseUrl: BASE }));
    expect(orch.getSession(ok.sessionId)?.status).toBe("active");
    await orch.deleteSession(ok.sessionId);
  });
});

describe("run aborted while gang queued", () => {
  it("gangAdmitsThenEachRefusesRunClosedBeforeProvisioningWithNoLeakedSlot", async () => {
    const { orch, provider, pool } = makeHarness({ cap: 2 });
    const run = orch.createRun();
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const scen = "scen_aborted";

    const m1 = orch.requestSession({
      persona: "p1",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
    });
    const m2 = orch.requestSession({
      persona: "p2",
      baseUrl: BASE,
      runId: run.runId,
      gangSize: 2,
      scenarioInstanceId: scen,
    });
    await waitForQueued(pool, 2);

    // Abort is not blocked by pending members; only finalize is.
    expect(orch.abortRun(run.runId, { reason: "aborted while gang queued" }).status).toBe(
      "aborted",
    );

    // Admission only grants capacity: the resumed requests must recheck the
    // run before provisioning, because it closed while they were waiting.
    await orch.deleteSession(occupier.sessionId);
    const [r1, r2] = await Promise.all([m1, m2]);
    expect(r1).toMatchObject({ ok: false, code: "RUN_CLOSED" });
    expect(r2).toMatchObject({ ok: false, code: "RUN_CLOSED" });

    expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
    expect(provider.provisionedSpecs.map((spec) => spec.sessionId)).toEqual([occupier.sessionId]);
    expect(provider.teardownCount).toBe(1);
    expect([...provider.reaped]).toEqual([occupier.sessionId]);
    const recs = orch.snapshot().sessions.filter((s) => s.scenarioInstanceId === scen);
    expect(recs).toHaveLength(2);
    expect(recs.every((s) => s.status === "failed")).toBe(true);
  });
});

// Driven through real admission with an injected clock: asserting against a
// hand-built snapshot literal would compare the fake to itself.

describe("snapshot().pool separates a wedged QUEUE from a runaway SESSION", () => {
  it("aQueuedMemberIsNeverCountedAsASlotHolderNoMatterHowLongItWaits", async () => {
    // Counting a queued session's wait as hold time would raise the runaway-VM
    // alarm for a stuck queue, which the queue-wait watchdog already reports.
    let now = 1_700_000_000_000;
    const { orch, pool } = makeHarness(
      { cap: 4, slotHeldWarnMs: 5 * 60_000, queueWaitWarnMs: 60_000 },
      { now: () => now },
    );
    const scen = "scen_pool_visible";
    const m1 = orch.requestSession({
      persona: "only",
      baseUrl: BASE,
      gangSize: 2,
      scenarioInstanceId: scen,
    });
    await waitForQueued(pool, 1);

    // Past both thresholds, so a from-creation hold time would trip.
    now += 10 * 60_000;
    const snap = orch.snapshot().pool;
    expect(snap.queued).toBe(1);
    expect(snap.queuedSlots).toBe(1);
    expect(snap.gangsQueued).toBe(1);
    expect(snap.queueWaitExceeded).toBe(true);
    expect(snap.longestHeldSessionId).toBeNull();
    expect(snap.longestHeldMs).toBe(0);
    expect(snap.slotHeldExceeded).toBe(false);

    // Settle the queued member so it does not dangle into the next test.
    pool.sweepStalledGangs(now + 10 * 60_000);
    expect(await m1).toMatchObject({ ok: false });
  });

  it("holdTimeIsChargedFromSlotAcquisitionRatherThanFromRecordCreation", async () => {
    // Charging from record creation would fold the queue wait into the hold and
    // flag a session that just started as a runaway.
    let now = 1_700_000_000_000;
    const { orch, pool } = makeHarness(
      { cap: 1, slotHeldWarnMs: 5 * 60_000, queueWaitWarnMs: 60 * 60_000 },
      { now: () => now },
    );
    const occupier = reqOk(await orch.requestSession({ persona: "occ", baseUrl: BASE }));
    const waiter = orch.requestSession({ persona: "late", baseUrl: BASE });
    await waitForQueued(pool, 1);

    now += 10 * 60_000;
    await orch.deleteSession(occupier.sessionId);
    const admitted = reqOk(await waiter);
    now += 60_000;

    const snap = orch.snapshot().pool;
    expect(snap.longestHeldSessionId).toBe(admitted.sessionId);
    expect(snap.longestHeldMs).toBe(60_000);
    // 1 minute held is under the 5-minute warn; 11 minutes since creation is not.
    expect(snap.slotHeldExceeded).toBe(false);

    await orch.deleteSession(admitted.sessionId);
  });

  it("aSessionHoldingItsSlotPastTheWarnThresholdIsNamedAsTheRunaway", async () => {
    let now = 1_700_000_000_000;
    const { orch } = makeHarness(
      { cap: 4, slotHeldWarnMs: 5 * 60_000, queueWaitWarnMs: 60 * 60_000 },
      { now: () => now },
    );
    const pinned = reqOk(await orch.requestSession({ persona: "pinned", baseUrl: BASE }));
    now += 6 * 60_000; // `pinned` has now held its slot past the 5-minute warn
    const fresh = reqOk(await orch.requestSession({ persona: "fresh", baseUrl: BASE }));

    const snap = orch.snapshot().pool;
    expect(snap.active).toBe(2);
    expect(snap.longestHeldSessionId).toBe(pinned.sessionId);
    expect(snap.longestHeldMs).toBe(6 * 60_000);
    expect(snap.slotHeldExceeded).toBe(true);
    expect(snap.queueWaitExceeded).toBe(false);

    await orch.deleteSession(fresh.sessionId);
    await orch.deleteSession(pinned.sessionId);
  });
});
