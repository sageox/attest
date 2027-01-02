import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/contracts/events.js";
import {
  ACT_PLAN_DIAGNOSTIC,
  actPlansFileSchema,
  collectActPlans,
  mergeActPlans,
  readActPlans,
  serializeActPlans,
  writeActPlans,
} from "../../src/executors/web-act-plans.js";
import type { ActPlan } from "../../src/executors/web-fast-act.js";

const plan = (n: number, over: Partial<ActPlan> = {}): ActPlan => ({
  key: String(n).repeat(64).slice(0, 64),
  action: "click",
  selector: `body:nth-of-type(1) > button:nth-of-type(${n})`,
  fingerprint: "f".repeat(64),
  valueSpan: null,
  ...over,
});

// Only the fields collectActPlans reads; the journal reader validates the rest.
const operation = (scenario: string, status: string, recorded: ActPlan | undefined) =>
  ({
    kind: "operation-finished",
    scenarioInstanceId: scenario,
    operation: {
      status,
      diagnostics: [
        { severity: "info", code: "attest.web.dispatch", message: "web act" },
        {
          severity: "info",
          code: ACT_PLAN_DIAGNOSTIC,
          message: "web act resolved by the compact resolver",
          detail: { via: recorded ? "model" : "replay", ...(recorded ? { plan: recorded } : {}) },
        },
      ],
    },
  }) as unknown as RunEvent;
const scenario = (id: string, outcome: string) =>
  ({ kind: "scenario-finished", scenarioInstanceId: id, outcome }) as unknown as RunEvent;

describe("collectActPlans", () => {
  it("keeps a plan from a passed step of a passed scenario, and nothing from a replay", () => {
    const out = collectActPlans([
      operation("s1", "passed", plan(1)),
      operation("s1", "passed", undefined),
      scenario("s1", "passed"),
    ]);
    expect(out).toEqual({ plans: [plan(1)], fromFailures: 0, conflicting: 0 });
  });

  it("never records from a failed step or from a scenario that failed later", () => {
    const out = collectActPlans([
      operation("s1", "failed", plan(1)),
      scenario("s1", "failed"),
      // The step passed; the scenario it belongs to did not.
      operation("s2", "passed", plan(2)),
      scenario("s2", "failed"),
      // A scenario that never finished has no verdict to trust.
      operation("s3", "passed", plan(3)),
      operation("s4", "passed", plan(4)),
      scenario("s4", "passed"),
    ]);
    expect(out).toEqual({ plans: [plan(4)], fromFailures: 3, conflicting: 0 });
  });

  it("drops a key two passing steps resolved differently, whatever their order", () => {
    const a = plan(1, { selector: "body:nth-of-type(1) > a:nth-of-type(1)" });
    const b = plan(1, { selector: "body:nth-of-type(1) > b:nth-of-type(1)" });
    const events = (first: ActPlan, second: ActPlan) => [
      operation("s1", "passed", first),
      operation("s2", "passed", second),
      operation("s2", "passed", plan(2)),
      scenario("s1", "passed"),
      scenario("s2", "passed"),
    ];
    const expected = { plans: [plan(2)], fromFailures: 0, conflicting: 1 };
    expect(collectActPlans(events(a, b))).toEqual(expected);
    expect(collectActPlans(events(b, a))).toEqual(expected);
  });

  it("ignores a diagnostic whose plan is not a plan", () => {
    const bad = { ...plan(1), name: "Place order" } as unknown as ActPlan;
    expect(
      collectActPlans([operation("s1", "passed", bad), scenario("s1", "passed")]).plans,
    ).toEqual([]);
  });
});

describe("the plans file", () => {
  it("merges by key and reports what changed", () => {
    const merged = mergeActPlans(
      [plan(1), plan(2)],
      [plan(2, { selector: "body:nth-of-type(1) > moved:nth-of-type(1)" }), plan(3), plan(1)],
    );
    expect(merged).toEqual({
      plans: [
        plan(1),
        plan(2, { selector: "body:nth-of-type(1) > moved:nth-of-type(1)" }),
        plan(3),
      ],
      added: 1,
      updated: 1,
    });
  });

  it("writes the same bytes for the same plans in any order, one plan per line", () => {
    const text = serializeActPlans([plan(2), plan(1)]);
    expect(text).toBe(serializeActPlans([plan(1), plan(2)]));
    expect(text.split("\n").filter((line) => line.includes('"key"'))).toHaveLength(2);
    expect(actPlansFileSchema.parse(JSON.parse(text))).toEqual({
      version: 1,
      plans: [plan(1), plan(2)],
    });
    expect(actPlansFileSchema.parse(JSON.parse(serializeActPlans([])))).toEqual({
      version: 1,
      plans: [],
    });
  });

  it("round-trips through disk, reads a missing file as empty, refuses a malformed one", () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-act-plans-"));
    const file = join(dir, "web-act-plans.json");
    expect(readActPlans(file)).toEqual([]);
    writeActPlans(file, [plan(2), plan(1)]);
    expect(readActPlans(file)).toEqual([plan(1), plan(2)]);
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
    writeFileSync(file, JSON.stringify({ version: 1, plans: [{ key: "short" }] }));
    expect(() => readActPlans(file)).toThrow(/not a web act plans file/);
  });
});
