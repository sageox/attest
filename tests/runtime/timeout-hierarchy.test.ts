import { describe, expect, it } from "vitest";
import {
  ASSUMED_DEFAULT_INVOCATION_TIMEOUT_MS,
  TRANSPORT_OVER_INVOCATION_BUFFER_MS,
  transportTimeoutFor,
} from "../../src/backends/shuru/protocol.js";
import {
  DEFAULT_INVOCATION_TIMEOUT_MS,
  resolveTimeoutHierarchy,
} from "../../src/runtime/daemon.js";
import { DEFAULT_SUBPROC_TIMEOUT_MS } from "../../src/runtime/subproc.js";

describe("resolveTimeoutHierarchy keeps the inner subprocess cap strictly inside the outer invocation timeout (finding .1)", () => {
  it("preservesThePortedFiveMinuteSubprocDefaultAtTheDefaultBudget: large budget keeps the 5-min cap", () => {
    const defaultInvocation = DEFAULT_SUBPROC_TIMEOUT_MS + 60 * 1000;
    const { invocationTimeoutMs, subprocTimeoutMs } = resolveTimeoutHierarchy(defaultInvocation);
    expect(invocationTimeoutMs).toBe(defaultInvocation);
    expect(subprocTimeoutMs).toBe(DEFAULT_SUBPROC_TIMEOUT_MS);
    expect(subprocTimeoutMs).toBeLessThan(invocationTimeoutMs);
  });

  it("coTunesTheInnerCapDownWhenTheCallerLowersTheBudget: a sub-5-min budget shrinks the subproc cap below it", () => {
    for (const invocation of [1000, 5000, 120_000, 130_000, 200_000]) {
      const { subprocTimeoutMs } = resolveTimeoutHierarchy(invocation);
      expect(subprocTimeoutMs).toBeGreaterThan(0);
      expect(subprocTimeoutMs).toBeLessThan(invocation);
    }
  });

  it("neverExceedsTheSubprocDefaultForAnHugeBudget: the inner cap is bounded by the ported default", () => {
    const { subprocTimeoutMs } = resolveTimeoutHierarchy(60 * 60 * 1000);
    expect(subprocTimeoutMs).toBe(DEFAULT_SUBPROC_TIMEOUT_MS);
  });

  it("rejectsAPathologicallyTinyBudgetAtBootRatherThanDegradingSilently: no positive inner cap fits", () => {
    for (const tiny of [0, 1, -5]) {
      let caught: unknown;
      try {
        resolveTimeoutHierarchy(tiny);
      } catch (e) {
        caught = e;
      }
      expect((caught as { name: string }).name).toBe("AttestError");
      expect((caught as { diagnostics: { code: string }[] }).diagnostics[0]?.code).toBe(
        "attest.runtime.timeout-hierarchy",
      );
    }
  });
});

describe("the transport bound sits strictly outside the invocation budget", () => {
  it("mirrorsTheDaemonsOwnDefaultSoLoweringItCannotSilentlyReInvertTheHierarchy", () => {
    // protocol.ts stays dependency-free (it is mounted into sessions), so it
    // mirrors the daemon's default instead of importing it.
    expect(ASSUMED_DEFAULT_INVOCATION_TIMEOUT_MS).toBe(DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it("exceedsTheInvocationBudgetForTheDefaultAndForAnyCallerSuppliedBudget", () => {
    expect(transportTimeoutFor()).toBeGreaterThan(DEFAULT_INVOCATION_TIMEOUT_MS);
    for (const invocation of [1000, 60_000, 300_000, DEFAULT_INVOCATION_TIMEOUT_MS, 30 * 60_000]) {
      expect(transportTimeoutFor(invocation)).toBeGreaterThan(invocation);
    }
  });

  it("leavesTheDaemonRoomToAnswerRatherThanRacingItByAMillisecond", () => {
    expect(transportTimeoutFor(DEFAULT_INVOCATION_TIMEOUT_MS) - DEFAULT_INVOCATION_TIMEOUT_MS).toBe(
      TRANSPORT_OVER_INVOCATION_BUFFER_MS,
    );
    expect(TRANSPORT_OVER_INVOCATION_BUFFER_MS).toBeGreaterThanOrEqual(60_000);
  });
});
