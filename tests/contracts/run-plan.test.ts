import { describe, expect, it } from "vitest";
import { parseRunPlanV1, runPlanV1Schema } from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

function validRunPlan(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 1,
      planId: "register-account-happy-path",
      scenario: "New visitor registers an account",
      spec: {
        specVersion: 2,
        source: { kind: "action", id: "register-account" },
      },
      steps: [
        {
          call: { surface: "web", module: "registration", verb: "submit" },
          body: { name: "Person A", email: "user@example.com", password: "$PASSWORD" },
          assert: [{ expr: ".data.submitted == true", check: "form submitted" }],
        },
      ],
    }),
  );
}

describe("RunPlan v1 schema", () => {
  it("parses a resolved plan and preserves provenance back to its RunSpec", () => {
    const plan = parseRunPlanV1(validRunPlan());
    expect(plan.planId).toBe("register-account-happy-path");
    expect(plan.spec).toEqual({
      specVersion: 2,
      source: { kind: "action", id: "register-account" },
    });
    expect(plan.steps[0]?.call.verb).toBe("submit");
    expect(plan.steps[0]?.body?.password).toBe("$PASSWORD");
  });

  it("rejects an empty steps list", () => {
    expect(runPlanV1Schema.safeParse({ ...validRunPlan(), steps: [] }).success).toBe(false);
  });

  it("rejects placeholder call addresses in resolved steps (literal addresses hold post-compile)", () => {
    const plan = validRunPlan();
    const step = (plan.steps as { call: Record<string, string> }[]).at(0);
    if (!step) throw new Error("fixture has no steps");
    step.call.verb = "$VERB";
    expect(runPlanV1Schema.safeParse(plan).success).toBe(false);
  });

  it("rejects a plan claiming an unsupported RunSpec provenance version", () => {
    const plan = validRunPlan();
    (plan.spec as Record<string, unknown>).specVersion = 1;
    expect(runPlanV1Schema.safeParse(plan).success).toBe(false);
  });

  it("rejects unknown keys (strict shape)", () => {
    const extra = { ...validRunPlan(), sessionHandle: "sess-1" };
    expect(runPlanV1Schema.safeParse(extra).success).toBe(false);
  });
});

describe("RunPlan version gate", () => {
  it("rejects an unsupported plan version, naming RunPlan and both versions", () => {
    try {
      parseRunPlanV1({ ...validRunPlan(), version: 3 });
      expect.unreachable("unsupported versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("RunPlan");
      expect(diagnostic.supported).toBe(1);
      expect(diagnostic.received).toBe(3);
    }
  });
});
