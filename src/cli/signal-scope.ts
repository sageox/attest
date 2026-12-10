/**
 * One owner for SIGINT/SIGTERM across an `attest exec`. A run's session
 * teardown and the system under test both need the signal, and two
 * independent handlers would race: whichever exits first cuts the other's
 * cleanup short. Here every registered cleanup runs to completion before the
 * process exits.
 */
export interface SignalScope {
  /**
   * Same shape as the runner's `registerSignalHandler`, so a run's teardown
   * plugs in directly. Returns the disposer.
   */
  register(cleanup: () => Promise<void>): () => void;
  /**
   * Aborted the moment a signal arrives, before any cleanup runs, so a wait
   * in progress (the system under test's ready wait) stops at once.
   */
  readonly signal: AbortSignal;
  /** True once a signal arrived. Nothing may start after that, above all no dispatch. */
  readonly stopped: boolean;
  /**
   * Settles with {@link INTERRUPTED_EXIT_CODE} once every cleanup has run.
   * Pending until a signal arrives, so await it only when {@link stopped}.
   */
  readonly teardown: Promise<number>;
}

export interface SignalScopeDeps {
  on(signal: NodeJS.Signals, handler: () => void): void;
  off(signal: NodeJS.Signals, handler: () => void): void;
  exit(code: number): void;
}

/** 130, the conventional SIGINT code, as the runner's own handler uses. */
export const INTERRUPTED_EXIT_CODE = 130;

const processDeps: SignalScopeDeps = {
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  exit: (code) => process.exit(code),
};

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

export function createSignalScope(deps: SignalScopeDeps = processDeps): SignalScope {
  const cleanups = new Set<() => Promise<void>>();
  const controller = new AbortController();
  let settleTeardown: (code: number) => void = () => {};
  const teardown = new Promise<number>((resolve) => {
    settleTeardown = resolve;
  });

  // Drained, not snapshotted: a cleanup registered while the others run (work
  // that passed its last check just before the signal) is torn down too,
  // before the exit rather than never.
  const runCleanups = async (): Promise<void> => {
    const ran = new Set<() => Promise<void>>();
    for (;;) {
      const pending = [...cleanups].filter((cleanup) => !ran.has(cleanup));
      if (pending.length === 0) return;
      for (const cleanup of pending) ran.add(cleanup);
      await Promise.allSettled(pending.map((cleanup) => cleanup()));
    }
  };

  const handler = (): void => {
    // A second Ctrl-C must not start a second teardown.
    if (controller.signal.aborted) return;
    controller.abort();
    void runCleanups().finally(() => {
      settleTeardown(INTERRUPTED_EXIT_CODE);
      deps.exit(INTERRUPTED_EXIT_CODE);
    });
  };

  let attached = false;
  const attach = (): void => {
    if (attached) return;
    attached = true;
    for (const signal of SIGNALS) deps.on(signal, handler);
  };
  const detach = (): void => {
    // Once stopped the listeners stay until the exit, so a second Ctrl-C is
    // swallowed instead of killing the process mid-teardown.
    if (!attached || controller.signal.aborted) return;
    attached = false;
    for (const signal of SIGNALS) deps.off(signal, handler);
  };

  return {
    register(cleanup) {
      // Attached only while something needs tearing down, so a finished exec
      // leaves Node's default signal behavior in place.
      cleanups.add(cleanup);
      attach();
      return () => {
        if (!cleanups.delete(cleanup)) return;
        if (cleanups.size === 0) detach();
      };
    },
    signal: controller.signal,
    get stopped() {
      return controller.signal.aborted;
    },
    teardown,
  };
}
