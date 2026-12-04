// Session admission gate (ADR-003: gang scheduling is always on).
//
// A gang is a set of N sessions that start together or not at all; a single
// session is a gang of one. Admission is atomic, so two gangs can never each
// hold part of the capacity while waiting for the rest.
//
// Strict FIFO: only the head gang is examined, and a smaller or already
// assembled gang never leapfrogs a blocked larger head, which would starve
// large scenarios.
//
// All-or-nothing covers slot admission only; after admission each member
// provisions independently.

/** Wall-clock source. `now()` is epoch milliseconds. */
export interface PoolClock {
  now(): number;
}

/** Timer source; `schedule` returns a cancel function. */
export interface PoolScheduler {
  schedule(delayMs: number, fn: () => void): () => void;
}

const realClock: PoolClock = { now: () => Date.now() };

const realScheduler: PoolScheduler = {
  schedule(delayMs, fn) {
    const handle = setTimeout(fn, delayMs);
    // A queue timer must never keep the host process alive.
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};

const DEFAULT_CAP = 4;
// A large run legitimately queues scenarios for many minutes; the queue
// watchdog, not a short timeout, is how a real wedge is noticed.
const DEFAULT_QUEUE_TIMEOUT_MS = 60 * 60 * 1000;
// Warn-only thresholds; the watchdog never kills.
const DEFAULT_SLOT_HELD_WARN_MS = 20 * 60 * 1000; // 20 min
const DEFAULT_QUEUE_WAIT_WARN_MS = 10 * 60 * 1000; // 10 min
// Window from first member arrival to all members arrived. Deliberately far
// above the sub-second happy case: under a high-concurrency fan-out the event
// loop is saturated and member requests arrive minutes apart, and a 2-minute
// window reaps such gangs with `assembly_timeout`. An under-assembled gang
// holds no slot, so a long window only delays reaping a stuck gang.
const DEFAULT_GANG_ASSEMBLY_TIMEOUT_MS = 30 * 60 * 1000;
// Node's setTimeout clamps a delay above max int32 to 1ms, so a huge timeout
// would fire almost immediately. Reject at config time.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

import { randomBytes } from "node:crypto";

// `acquire()` callers have no session identity, so one is minted for them.
const SYNTHETIC_SID_PREFIX = "acq_";
const SYNTHETIC_SID_RANDOM_BYTES = 8;

/** Result of `acquire()`. */
export type AcquireResult =
  | { ok: true }
  | { ok: false; reason: "timeout" | "aborted" | "drained"; message: string };

/**
 * Result of `admit()`. On `{ok:true}` the caller holds exactly one slot for
 * `sessionId` and must `release()` it exactly once. On `{ok:false}` no slot is
 * held:
 *   timeout          — assembled, but this member waited the full queue timeout.
 *   aborted          — this member's signal fired.
 *   drained          — orchestrator shutting down.
 *   too_large        — declared size exceeds the cap; fails without queueing.
 *   assembly_timeout — the gang never reached its declared size in time.
 *   gang_conflict    — a later member disagreed on size, or would overflow it.
 */
export type AdmitResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "timeout"
        | "aborted"
        | "drained"
        | "too_large"
        | "assembly_timeout"
        | "gang_conflict";
      message: string;
    };

interface GangMember {
  sessionId: string;
  // Settle only through `failMember` / `reapGang` / `admitGang`, which run the
  // `settled` guard and the timer and listener cleanup.
  resolve: (r: AdmitResult) => void;
  // Read before any resolve so a slot never transfers to a member that already
  // timed out or aborted on the same tick.
  settled: boolean;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  cancelQueueTimer: (() => void) | null;
}

interface Gang {
  gangId: string;
  // Fixed by the first member to arrive; later members must agree.
  declaredSize: number;
  members: Map<string, GangMember>;
  // First member's arrival, epoch milliseconds: the FIFO position and the start
  // of the assembly window.
  enqueuedAtMs: number;
  assemblyDeadlineMs: number;
  admitted: boolean;
}

export interface PoolWatchdogSnapshot {
  queued: number;
  queuedSlots: number;
  gangsQueued: number;
  oldestWaitMs: number;
  queueWaitWarnMs: number;
  queueWaitExceeded: boolean;
  slotHeldWarnMs: number;
}

export interface ReapedGang {
  gangId: string;
  members: number;
  ageMs: number;
}

export class SessionPool {
  private readonly clock: PoolClock;
  private readonly scheduler: PoolScheduler;
  private cap: number = DEFAULT_CAP;
  private queueTimeoutMs: number = DEFAULT_QUEUE_TIMEOUT_MS;
  private slotHeldWarnMs: number = DEFAULT_SLOT_HELD_WARN_MS;
  private queueWaitWarnMs: number = DEFAULT_QUEUE_WAIT_WARN_MS;
  private gangAssemblyTimeoutMs: number = DEFAULT_GANG_ASSEMBLY_TIMEOUT_MS;
  // One per admitted gang member.
  private active = 0;
  private gangs: Gang[] = [];
  // Holds only un-admitted, un-reaped gangs.
  private gangsById = new Map<string, Gang>();
  private draining = false;

  constructor(opts: { clock?: PoolClock; scheduler?: PoolScheduler } = {}) {
    this.clock = opts.clock ?? realClock;
    this.scheduler = opts.scheduler ?? realScheduler;
  }

  /**
   * Configure the pool. Throws while any slot is held: resetting `active` with
   * releases outstanding would oversubscribe the cap. Queued members are settled
   * as `drained`.
   */
  init(
    opts: {
      cap?: number;
      queueTimeoutMs?: number;
      slotHeldWarnMs?: number;
      queueWaitWarnMs?: number;
      gangAssemblyTimeoutMs?: number;
    } = {},
  ): void {
    if (this.active > 0) {
      throw new Error(
        `SessionPool.init: refusing to reset while ${this.active} slot(s) are still held; release outstanding sessions before re-initializing`,
      );
    }
    if (opts.cap !== undefined) {
      if (!Number.isInteger(opts.cap) || opts.cap < 1) {
        throw new Error(`SessionPool.init: cap must be a positive integer; got ${opts.cap}`);
      }
      this.cap = opts.cap;
    }
    if (opts.queueTimeoutMs !== undefined) {
      this.assertTimerDelay("queueTimeoutMs", opts.queueTimeoutMs);
      this.queueTimeoutMs = opts.queueTimeoutMs;
    }
    if (opts.slotHeldWarnMs !== undefined) {
      this.assertTimerDelay("slotHeldWarnMs", opts.slotHeldWarnMs);
      this.slotHeldWarnMs = opts.slotHeldWarnMs;
    }
    if (opts.queueWaitWarnMs !== undefined) {
      this.assertTimerDelay("queueWaitWarnMs", opts.queueWaitWarnMs);
      this.queueWaitWarnMs = opts.queueWaitWarnMs;
    }
    if (opts.gangAssemblyTimeoutMs !== undefined) {
      this.assertTimerDelay("gangAssemblyTimeoutMs", opts.gangAssemblyTimeoutMs);
      this.gangAssemblyTimeoutMs = opts.gangAssemblyTimeoutMs;
    }
    this.failPendingMembers("drained", "session pool reconfigured");
    this.draining = false;
  }

  private assertTimerDelay(name: string, value: number): void {
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
      throw new Error(
        `SessionPool.init: ${name} must be a positive integer <= ${MAX_TIMER_DELAY_MS}; got ${value}`,
      );
    }
  }

  /**
   * Acquire one slot as a singleton gang. The caller must call `release()`
   * exactly once on success.
   */
  acquire(opts: { signal?: AbortSignal } = {}): Promise<AcquireResult> {
    return this.admit({
      sessionId: generateSyntheticSessionId(),
      signal: opts.signal,
    }) as Promise<AcquireResult>;
  }

  /**
   * Admit one gang member. Members sharing a `gangId` are admitted together once
   * all `gangSize` of them have arrived and capacity allows; without a `gangId`
   * the session is a gang of one. On `{ok:true}` the caller holds exactly one
   * slot and must `release()` it exactly once; on `{ok:false}` no slot is held.
   */
  admit(opts: {
    sessionId: string;
    gangId?: string;
    gangSize?: number;
    signal?: AbortSignal;
  }): Promise<AdmitResult> {
    if (this.draining) {
      return Promise.resolve({
        ok: false,
        reason: "drained",
        message: "orchestrator is shutting down; not accepting new sessions",
      });
    }
    if (opts.signal?.aborted) {
      return Promise.resolve({
        ok: false,
        reason: "aborted",
        message: "request aborted before admit",
      });
    }

    const gangId = opts.gangId ?? `gang_${opts.sessionId}`;
    const declaredSize =
      Number.isInteger(opts.gangSize) && (opts.gangSize as number) > 1
        ? (opts.gangSize as number)
        : 1;

    // A gang larger than the cap can never fit; queueing it would only hang
    // until the timeout.
    if (declaredSize > this.cap) {
      return Promise.resolve({
        ok: false,
        reason: "too_large",
        message: `gang size ${declaredSize} exceeds pool cap ${this.cap}; this scenario can never fit and would queue forever`,
      });
    }

    return new Promise<AdmitResult>((resolve) => {
      let existing = this.gangsById.get(gangId);

      // A gang past its assembly deadline is de-indexed (it stays queued so the
      // pump or sweep reaps its members) and this arrival starts a fresh gang, so
      // a late final member cannot complete a gang that should have been reaped.
      if (existing && !existing.admitted && this.clock.now() >= existing.assemblyDeadlineMs) {
        this.gangsById.delete(existing.gangId);
        existing = undefined;
      }

      if (existing) {
        if (declaredSize !== existing.declaredSize) {
          resolve({
            ok: false,
            reason: "gang_conflict",
            message: `member ${opts.sessionId} declared gang size ${declaredSize} but gang ${gangId} was created with size ${existing.declaredSize}`,
          });
          return;
        }
        if (existing.members.has(opts.sessionId)) {
          resolve({
            ok: false,
            reason: "gang_conflict",
            message: `session ${opts.sessionId} is already a member of gang ${gangId}`,
          });
          return;
        }
        if (existing.members.size >= existing.declaredSize) {
          resolve({
            ok: false,
            reason: "gang_conflict",
            message: `gang ${gangId} already has its declared ${existing.declaredSize} member(s); ${opts.sessionId} would overflow it`,
          });
          return;
        }
      }

      // A late member for a gang that already left `gangsById` forms a fresh gang
      // that can never fill and dies by assembly timeout.
      const gang = existing ?? this.createGang(gangId, declaredSize);

      const member: GangMember = {
        sessionId: opts.sessionId,
        resolve,
        settled: false,
        signal: opts.signal,
        onAbort: null,
        cancelQueueTimer: null,
      };

      // Index the member before arming the timer: a synchronous scheduler fires
      // the timeout inside schedule(), and failMember must find the member.
      gang.members.set(member.sessionId, member);

      member.cancelQueueTimer = this.scheduler.schedule(this.queueTimeoutMs, () => {
        this.failMember(gang, member, {
          ok: false,
          reason: "timeout",
          message: `waited ${this.queueTimeoutMs}ms for a session slot`,
        });
      });

      if (opts.signal) {
        member.onAbort = () => {
          this.failMember(gang, member, {
            ok: false,
            reason: "aborted",
            message: "request aborted while waiting for a session slot",
          });
        };
        opts.signal.addEventListener("abort", member.onAbort, { once: true });
      }

      this.pump();
    });
  }

  private createGang(gangId: string, declaredSize: number): Gang {
    const now = this.clock.now();
    const gang: Gang = {
      gangId,
      declaredSize,
      members: new Map(),
      enqueuedAtMs: now,
      assemblyDeadlineMs: now + this.gangAssemblyTimeoutMs,
      admitted: false,
    };
    this.gangs.push(gang);
    this.gangsById.set(gangId, gang);
    return gang;
  }

  private clearMemberTimers(member: GangMember): void {
    if (member.cancelQueueTimer !== null) {
      member.cancelQueueTimer();
      member.cancelQueueTimer = null;
    }
    if (member.signal && member.onAbort) {
      member.signal.removeEventListener("abort", member.onAbort);
      member.onAbort = null;
    }
  }

  // Clears the index entry only when it still points at this gang, so reaping
  // a de-indexed gang cannot evict a fresh gang that reused the same gangId.
  private removeGang(gang: Gang): void {
    if (this.gangsById.get(gang.gangId) === gang) {
      this.gangsById.delete(gang.gangId);
    }
    const idx = this.gangs.indexOf(gang);
    if (idx >= 0) this.gangs.splice(idx, 1);
  }

  // The pump at the end is required: a blocked head that loses a member may
  // leave room for the gang behind it, and no `release()` fires to drive it.
  private failMember(gang: Gang, member: GangMember, result: AdmitResult): void {
    if (member.settled) return;
    member.settled = true;
    this.clearMemberTimers(member);
    gang.members.delete(member.sessionId);
    if (!gang.admitted) {
      if (gang.members.size === 0) {
        this.removeGang(gang);
      } else if (this.gangsById.get(gang.gangId) === gang) {
        // One member failed, so the gang can never validly complete. De-index it
        // against refill; it stays queued so the survivors are reaped at the
        // assembly deadline.
        this.gangsById.delete(gang.gangId);
      }
    }
    member.resolve(result);
    this.pump();
  }

  // Does not pump; callers drive it.
  private reapGang(gang: Gang, now: number): ReapedGang {
    const count = gang.members.size;
    for (const member of [...gang.members.values()]) {
      if (member.settled) continue;
      member.settled = true;
      this.clearMemberTimers(member);
      member.resolve({
        ok: false,
        reason: "assembly_timeout",
        message: `gang ${gang.gangId} reached only ${count}/${gang.declaredSize} member(s) within the ${this.gangAssemblyTimeoutMs}ms assembly window`,
      });
    }
    gang.members.clear();
    this.removeGang(gang);
    return { gangId: gang.gangId, members: count, ageMs: now - gang.enqueuedAtMs };
  }

  private admitGang(gang: Gang): void {
    // Update bookkeeping before resolving so a resolve callback sees an admitted
    // gang.
    this.removeGang(gang);
    gang.admitted = true;
    this.active += gang.declaredSize;
    for (const member of gang.members.values()) {
      member.settled = true;
      this.clearMemberTimers(member);
      member.resolve({ ok: true });
    }
  }

  // Strict FIFO: only the head is examined. An unassembled head blocks the
  // queue until it fills or its deadline reaps it.
  private pump(): void {
    const now = this.clock.now();
    while (this.gangs.length > 0) {
      const head = this.gangs[0];
      if (head === undefined) break;
      if (head.members.size < head.declaredSize) {
        if (now >= head.assemblyDeadlineMs) {
          this.reapGang(head, now);
          continue;
        }
        break;
      }
      if (this.cap - this.active < head.declaredSize) break;
      this.admitGang(head);
    }
  }

  /** Release one slot. Every call must pair 1:1 with an admitted member. */
  release(): void {
    if (this.active > 0) this.active -= 1;
    this.pump();
  }

  /**
   * Cancel a still-queued member by session id. Its gang can no longer fill, so
   * the remaining members are reaped at the assembly deadline. Returns true iff
   * a queued member was found.
   */
  cancelMember(sessionId: string): boolean {
    for (const gang of this.gangs) {
      if (gang.admitted) continue;
      const member = gang.members.get(sessionId);
      if (member) {
        this.failMember(gang, member, {
          ok: false,
          reason: "aborted",
          message: `session ${sessionId} deleted while queued for a slot`,
        });
        return true;
      }
    }
    return false;
  }

  stats(): { cap: number; active: number; queued: number } {
    let queued = 0;
    for (const gang of this.gangs) {
      if (gang.admitted) continue;
      queued += gang.members.size;
    }
    return { cap: this.cap, active: this.active, queued };
  }

  /** Side-effect free, so a dashboard can poll it. */
  watchdogSnapshot(now: number = this.clock.now()): PoolWatchdogSnapshot {
    let queued = 0;
    let gangsQueued = 0;
    let oldestWaitMs = 0;
    for (const gang of this.gangs) {
      if (gang.admitted || gang.members.size === 0) continue;
      gangsQueued += 1;
      queued += gang.members.size;
      const wait = now - gang.enqueuedAtMs;
      if (wait > oldestWaitMs) oldestWaitMs = wait;
    }
    return {
      queued,
      queuedSlots: queued,
      gangsQueued,
      oldestWaitMs,
      queueWaitWarnMs: this.queueWaitWarnMs,
      queueWaitExceeded: oldestWaitMs > this.queueWaitWarnMs,
      slotHeldWarnMs: this.slotHeldWarnMs,
    };
  }

  slotHeldWarnThresholdMs(): number {
    return this.slotHeldWarnMs;
  }

  /**
   * Reap every un-admitted gang that has not assembled by its deadline, even
   * when it is not at the head: otherwise its members' `pending` records pin a
   * run's finalize forever.
   */
  sweepStalledGangs(now: number = this.clock.now()): ReapedGang[] {
    const reaped: ReapedGang[] = [];
    for (const gang of [...this.gangs]) {
      if (gang.admitted) continue;
      if (gang.members.size >= gang.declaredSize) continue; // assembled
      if (now < gang.assemblyDeadlineMs) continue;
      reaped.push(this.reapGang(gang, now));
    }
    // No `release()` fires here, so pump for the gang behind a reaped head.
    if (reaped.length > 0) this.pump();
    return reaped;
  }

  /**
   * Reject every queued member as `drained` and refuse new admits until the next
   * `init()`. Returns the number of held slots.
   */
  drain(): number {
    this.draining = true;
    this.failPendingMembers("drained", "orchestrator is shutting down; queue rejected");
    return this.active;
  }

  /** Test-only: clear all state regardless of held slots. */
  _resetForTests(): void {
    for (const gang of this.gangs) {
      for (const member of gang.members.values()) {
        this.clearMemberTimers(member);
      }
    }
    this.gangs = [];
    this.gangsById.clear();
    this.active = 0;
    this.draining = false;
  }

  /** Test-only. */
  _gangIndexSizeForTests(): { gangs: number; indexed: number } {
    return { gangs: this.gangs.length, indexed: this.gangsById.size };
  }

  private failPendingMembers(reason: "timeout" | "aborted" | "drained", message: string): void {
    // Snapshot then clear so member resolution cannot disturb iteration.
    const gangs = this.gangs.slice();
    this.gangs = [];
    this.gangsById.clear();
    for (const gang of gangs) {
      for (const member of gang.members.values()) {
        if (member.settled) continue;
        member.settled = true;
        this.clearMemberTimers(member);
        member.resolve({ ok: false, reason, message });
      }
      gang.members.clear();
    }
  }
}

function generateSyntheticSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(SYNTHETIC_SID_RANDOM_BYTES).toString("hex");
  return `${SYNTHETIC_SID_PREFIX}${ts}-${rand}`;
}
