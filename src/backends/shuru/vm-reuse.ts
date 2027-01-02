/**
 * `sessionReuse`: the host half of VM reuse. A VM
 * whose session ended cleanly and never touched a secret waits here for a
 * later session with the same boot inputs.
 *
 * Kept apart from `provider.ts` on purpose: with `sessionReuse: "off"` nothing
 * here runs, and the adapter reaches it through a few calls only.
 */

import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

import type { SessionSpec } from "../../runtime/orchestrator/provider.js";
import type { ResolvedShuruConfig } from "./config.js";
import { HOME_VARIABLES, ROUTE, type RearmRequest } from "./protocol.js";
import { DaemonTransport } from "./transport.js";

/** How long a graceful shutdown request gets before an idle VM is killed outright. */
const IDLE_SHUTDOWN_GRACE_MS = 5_000;

/** A booted VM and what the adapter needs to end it. */
export interface WarmVm {
  child: ChildProcess;
  baseUrl: string;
  /** The guest gates `/rearm` on the session it currently holds. */
  requestToken: string;
  substrateVersion: string | undefined;
  /** Untracks the VM from the interrupt sweep and removes its staging tree. Call after the kill. */
  release(): void;
}

/**
 * Whether a running VM keeps this process alive. Its output pipes count
 * separately from the process itself: unref'ing the child alone left a
 * finished run waiting out the whole idle limit.
 */
function holdProcessOpen(child: ChildProcess, hold: boolean): void {
  type Handle = { ref?: () => void; unref?: () => void } | null | undefined;
  for (const handle of [child, child.stdout, child.stderr] as Handle[]) {
    if (hold) handle?.ref?.();
    else handle?.unref?.();
  }
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * How long a SIGKILLed `shuru run` gets to be observed gone. Far above the
 * milliseconds it takes; past it the caller must not assume the memory is free.
 */
const KILL_WAIT_MS = 10_000;

function exitWithin(child: ChildProcess, ms: number): Promise<void> {
  if (exited(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Ends a VM no session owns and releases what the adapter holds for it.
 * Resolves `true` only once the VM process is observed gone: a caller that
 * boots a replacement must not count a merely signaled VM as freed.
 */
export async function reapVm(vm: WarmVm, graceful: boolean): Promise<boolean> {
  if (graceful && !exited(vm.child)) {
    const asked = await new DaemonTransport(vm.baseUrl, vm.requestToken)
      .request(ROUTE.shutdown, { method: "POST", timeoutMs: IDLE_SHUTDOWN_GRACE_MS })
      .then(
        (res) => res.status >= 200 && res.status < 300,
        () => false,
      );
    // A guest that did not take the request will not exit on its own.
    if (asked) await exitWithin(vm.child, IDLE_SHUTDOWN_GRACE_MS);
  }
  if (!exited(vm.child)) {
    try {
      vm.child.kill("SIGKILL");
    } catch {
      // Judged below by whether it is gone.
    }
    await exitWithin(vm.child, KILL_WAIT_MS);
  }
  // Left tracked when still alive, so the interrupt sweep can try again.
  if (!exited(vm.child)) return false;
  vm.release();
  return true;
}

/**
 * Everything a VM is booted with that a rearm cannot change: the command line
 * (network posture, sizing, checkpoint), the mounted content, and what the
 * guest derives Chromium's launch from (device, persona, base URL, browser
 * mode). Content is hashed, never identity-compared (ADR-004 D3 amendment).
 *
 * `undefined` for a session that must never share a VM: one with secret names
 * has a bound placeholder in the guest environment for the VM's whole life.
 */
export function reuseKeyFor(spec: SessionSpec, config: ResolvedShuruConfig): string | undefined {
  if (config.sessionReuse !== "vm") return undefined;
  if ((spec.secretNames ?? []).length > 0) return undefined;
  const hash = createHash("sha256");
  const add = (value: string | Uint8Array) => {
    hash.update(value);
    // A separator, so ("ab", "c") and ("a", "bc") differ.
    hash.update("\0");
  };
  add(
    JSON.stringify([
      config,
      spec.allowHosts,
      spec.allowAllHosts ?? false,
      spec.browser ?? null,
      spec.baseUrl,
      spec.device ?? null,
      spec.persona,
      // The guest resets the directories its first session named as these.
      HOME_VARIABLES.map((name) => spec.env?.[name] ?? null),
    ]),
  );
  if (config.fakeAudioCaptureFile !== undefined) {
    // The boot path refuses anything unusable with its full explanation. Only
    // a regular file is opened here: reading a named pipe would block forever.
    try {
      if (!statSync(config.fakeAudioCaptureFile).isFile()) return undefined;
      add(readFileSync(config.fakeAudioCaptureFile));
    } catch {
      return undefined;
    }
  }
  for (const file of spec.files) {
    add(`${file.location}|${file.role ?? ""}|${file.writable === true}`);
    add(file.content.kind === "text" ? file.content.text : file.content.bytes);
  }
  for (const pkg of spec.executorPackages ?? []) {
    add(`${pkg.name}@${pkg.version}`);
    for (const file of pkg.files) {
      add(`${file.path}|${file.executable === true}`);
      add(file.content.kind === "text" ? file.content.text : file.content.bytes);
    }
  }
  return hash.digest("hex");
}

/**
 * What one session did that decides whether its VM may be reused. The host
 * decides here from what crossed its own connection; the guest supervisor
 * decides again from the daemon's secret registry. Either refusal is enough.
 */
export class SessionReuseVerdict<V extends WarmVm = WarmVm> {
  /** Set once and never cleared: invokes may overlap, and no later one can excuse an earlier one. */
  private dirty: string | undefined;
  /** Invokes sent and not yet answered with an envelope. A thrown one stays counted. */
  private outstanding = 0;
  private prepared = false;

  constructor(
    private readonly pool: WarmVmPool<V>,
    private readonly key: string,
    private readonly vm: V,
  ) {}

  /**
   * Call before the invoke is sent; call the returned function with the
   * envelope it produced. An invoke that never produces one keeps the VM
   * from ever being parked.
   */
  invokeStarted(
    privateInputs: readonly string[] | undefined,
  ): (status: string, exportedPrivate: boolean) => void {
    if ((privateInputs ?? []).length > 0) this.dirty ??= "a private input entered the session";
    this.outstanding += 1;
    let settled = false;
    return (status, exportedPrivate) => {
      if (settled) return;
      settled = true;
      this.outstanding -= 1;
      if (exportedPrivate) this.dirty ??= "the session exported a private value";
      // Any other ending may have stopped halfway through changing the guest:
      // a driver that throws comes back as `failed`, not as a rejection.
      if (status !== "completed") this.dirty ??= `an invocation ended as ${status}`;
    };
  }

  /** The guest disposed the session; any cleanup diagnostic or failure dirties the VM. */
  collectionPrepared(preparation: Promise<{ diagnostics: readonly unknown[] }>): void {
    preparation.then(
      (result) => {
        if (result.diagnostics.length > 0) this.dirty ??= "session cleanup reported a problem";
        else this.prepared = true;
      },
      () => {
        this.dirty ??= "session cleanup failed";
      },
    );
  }

  /**
   * Hands the VM to the pool and answers `true`, or answers `false` when the
   * caller must kill it. A session that was never prepared for collection was
   * not disposed by the guest, so its VM is not reused either.
   */
  park(): boolean {
    if (
      this.dirty !== undefined ||
      this.outstanding !== 0 ||
      !this.prepared ||
      exited(this.vm.child)
    ) {
      return false;
    }
    this.pool.park(this.key, this.vm);
    return true;
  }
}

/**
 * How long a VM may wait for its next session. `beforeExit` never fires in a
 * process that keeps its event loop alive (a server, an embedding app), so
 * without a limit an idle VM would hold its memory (4 GB by default) for the
 * life of that process. Two minutes is longer than the gap between two
 * scenarios of one run, including a run that alternates between two reuse
 * keys, and short enough that the memory is back soon after a run ends. A
 * shorter limit costs only a boot; a longer one costs held memory.
 */
export const DEFAULT_IDLE_LIMIT_MS = 2 * 60 * 1000;

function unkillable(): Error {
  return new Error(
    "a reused microVM could not be killed, so a fresh one is not booted beside it; run `attest prune` once nothing is running",
  );
}

/**
 * Idle VMs by {@link reuseKeyFor}. One per provider, so two configs never
 * share a VM.
 *
 * The pool also keeps the run within the VM count it would have with reuse
 * off. The orchestrator's session cap never reaches an adapter, and a parked
 * VM has already left that cap, so the pool tracks the most sessions it has
 * seen alive at once and never lets idle plus live VMs exceed it: a fresh boot
 * first evicts idle VMs, and waits until they are gone.
 */
export class WarmVmPool<V extends WarmVm = WarmVm> {
  private readonly idle = new Map<string, { vm: V; expiry: NodeJS.Timeout }[]>();
  /** VMs told to stop and not yet seen gone. They still hold their memory. */
  private readonly stopping = new Map<V, Promise<boolean>>();
  private drainArmed = false;
  /** Sessions between `admit` and their release: provisioning, running or tearing down. */
  private live = 0;
  /** The most sessions ever live at once, which is what a run without reuse would hold. */
  private liveHighWater = 0;

  constructor(private readonly idleLimitMs: number = DEFAULT_IDLE_LIMIT_MS) {}

  verdictFor(key: string | undefined, vm: V): SessionReuseVerdict<V> | undefined {
    return key === undefined ? undefined : new SessionReuseVerdict(this, key, vm);
  }

  /** How many VMs wait for a session. For tests. */
  idleCount(): number {
    return [...this.idle.values()].reduce((n, vms) => n + vms.length, 0);
  }

  /**
   * Counts a session from the start of its provision. Call the returned
   * function once its VM is gone or parked, or its provision failed.
   */
  admit(): () => void {
    this.live += 1;
    this.liveHighWater = Math.max(this.liveHighWater, this.live);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.live -= 1;
    };
  }

  /** Ends a VM that left the idle set. It counts against the limit until it is gone. */
  private stop(vm: V, graceful: boolean): Promise<boolean> {
    const gone = reapVm(vm, graceful).then((dead) => {
      if (dead) this.stopping.delete(vm);
      return dead;
    });
    this.stopping.set(vm, gone);
    return gone;
  }

  /** Kills a VM that must not be used again; throws when it will not die. */
  async discard(vm: V): Promise<void> {
    if (!(await this.stop(vm, false))) throw unkillable();
  }

  /**
   * Call before booting a fresh VM for an admitted session. Waits for stopping
   * VMs and evicts idle ones until this boot keeps every VM within the
   * high-water mark, and throws rather than boot beside one that would not die.
   */
  async makeRoomForBoot(): Promise<void> {
    while (this.idleCount() + this.stopping.size + this.live > this.liveHighWater) {
      const [stopping] = this.stopping.values();
      const evicted = stopping === undefined ? this.takeAny() : undefined;
      const gone = stopping ?? (evicted === undefined ? undefined : this.stop(evicted, true));
      if (gone === undefined) return;
      if (!(await gone)) throw unkillable();
    }
  }

  park(key: string, vm: V): void {
    const expiry = setTimeout(() => {
      // Still idle after the limit: give the memory back.
      if (this.remove(key, vm)) void this.stop(vm, true);
    }, this.idleLimitMs);
    // Neither the timer nor the idle VM may hold the process open: the CLI
    // exits by letting the event loop drain, and `beforeExit` then shuts the
    // idle VMs down.
    expiry.unref?.();
    holdProcessOpen(vm.child, false);
    const parked = this.idle.get(key) ?? [];
    parked.push({ vm, expiry });
    this.idle.set(key, parked);
    if (!this.drainArmed) {
      this.drainArmed = true;
      process.once("beforeExit", () => {
        this.drainArmed = false;
        void this.drain();
      });
    }
  }

  private remove(key: string, vm: V): boolean {
    const parked = this.idle.get(key) ?? [];
    const at = parked.findIndex((entry) => entry.vm === vm);
    if (at < 0) return false;
    const [entry] = parked.splice(at, 1);
    if (parked.length === 0) this.idle.delete(key);
    clearTimeout(entry?.expiry);
    // Undo `park`'s unref: the VM is about to hold a session, or be awaited dead.
    holdProcessOpen(vm.child, true);
    return true;
  }

  private take(key: string): V | undefined {
    const vm = this.idle.get(key)?.at(-1)?.vm;
    return vm !== undefined && this.remove(key, vm) ? vm : undefined;
  }

  /** The longest-idle VM of any key. */
  private takeAny(): V | undefined {
    for (const [key, parked] of this.idle) {
      const vm = parked[0]?.vm;
      if (vm !== undefined && this.remove(key, vm)) return vm;
    }
    return undefined;
  }

  /** Shuts every idle VM down the way a session teardown would. */
  async drain(): Promise<void> {
    const vms: V[] = [];
    for (let vm = this.takeAny(); vm !== undefined; vm = this.takeAny()) vms.push(vm);
    for (const vm of vms) void this.stop(vm, true);
    await Promise.all(this.stopping.values());
  }

  /**
   * Opens `spec`'s session inside an idle VM with the same key and returns the
   * VM, the new session's secrets and the guest's hello, still unjudged. A VM
   * that refuses or fails the rearm is killed and the next one tried;
   * `undefined` means the caller boots a fresh VM. `timeoutMs` covers every
   * idle VM tried, so several stuck ones cannot add up.
   */
  async rearm(
    key: string | undefined,
    spec: SessionSpec,
    timeoutMs: number,
  ): Promise<
    { vm: V; requestToken: string; helloProof: string; hello: unknown; rearmMs: number } | undefined
  > {
    if (key === undefined) return undefined;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const vm = this.take(key);
      if (vm === undefined) return undefined;
      const startedAt = Date.now();
      const request: RearmRequest = {
        sessionId: spec.sessionId,
        env: { ...spec.env },
        ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
        requestToken: randomBytes(32).toString("hex"),
        helloProof: randomBytes(32).toString("hex"),
      };
      try {
        if (exited(vm.child)) throw new Error("the idle VM exited");
        const res = await new DaemonTransport(vm.baseUrl, vm.requestToken).request(ROUTE.rearm, {
          payload: request,
          timeoutMs: Math.max(1, deadline - startedAt),
        });
        if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
        const hello: unknown = JSON.parse(res.body.toString("utf8"));
        vm.requestToken = request.requestToken;
        return {
          vm,
          requestToken: request.requestToken,
          helloProof: request.helloProof,
          hello,
          rearmMs: Date.now() - startedAt,
        };
      } catch {
        // Refused (the guest saw a secret), failed its reset, or died: never
        // handed another session.
        await this.discard(vm);
      }
    }
    return undefined;
  }
}
