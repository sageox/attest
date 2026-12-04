import { describe, expect, it } from "vitest";
import type { WarmupPlan } from "../../src/app/config.js";
import type { ResolvedDriver } from "../../src/app/drivers.js";
import { findUnresolvedWarmupAddresses } from "../../src/compiler/resolve-address.js";

// The warm-up is never compiled, so compile's address resolution never sees it:
// this check is the one place a typo'd verb is caught before a session exists.

const noop = async () => ({});

const DRIVERS: ResolvedDriver[] = [
  {
    surface: "web",
    moduleId: "session",
    specifier: "session.ts",
    sourceUrl: new URL("file:///synthetic/drivers/session.ts"),
    verbs: { openSignIn: noop },
  },
  {
    surface: "board",
    moduleId: "greetings",
    specifier: "greetings.ts",
    sourceUrl: new URL("file:///synthetic/drivers/greetings.ts"),
    verbs: { post: noop },
  },
];

function warmup(
  ...calls: ReadonlyArray<{ surface: string; module: string; verb: string }>
): WarmupPlan {
  return {
    scenario: "Warm the sign-in route",
    persona: "probe",
    steps: calls.map((call, i) => ({
      phase: "given",
      stepText: `step ${i}`,
      operations: [
        { call, assert: [{ expr: ".data.ok == true", check: `check ${i}` }] },
        { call, assert: [{ expr: ".data.ok == true", check: `check ${i} again` }] },
      ],
    })),
  };
}

describe("findUnresolvedWarmupAddresses", () => {
  it("resolvesEveryRegisteredAddressToNothing: a warm-up over registered verbs has no unresolved address", () => {
    const plan = warmup(
      { surface: "web", module: "session", verb: "openSignIn" },
      { surface: "board", module: "greetings", verb: "post" },
    );
    expect(findUnresolvedWarmupAddresses(plan, DRIVERS)).toEqual([]);
  });

  it("namesATypodVerbOnce: the diagnostic carries the address, the scenario, and the step, deduped per address", () => {
    // `postt` parses clean because the grammar is literal identifiers. Authored
    // in two steps, twice per step, and reported once: the unit to fix is the
    // address, not each usage site.
    const plan = warmup(
      { surface: "board", module: "greetings", verb: "postt" },
      { surface: "board", module: "greetings", verb: "postt" },
    );
    const diagnostics = findUnresolvedWarmupAddresses(plan, DRIVERS);
    expect(diagnostics).toHaveLength(1);
    const [only] = diagnostics;
    expect(only?.severity).toBe("error");
    expect(only?.code).toBe("attest.warmup.unresolved-address");
    expect(only?.message).toContain('warm-up "Warm the sign-in route" calls board/greetings/postt');
    expect(only?.message).toContain("resolves to no registered driver verb");
    expect(only?.detail).toEqual({
      offender: "board/greetings/postt",
      scenario: "Warm the sign-in route",
      stepText: "step 0",
    });
  });

  it("judgesTheWholeTriple: a registered verb under the wrong surface or module is unresolved", () => {
    // `post` exists, but not on the web surface.
    const plan = warmup({ surface: "web", module: "greetings", verb: "post" });
    const diagnostics = findUnresolvedWarmupAddresses(plan, DRIVERS);
    expect(diagnostics.map((d) => d.detail?.offender)).toEqual(["web/greetings/post"]);
  });
});
