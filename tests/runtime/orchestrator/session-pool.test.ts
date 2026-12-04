import { describe, expect, it } from "vitest";

import { SessionPool } from "../../../src/runtime/index.js";
import { manualScheduler } from "../harness.js";

describe("SessionPool", () => {
  it("acquires immediately when under cap", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(pool.stats()).toEqual({ cap: 2, active: 2, queued: 0 });
  });

  it("queues a third caller and resolves on release in FIFO order", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 1, queueTimeoutMs: 60_000 });
    await pool.acquire();
    const order: string[] = [];
    const w1 = pool.acquire().then((r) => {
      order.push("w1");
      return r;
    });
    const w2 = pool.acquire().then((r) => {
      order.push("w2");
      return r;
    });
    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 2 });

    pool.release();
    await w1;
    expect(order).toEqual(["w1"]);
    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 1 });

    pool.release();
    await w2;
    expect(order).toEqual(["w1", "w2"]);
  });

  it("returns ok:false reason=timeout when the queue timeout elapses", async () => {
    const scheduler = manualScheduler();
    const pool = new SessionPool({ scheduler });
    pool.init({ cap: 1, queueTimeoutMs: 50 });
    await pool.acquire();
    const promise = pool.acquire();
    scheduler.fireAll();
    const r = await promise;
    expect(r).toEqual({ ok: false, reason: "timeout", message: expect.stringContaining("50ms") });
    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
  });

  it("returns ok:false reason=aborted when the signal aborts mid-wait", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 1, queueTimeoutMs: 60_000 });
    await pool.acquire();
    const ctrl = new AbortController();
    const promise = pool.acquire({ signal: ctrl.signal });
    await Promise.resolve();
    ctrl.abort();
    const r = await promise;
    expect(r).toEqual({
      ok: false,
      reason: "aborted",
      message: expect.stringContaining("aborted"),
    });
    expect(pool.stats().queued).toBe(0);
  });

  it("returns ok:false reason=aborted when signal already aborted", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2 });
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await pool.acquire({ signal: ctrl.signal });
    expect(r).toEqual({
      ok: false,
      reason: "aborted",
      message: expect.stringContaining("before admit"),
    });
    expect(pool.stats().active).toBe(0);
  });

  it("drain rejects every queued waiter and refuses new acquires", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 1, queueTimeoutMs: 60_000 });
    await pool.acquire();
    const w1 = pool.acquire();
    const w2 = pool.acquire();
    const active = pool.drain();
    expect(active).toBe(1);
    expect(await w1).toEqual({ ok: false, reason: "drained", message: expect.any(String) });
    expect(await w2).toEqual({ ok: false, reason: "drained", message: expect.any(String) });
    pool.release();
    expect(await pool.acquire()).toEqual({
      ok: false,
      reason: "drained",
      message: expect.any(String),
    });
  });

  it("release skips already-settled waiters (abort race)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 1, queueTimeoutMs: 60_000 });
    await pool.acquire();
    const ctrl = new AbortController();
    const w1 = pool.acquire({ signal: ctrl.signal });
    const w2 = pool.acquire();
    await Promise.resolve();
    expect(pool.stats().queued).toBe(2);
    ctrl.abort();
    await Promise.resolve();
    pool.release();
    const r1 = await w1;
    const r2 = await w2;
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(true);
    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
  });

  it("release with no waiters decrements active", () => {
    const pool = new SessionPool();
    pool.init({ cap: 2 });
    void pool.acquire();
    void pool.acquire();
    expect(pool.stats().active).toBe(2);
    pool.release();
    expect(pool.stats().active).toBe(1);
    pool.release();
    expect(pool.stats().active).toBe(0);
  });

  it("init validates cap and queueTimeoutMs and rejects the int32 timer bound", () => {
    const pool = new SessionPool();
    expect(() => pool.init({ cap: 0 })).toThrow(/cap must be/);
    expect(() => pool.init({ queueTimeoutMs: 0 })).toThrow(/queueTimeoutMs must be/);
    // Node clamps setTimeout(delay > 2^31-1) to 1ms — reject at config time.
    expect(() => pool.init({ queueTimeoutMs: 2_147_483_648 })).toThrow(/queueTimeoutMs must be/);
  });

  it("init refuses to reset while slots are held (cap oversubscription guard)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2 });
    await pool.acquire();
    expect(() => pool.init({ cap: 4 })).toThrow(/refusing to reset/);
  });
});

describe("SessionPool — gang admission", () => {
  it("admit grants a singleton immediately under cap", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000 });
    expect(await pool.admit({ sessionId: "s1" })).toEqual({ ok: true });
    expect(pool.stats()).toEqual({ cap: 2, active: 1, queued: 0 });
  });

  it("admit gang is all-or-nothing: members admit together only when cap-active >= N", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 4, queueTimeoutMs: 60_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });

    let granted = 0;
    const inc = (r: unknown) => {
      granted += 1;
      return r;
    };
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 3 }).then(inc);
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 3 }).then(inc);
    const m3 = pool.admit({ sessionId: "g-3", gangId: "g", gangSize: 3 }).then(inc);
    await Promise.resolve();
    expect(granted).toBe(0); // assembled 3/3 but only 2 free
    expect(pool.stats()).toMatchObject({ active: 2, queued: 3 });

    pool.release(); // now 3 free → all three admit together
    expect(await m1).toEqual({ ok: true });
    expect(await m2).toEqual({ ok: true });
    expect(await m3).toEqual({ ok: true });
    expect(granted).toBe(3);
    expect(pool.stats()).toEqual({ cap: 4, active: 4, queued: 0 });
  });

  it("admit waits for ALL members: a partial gang (M<N) is not admitted even with free capacity", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 4, queueTimeoutMs: 60_000 });
    let granted = 0;
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 3 }).then((r) => {
      granted++;
      return r;
    });
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 3 }).then((r) => {
      granted++;
      return r;
    });
    await Promise.resolve();
    expect(granted).toBe(0); // 2/3 present, 4 free — still not admitted
    expect(pool.stats()).toMatchObject({ active: 0, queued: 2 });
    pool.drain();
    await Promise.all([m1, m2]);
  });

  it("assembly timeout: a gang that never reaches N members fails every present member", async () => {
    // Injected clock: a real Date.now() read could drift past the 1s deadline
    // under load.
    let now = 0;
    const pool = new SessionPool({ clock: { now: () => now } });
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 3 });
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 3 });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ queued: 2 });

    now = 500;
    expect(pool.sweepStalledGangs()).toEqual([]);
    now = 5_000;
    const reaped = pool.sweepStalledGangs();
    expect(reaped).toHaveLength(1);
    expect(reaped[0]?.gangId).toBe("g");
    expect(reaped[0]?.members).toBe(2);
    expect(await m1).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(await m2).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(pool.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it("cancelMember on a queued gang member prevents siblings from partial-starting", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });

    let granted = 0;
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 3 }).then((r) => {
      granted++;
      return r;
    });
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 3 });
    const m3 = pool.admit({ sessionId: "g-3", gangId: "g", gangSize: 3 }).then((r) => {
      granted++;
      return r;
    });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ active: 2, queued: 3 });

    expect(pool.cancelMember("g-2")).toBe(true);
    expect(await m2).toEqual({
      ok: false,
      reason: "aborted",
      message: expect.stringContaining("g-2 deleted"),
    });
    expect(pool.stats()).toMatchObject({ active: 2, queued: 2 });

    pool.release();
    await Promise.resolve();
    expect(granted).toBe(0);
    expect(pool.stats()).toMatchObject({ active: 1, queued: 2 });

    const reaped = pool.sweepStalledGangs(Date.now() + 5_000);
    expect(reaped).toHaveLength(1);
    expect(await m1).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(await m3).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(pool.stats()).toMatchObject({ active: 1, queued: 0 });
    expect(pool.cancelMember("nope")).toBe(false);
  });

  it("strict FIFO: an assembled singleton behind a blocked larger head does not leapfrog", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });

    const order: string[] = [];
    const gang = Promise.all([
      pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 }),
      pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 2 }),
    ]).then((rs) => {
      order.push("gang");
      return rs;
    });
    const single = pool.admit({ sessionId: "s3" }).then((r) => {
      order.push("single");
      return r;
    });
    await Promise.resolve();

    pool.release(); // head gang (needs 2) still can't fit; single must NOT jump
    await Promise.resolve();
    expect(order).toEqual([]);

    pool.release();
    const rs = await gang;
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(order).toEqual(["gang"]);

    pool.drain();
    await single;
  });

  it("too_large: a gang larger than cap fails fast without enqueuing", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2 });
    const r = await pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 3 });
    expect(r).toEqual({
      ok: false,
      reason: "too_large",
      message: expect.stringContaining("exceeds pool cap"),
    });
    expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 0, indexed: 0 });
  });

  it("member abort drops the empty gang and repumps the gang behind it (no fresh release)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000 });
    const ctrl = new AbortController();
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2, signal: ctrl.signal });
    let singleGranted = false;
    const single = pool.admit({ sessionId: "s2" }).then((r) => {
      singleGranted = r.ok;
      return r;
    });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ active: 0, queued: 2 });
    expect(singleGranted).toBe(false);

    ctrl.abort();
    expect(await m1).toMatchObject({ ok: false, reason: "aborted" });
    expect(await single).toEqual({ ok: true });
    expect(pool.stats()).toMatchObject({ active: 1, queued: 0 });
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 0, indexed: 0 });
  });

  it("gang_conflict: a later member with a mismatched size is rejected", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 4, queueTimeoutMs: 60_000 });
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 });
    const r2 = await pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 3 });
    expect(r2).toMatchObject({ ok: false, reason: "gang_conflict" });
    expect(pool.stats()).toMatchObject({ queued: 1 });
    pool.drain();
    await m1;
  });

  it("gang_conflict: an overflow member beyond declaredSize is rejected", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 });
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 2 });
    await Promise.resolve();
    const r3 = await pool.admit({ sessionId: "g-3", gangId: "g", gangSize: 2 });
    expect(r3).toMatchObject({ ok: false, reason: "gang_conflict" });
    expect(pool.stats()).toMatchObject({ active: 2, queued: 2 });
    pool.drain();
    await Promise.all([m1, m2]);
  });

  it("sweepStalledGangs reaps a NON-HEAD under-assembled gang (finalize liveness)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });
    const head1 = pool.admit({ sessionId: "h-1", gangId: "h", gangSize: 2 });
    const head2 = pool.admit({ sessionId: "h-2", gangId: "h", gangSize: 2 });
    const tail1 = pool.admit({ sessionId: "t-1", gangId: "t", gangSize: 2 });
    await Promise.resolve();
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 2, indexed: 2 });

    const reaped = pool.sweepStalledGangs(Date.now() + 5_000);
    expect(reaped).toHaveLength(1);
    expect(reaped[0]?.gangId).toBe("t");
    expect(await tail1).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 1, indexed: 1 });

    pool.drain();
    await Promise.all([head1, head2]);
  });

  it("a late final member does not admit a gang whose assembly deadline already passed", async () => {
    let now = 0;
    const pool = new SessionPool({ clock: { now: () => now } });
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 20 });

    let admitted = 0;
    const a = pool.admit({ sessionId: "g-a", gangId: "g", gangSize: 3 }).then((r) => {
      if (r.ok) admitted++;
      return r;
    });
    const b = pool.admit({ sessionId: "g-b", gangId: "g", gangSize: 3 }).then((r) => {
      if (r.ok) admitted++;
      return r;
    });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ queued: 2 });

    now = 40; // past the 20ms assembly deadline, nothing driving pump/sweep yet
    const c = pool.admit({ sessionId: "g-c", gangId: "g", gangSize: 3 }).then((r) => {
      if (r.ok) admitted++;
      return r;
    });
    await Promise.resolve();
    expect(admitted).toBe(0);
    expect(await a).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(await b).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(pool.stats()).toMatchObject({ active: 0, queued: 1 }); // g-c is a fresh 1/3

    pool.drain();
    await c;
  });

  it("watchdogSnapshot reports queued members and gangsQueued", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000, queueWaitWarnMs: 1_000 });
    await pool.admit({ sessionId: "x1" });
    const g1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 });
    const g2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 2 });
    const s = pool.admit({ sessionId: "s1" });
    await Promise.resolve();

    const snap = pool.watchdogSnapshot();
    expect(snap.gangsQueued).toBe(2);
    expect(snap.queued).toBe(3);
    expect(snap.queuedSlots).toBe(3);
    expect(snap.queueWaitExceeded).toBe(false);
    expect(snap.queueWaitWarnMs).toBe(1_000);
    expect(snap.slotHeldWarnMs).toBe(pool.slotHeldWarnThresholdMs());

    pool.drain();
    await Promise.all([g1, g2, s]);
  });

  it("a cancelled gang member cannot be refilled by a later same-gang create (Codex round 2)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    await pool.admit({ sessionId: "x1" });
    await pool.admit({ sessionId: "x2" });

    let admitted = 0;
    const a = pool.admit({ sessionId: "g-a", gangId: "g", gangSize: 2 }).then((r) => {
      if (r.ok) admitted += 1;
      return r;
    });
    const b = pool.admit({ sessionId: "g-b", gangId: "g", gangSize: 2 }).then((r) => {
      if (r.ok) admitted += 1;
      return r;
    });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ active: 2, queued: 2 });

    expect(pool.cancelMember("g-a")).toBe(true);
    await a;

    // A replacement reusing the same gangId must not rejoin g-b; it forms a
    // fresh gang.
    const c = pool.admit({ sessionId: "g-c", gangId: "g", gangSize: 2 }).then((r) => {
      if (r.ok) admitted += 1;
      return r;
    });
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ queued: 2 });

    // Sealed: neither gang reaches declaredSize, so nothing admits.
    pool.release();
    pool.release();
    await Promise.resolve();
    expect(admitted).toBe(0);
    expect(pool.stats()).toMatchObject({ active: 0, queued: 2 });

    pool.drain();
    await Promise.allSettled([b, c]);
  });

  it("reaping a stale same-id gang does not orphan a fresh gang sharing the gangId (Codex round 4)", async () => {
    let now = 0;
    const pool = new SessionPool({ clock: { now: () => now } });
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });

    const oldA = pool.admit({ sessionId: "old-a", gangId: "g", gangSize: 2 });
    await Promise.resolve();
    now = 1_500;

    let admitted = 0;
    // The pump inside this admit reaps the stale old head, and removeGang must
    // not evict the fresh gang's index entry under the same id.
    const freshA = pool.admit({ sessionId: "fresh-a", gangId: "g", gangSize: 2 }).then((r) => {
      if (r.ok) admitted += 1;
      return r;
    });
    await Promise.resolve();
    expect(await oldA).toMatchObject({ ok: false, reason: "assembly_timeout" });

    // The fresh gang is still indexed (1500 is before its 2500 deadline), so its
    // second member joins it.
    const freshB = pool.admit({ sessionId: "fresh-b", gangId: "g", gangSize: 2 }).then((r) => {
      if (r.ok) admitted += 1;
      return r;
    });
    await Promise.resolve();
    expect(admitted).toBe(2);
    expect(await freshA).toEqual({ ok: true });
    expect(await freshB).toEqual({ ok: true });
    expect(pool.stats()).toMatchObject({ active: 2 });
  });

  it("a head gang reaped for assembly timeout repumps the gang behind it (no fresh release)", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 });
    let singleGranted = false;
    const single = pool.admit({ sessionId: "s2" }).then((r) => {
      singleGranted = r.ok;
      return r;
    });
    await Promise.resolve();
    expect(singleGranted).toBe(false);

    // The singleton is admitted off the reap's repump, not from any release().
    pool.sweepStalledGangs(Date.now() + 5_000);
    expect(await m1).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(await single).toEqual({ ok: true });
    expect(pool.stats()).toMatchObject({ active: 1, queued: 0 });
  });

  it("late-member fresh-gang liveness: a straggler for an admitted gang forms a fresh gang that can only assembly-time-out", async () => {
    const pool = new SessionPool();
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 1_000 });
    const m1 = pool.admit({ sessionId: "g-1", gangId: "g", gangSize: 2 });
    const m2 = pool.admit({ sessionId: "g-2", gangId: "g", gangSize: 2 });
    const [r1, r2] = await Promise.all([m1, m2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 0, indexed: 0 });
    expect(pool.stats()).toMatchObject({ active: 2 });

    // The admitted gang already left gangsById, so a late create under the same
    // gangId forms a fresh one-member gang that can never reach 2.
    let admitted = false;
    const straggler = pool.admit({ sessionId: "g-3", gangId: "g", gangSize: 2 }).then((r) => {
      admitted = r.ok;
      return r;
    });
    await Promise.resolve();
    expect(admitted).toBe(false);
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 1, indexed: 1 });
    expect(pool.stats()).toMatchObject({ active: 2 });

    pool.sweepStalledGangs(Date.now() + 5_000);
    expect(await straggler).toMatchObject({ ok: false, reason: "assembly_timeout" });
    expect(pool._gangIndexSizeForTests()).toEqual({ gangs: 0, indexed: 0 });
  });
});
