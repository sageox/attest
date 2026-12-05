/**
 * One program in one pseudo-terminal: its screen (xterm), what it reports
 * about itself (OSC 7501 / 7577), and the waits and signals that drive it.
 *
 * Output flows one way: PTY bytes go to the status reader first (synchronous,
 * so a waiter sees every report), then to xterm (asynchronous). Every wait is
 * a condition re-checked when xterm finishes a write, a report is accepted,
 * or the program exits; nothing here sleeps to synchronize.
 */
import {
  findProgramStatus,
  matchesStatusWait,
  programObservation,
} from "../../runtime/program-observation.js";
import {
  type ProgramEvent,
  type ProgramStatusEvent,
  ProgramStatusReader,
} from "../../runtime/program-status.js";
import { type TuiKey, keyBytes } from "./keys.js";
import type { PtyBackend, PtyExit, PtyProcess } from "./pty/backend.js";
import type { TuiExit, TuiObservation, TuiStatusWait } from "./schema.js";
import { ScreenModel } from "./screen-model.js";

export type WaitCondition =
  // Compiled with the `d` flag: a match reports where each group sits.
  | { kind: "text"; regex: RegExp }
  | { kind: "status"; wait: TuiStatusWait }
  | { kind: "stable"; ms: number };

type Span = [start: number, end: number];

/**
 * Where a text wait matched, as offsets into the screen text it read rather
 * than substrings: the executor masks that text, then cuts the match and its
 * groups out of it, so a secret the rows split is masked in them too.
 */
export type ScreenMatch = { screen: string; whole: Span; groups: (Span | null)[] };

export type WaitResult =
  | { kind: "matched"; match: ScreenMatch | null; statusMatch: ProgramStatusEvent | null }
  | { kind: "exited" }
  | { kind: "timeout" }
  | { kind: "aborted" };

export interface SessionOptions {
  handle: string;
  backend: PtyBackend;
  command: string;
  args: string[];
  cwd: string;
  /** The program's whole environment, OSC7577_TOKEN included when there is one. */
  env: Record<string, string>;
  /** The OSC 7577 token in `env`, or null when the program was given none. */
  token: string | null;
  columns: number;
  rows: number;
  tag: string | null;
}

interface StatusWaiter {
  wait: TuiStatusWait;
  found: ProgramStatusEvent | null;
  wake: () => void;
}

// Bytes handed to xterm but not yet parsed. Past the high mark the PTY is no
// longer read, so a program that prints faster than xterm parses waits in the
// kernel instead of growing our memory; reading resumes below the low mark.
const HIGH_WATER_BYTES = 1024 * 1024;
const LOW_WATER_BYTES = 256 * 1024;

// Before SIGKILL: long enough for a Node program on a machine at load 100+
// to run its SIGTERM handler, after which it is killed anyway.
const STOP_GRACE_MS = 2_000;
// Confirming the whole group is gone. Past this the cleanup is reported as
// unconfirmed rather than waited on forever.
const STOP_CAP_MS = 10_000;
// Descendants report nothing when they exit, so while stopping the group is polled.
const GROUP_POLL_MS = 50;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TuiSession {
  readonly handle: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly tag: string | null;
  readonly token: string | null;
  readonly canResize: boolean;
  private readonly screen: ScreenModel;
  private readonly reader: ProgramStatusReader;
  private readonly pty: PtyProcess;
  private readonly listeners = new Set<() => void>();
  private readonly statusWaiters = new Set<StatusWaiter>();
  private exitState: TuiExit | null = null;
  // Set the moment the backend reports exit, before the final screen is
  // parsed: from then on the PTY's descriptor may be closed and its number
  // reused, so nothing is written to it.
  private ended = false;
  private text = "";
  private changedAt = performance.now();
  private pendingBytes = 0;
  private paused = false;
  private fault: string | null = null;
  private stopping: Promise<boolean> | null = null;
  // Set once the whole group is confirmed gone: from then on its pid may
  // belong to someone else, so it is never signalled again.
  private gone = false;
  private closed = false;

  /** Throws when the backend cannot start the program. */
  constructor(options: SessionOptions) {
    this.handle = options.handle;
    this.command = options.command;
    this.args = options.args;
    this.tag = options.tag;
    this.token = options.token;
    this.canResize = options.backend.canResize;
    this.reader = new ProgramStatusReader({
      ...(options.token ? { resumeToken: options.token } : {}),
      onAccept: (event) => this.onAccept(event),
    });
    this.screen = new ScreenModel(options.columns, options.rows, (data) => this.reply(data));
    try {
      this.pty = options.backend.spawn(
        {
          command: options.command,
          args: options.args,
          cwd: options.cwd,
          env: options.env,
          columns: options.columns,
          rows: options.rows,
        },
        { data: (bytes) => this.onData(bytes), exit: (exit) => this.onExit(exit) },
      );
    } catch (error) {
      this.screen.dispose();
      throw error;
    }
  }

  /** The program has exited and its last screen is parsed. */
  get exit(): TuiExit | null {
    return this.exitState;
  }

  /** What went wrong processing output since the last call, if anything; cleared when read. */
  takeFault(): string | null {
    const fault = this.fault;
    this.fault = null;
    return fault;
  }

  helperOutput(): string {
    return this.pty.helperOutput();
  }

  /** The status chip a screenshot shows: the latest report, closed vocabulary only. */
  status(): ProgramStatusEvent | null {
    return this.reader.current();
  }

  /** The screen once everything received so far is parsed. */
  async observe(): Promise<TuiObservation> {
    await this.screen.flush();
    const snapshot = this.screen.snapshot();
    return {
      handle: this.handle,
      columns: snapshot.columns,
      rows: snapshot.rows,
      lines: snapshot.lines,
      text: snapshot.lines.join("\n"),
      cursor: snapshot.cursor,
      title: snapshot.title,
      exit: this.exitState,
      program: programObservation(this.reader),
    };
  }

  type(text: string): void {
    if (!this.ended) this.pty.write(text);
  }

  async press(keys: readonly TuiKey[]): Promise<void> {
    // Parsed first, so a cursor-mode switch the program just sent is honored.
    await this.screen.flush();
    const applicationCursor = this.screen.applicationCursor;
    if (!this.ended) this.pty.write(keys.map((key) => keyBytes(key, applicationCursor)).join(""));
  }

  /** Throws when the backend cannot resize. */
  async resize(columns: number, rows: number): Promise<void> {
    await this.screen.flush();
    // The emulator first: the program redraws on SIGWINCH, and that redraw
    // must be parsed at the new size.
    this.screen.resize(columns, rows);
    // Reflow can change the text with no output at all.
    this.refreshText();
    this.pty.resize(columns, rows);
  }

  waitFor(condition: WaitCondition, timeoutMs: number, signal: AbortSignal): Promise<WaitResult> {
    return new Promise((resolve) => {
      let settled = false;
      let stableTimer: NodeJS.Timeout | undefined;
      const finish = (result: WaitResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearTimeout(stableTimer);
        this.listeners.delete(check);
        if (waiter) this.statusWaiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const check = (): void => {
        const result = this.evaluate(condition, waiter, (remainingMs) => {
          clearTimeout(stableTimer);
          stableTimer = setTimeout(check, remainingMs);
        });
        if (result) finish(result);
        else if (this.exitState !== null || this.closed) finish({ kind: "exited" });
      };
      const onAbort = (): void => finish({ kind: "aborted" });
      const waiter: StatusWaiter | null =
        condition.kind === "status" ? { wait: condition.wait, found: null, wake: check } : null;
      const deadline = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
      // Registered before the first check, in one synchronous turn: a report
      // accepted from here on is caught even if the reader's bounded log has
      // evicted it by the time anyone looks.
      if (waiter) this.statusWaiters.add(waiter);
      this.listeners.add(check);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      else check();
    });
  }

  /**
   * Sends `signal` to the program's process group, escalates to SIGKILL after
   * a grace period, and resolves true once the program has exited and no
   * process of its group is left; false if that could not be confirmed in time.
   */
  stop(signal: "SIGTERM" | "SIGINT" | "SIGKILL"): Promise<boolean> {
    if (this.stopping) return this.stopping;
    if (this.gone || (this.exitState !== null && !this.pty.alive())) {
      this.markGone();
      return Promise.resolve(true);
    }
    const stopping = new Promise<boolean>((resolve) => {
      const done = (confirmed: boolean): void => {
        clearTimeout(escalation);
        clearTimeout(cap);
        clearInterval(poll);
        this.listeners.delete(check);
        if (confirmed) this.markGone();
        resolve(confirmed);
      };
      const check = (): void => {
        if (this.exitState !== null && !this.pty.alive()) done(true);
      };
      const escalation =
        signal === "SIGKILL" ? undefined : setTimeout(() => this.signal("SIGKILL"), STOP_GRACE_MS);
      const cap = setTimeout(() => done(false), STOP_CAP_MS);
      const poll = setInterval(check, GROUP_POLL_MS);
      this.listeners.add(check);
      this.signal(signal);
      check();
    });
    // An unconfirmed stop may be retried; a confirmed one short-circuits on `gone`.
    this.stopping = stopping;
    void stopping.then(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    return stopping;
  }

  /** Kills the program's group and frees the screen. Resolves false if the kill could not be confirmed. */
  async dispose(): Promise<boolean> {
    const confirmed = await this.stop("SIGKILL");
    this.closed = true;
    this.notify();
    this.pty.release();
    this.screen.dispose();
    return confirmed;
  }

  private markGone(): void {
    this.gone = true;
    this.pty.release();
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.gone) return;
    try {
      this.pty.signal(signal);
    } catch (error) {
      this.fault ??= `could not send ${signal}: ${message(error)}`;
    }
  }

  private evaluate(
    condition: WaitCondition,
    waiter: StatusWaiter | null,
    rearm: (remainingMs: number) => void,
  ): WaitResult | null {
    switch (condition.kind) {
      case "text": {
        const found = condition.regex.exec(this.text);
        if (!found) return null;
        // A group that did not take part has no offsets, and reads as null.
        const groups = found.slice(1).map((_, index): Span | null => {
          const span = found.indices?.[index + 1];
          return span ? [span[0], span[1]] : null;
        });
        const whole: Span = [found.index, found.index + found[0].length];
        return { kind: "matched", match: { screen: this.text, whole, groups }, statusMatch: null };
      }
      case "status": {
        const found = findProgramStatus(this.reader, condition.wait) ?? waiter?.found ?? null;
        return found ? { kind: "matched", match: null, statusMatch: found } : null;
      }
      case "stable": {
        // Bytes not yet parsed may change the screen; their write callback re-checks.
        if (this.pendingBytes > 0) return null;
        const quietMs = performance.now() - this.changedAt;
        if (quietMs >= condition.ms) return { kind: "matched", match: null, statusMatch: null };
        rearm(condition.ms - quietMs);
        return null;
      }
    }
  }

  // Stream handlers below never throw: an exception here would surface as an
  // uncaught error in the session daemon, far from the step that caused it.

  private onAccept(event: ProgramEvent): void {
    for (const waiter of this.statusWaiters)
      if (
        waiter.found === null &&
        (waiter.wait.after === undefined || event.seq > waiter.wait.after) &&
        matchesStatusWait(event, waiter.wait)
      ) {
        waiter.found = event;
        waiter.wake();
      }
  }

  private onData(bytes: Uint8Array): void {
    try {
      this.reader.feed("stdout", bytes);
      this.pendingBytes += bytes.length;
      if (!this.paused && this.pendingBytes > HIGH_WATER_BYTES) {
        this.paused = true;
        this.pty.pause();
      }
      this.screen.write(bytes, () => this.onParsed(bytes.length));
    } catch (error) {
      this.fault ??= `could not process output: ${message(error)}`;
    }
  }

  private onParsed(length: number): void {
    try {
      this.pendingBytes -= length;
      if (this.paused && this.pendingBytes < LOW_WATER_BYTES) {
        this.paused = false;
        this.pty.resume();
      }
      this.refreshText();
      this.notify();
    } catch (error) {
      this.fault ??= `could not read the screen: ${message(error)}`;
    }
  }

  /** The text waits read, and when it last changed (what `stable` measures). */
  private refreshText(): void {
    const text = this.screen.snapshot().lines.join("\n");
    if (text !== this.text) {
      this.text = text;
      this.changedAt = performance.now();
    }
  }

  private onExit(exit: PtyExit): void {
    this.ended = true;
    // The final screen must be parsed before anyone is told the program ended.
    void this.screen.flush().then(() => {
      try {
        this.reader.end("stdout");
        this.exitState = exit;
        this.notify();
      } catch (error) {
        this.fault ??= `could not record the exit: ${message(error)}`;
      }
    });
  }

  /** Bytes the terminal answers with: query replies from xterm, or our OSC 7501 reply. */
  private reply(data: string): void {
    if (this.ended) return;
    try {
      this.pty.write(data);
    } catch (error) {
      this.fault ??= `could not answer the program: ${message(error)}`;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
