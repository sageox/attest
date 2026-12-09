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
}

export interface SignalScopeDeps {
  on(signal: NodeJS.Signals, handler: () => void): void;
  off(signal: NodeJS.Signals, handler: () => void): void;
  exit(code: number): void;
}

const processDeps: SignalScopeDeps = {
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  exit: (code) => process.exit(code),
};

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

export function createSignalScope(deps: SignalScopeDeps = processDeps): SignalScope {
  const cleanups = new Set<() => Promise<void>>();
  let fired = false;
  const handler = (): void => {
    // A second Ctrl-C must not start a second teardown.
    if (fired) return;
    fired = true;
    void Promise.allSettled([...cleanups].map((cleanup) => cleanup())).finally(() =>
      // 130, the conventional SIGINT code, as the runner's own handler uses.
      deps.exit(130),
    );
  };
  return {
    register(cleanup) {
      // Attached only while something needs tearing down, so a finished exec
      // leaves Node's default signal behavior in place.
      if (cleanups.size === 0) for (const signal of SIGNALS) deps.on(signal, handler);
      cleanups.add(cleanup);
      return () => {
        if (!cleanups.delete(cleanup)) return;
        if (cleanups.size === 0) for (const signal of SIGNALS) deps.off(signal, handler);
      };
    },
  };
}
