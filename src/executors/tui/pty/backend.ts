/**
 * The seam between a session and the pseudo-terminal it runs in. Two
 * implementations: node-pty (native, resizable) and script(1) (no native
 * code, fixed size). Attest's Shuru backend runs executors in a Linux guest,
 * where a node-pty binary built on the host Mac cannot load; script(1) is why
 * the executor still works there.
 */
import { constants } from "node:os";

export type PtyBackendName = "node-pty" | "script";

/** How a session's program ended. `code` is null when a signal ended it. */
export type PtyExit = { code: number | null; signal: string | null };

export interface PtySpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  columns: number;
  rows: number;
}

/**
 * Called from stream handlers. Implementations must call `exit` exactly once,
 * after the last `data`, so a reader of the screen at exit sees all of it.
 */
export interface PtyEvents {
  data(bytes: Uint8Array): void;
  exit(exit: PtyExit): void;
}

export interface PtyProcess {
  /** Keystrokes and terminal replies, as the program reads them from its terminal. */
  write(data: string): void;
  /** Only when the backend's `canResize`; throws otherwise. */
  resize(columns: number, rows: number): void;
  /** Flow control: stop reading output until `resume`, so unread output stays in the kernel, not in memory. */
  pause(): void;
  resume(): void;
  /** Sends a signal to the program's process group (and, for SIGKILL, to any helper the backend started). */
  signal(signal: NodeJS.Signals): void;
  /** Whether any process of the program's group, or a backend helper, still exists. */
  alive(): boolean;
  /** Releases the backend's own handles. Idempotent; never kills the program on its own. */
  release(): void;
  /** What the backend's helper wrote to its own stderr (bounded), for diagnostics. */
  helperOutput(): string;
}

export interface PtyBackend {
  readonly name: PtyBackendName;
  readonly canResize: boolean;
  /** Throws when the program cannot be started at all. */
  spawn(request: PtySpawnRequest, events: PtyEvents): PtyProcess;
}

/** Signals a whole process group; a group that is already gone is not an error. */
export function signalGroup(pgid: number, signal: NodeJS.Signals | 0): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM means a process exists that we may not signal: still alive.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const SIGNAL_NAMES = new Map<number, string>(
  Object.entries(constants.signals).map(([name, number]) => [number, name]),
);

/** `SIGTERM` for 15; the number as text for a signal this platform does not name. */
export function signalName(signal: number): string {
  return SIGNAL_NAMES.get(signal) ?? String(signal);
}

/** Keeps only the last `max` characters: helper stderr is diagnostic, never unbounded. */
export function appendBounded(current: string, chunk: string, max: number): string {
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}
