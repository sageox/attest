// The one shared fake CDP session for the guest screencast suites. Extend it
// rather than forking a private stub.

import type { GuestCdpSession } from "../../../src/backends/shuru/guest/stagehand-launch.js";

export interface FakeCdp {
  session: GuestCdpSession;
  sent: string[];
  lastParams: Map<string, unknown>;
  emit(params: unknown): void;
  listenerCount(): number;
  /**
   * With `deferStarts`, one entry per `Page.startScreencast` still in flight,
   * so a test can settle them out of the order they were issued.
   */
  starts: { resolve(): void; reject(error?: Error): void }[];
  /**
   * Whether the next `Page.startScreencast` rejects. Writable mid-test, so a
   * refused start can be followed by one that succeeds.
   */
  failStart: boolean;
}

export function fakeCdpSession(
  opts: {
    off?: boolean;
    failStart?: boolean;
    deferStarts?: boolean;
    respond?: (method: string, params?: object) => Promise<unknown>;
  } = {},
): FakeCdp {
  const listeners = new Set<(params: unknown) => void>();
  const sent: string[] = [];
  const lastParams = new Map<string, unknown>();
  const starts: FakeCdp["starts"] = [];
  const state = { failStart: opts.failStart === true };
  const base = {
    on(event: string, handler: (params: never) => void): void {
      if (event === "Page.screencastFrame") listeners.add(handler as (p: unknown) => void);
    },
    send(method: string, params?: object): Promise<unknown> {
      sent.push(method);
      lastParams.set(method, params);
      if (opts.respond) return opts.respond(method, params);
      if (method === "Page.startScreencast" && opts.deferStarts === true) {
        return new Promise((resolve, reject) => {
          starts.push({
            resolve: () => resolve({}),
            reject: (error) => reject(error ?? new Error("Target closed")),
          });
        });
      }
      if (state.failStart && method === "Page.startScreencast") {
        return Promise.reject(new Error("Target closed"));
      }
      return Promise.resolve({});
    },
  };
  // `off` is optional on GuestCdpSession, so a session without it must be constructible.
  const session = (opts.off === false
    ? base
    : {
        ...base,
        off(event: string, handler: (params: never) => void): void {
          if (event === "Page.screencastFrame") listeners.delete(handler as (p: unknown) => void);
        },
      }) as unknown as GuestCdpSession;
  return {
    session,
    sent,
    lastParams,
    starts,
    emit: (params) => {
      for (const handler of [...listeners]) handler(params);
    },
    listenerCount: () => listeners.size,
    get failStart(): boolean {
      return state.failStart;
    },
    set failStart(value: boolean) {
      state.failStart = value;
    },
  };
}

export function cdpFrame(data = "AQID", sessionId = 7): unknown {
  return { data, sessionId, metadata: { deviceWidth: 800, deviceHeight: 600 } };
}
