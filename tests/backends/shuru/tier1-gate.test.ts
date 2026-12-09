import { describe, expect, it } from "vitest";

import { skipOrRequire } from "./tier1.js";

/**
 * A tier-1 suite skips when the substrate is missing. A CI job that exists to
 * boot real VMs sets ATTEST_REQUIRE_TIER1=1 so the same absence fails it
 * instead of passing it with nothing booted.
 */

const MISSING = "shuru is not installed (see scripts/attest-base/README.md)";

describe("the tier-1 substrate gate", () => {
  it("skipsWithTheReasonWhenTheRunDoesNotRequireTheSubstrate", () => {
    expect(skipOrRequire("exec.tier1", MISSING, {})).toBe(MISSING);
    // Only the exact opt-in requires it, so a stray value keeps today's skip.
    expect(skipOrRequire("exec.tier1", MISSING, { ATTEST_REQUIRE_TIER1: "0" })).toBe(MISSING);
  });

  it("failsLoudlyWhenTheRunRequiresTheSubstrateAndItIsMissing", () => {
    expect(() => skipOrRequire("exec.tier1", MISSING, { ATTEST_REQUIRE_TIER1: "1" })).toThrow(
      `exec.tier1: ATTEST_REQUIRE_TIER1=1, but the tier-1 substrate is unavailable: ${MISSING}`,
    );
  });

  it("letsAnAvailableSubstrateRunWhetherOrNotItIsRequired", () => {
    expect(skipOrRequire("exec.tier1", null, { ATTEST_REQUIRE_TIER1: "1" })).toBeNull();
    expect(skipOrRequire("exec.tier1", null, {})).toBeNull();
  });
});
