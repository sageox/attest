import { describe, expect, it } from "vitest";
import { type ExecutorInstances, createVerbContext } from "../src/app/index.js";
import {
  RUNTIME_ENVELOPE_VERSION,
  RUN_PLAN_VERSION,
  diagnosticSchema,
  parseRunPlanV1,
  parseRunSpecV2,
  parseRuntimeEnvelope,
} from "../src/contracts/index.js";
import {
  AttestError,
  type CallAddress,
  type DriverVerb,
  type ExecutorContext,
  type ExecutorOutcome,
  type InteractionExecutor,
  type RawOf,
  type RuntimeEnvelope,
  SCENARIO_REPORT_VERSION,
  parseScenarioReport,
} from "../src/index.js";
import app from "./fixtures/plan-example-app/attest.server.js";
import type { WebAction } from "./fixtures/plan-example-app/executors.js";

// One connected flow through the public barrel: each stage consumes the
// previous stage's output, so a break anywhere in the chain fails here instead
// of hiding between independently green suites.

const TRACE_STARTED_AT = "2026-01-01T00:00:00.000Z";

const addressKey = (call: CallAddress): string => `${call.surface}/${call.module}/${call.verb}`;

// Not the shared tests/helpers fake: the plan-example drivers hard-code
// webExecutor's goto/act/extract actions.
function runWebAction(action: WebAction): ExecutorOutcome<RawOf<WebAction>> {
  switch (action.kind) {
    case "goto":
      return {
        status: "completed",
        raw: { url: `https://app.example.test${action.payload.path}` },
      };
    case "act":
      return { status: "completed", raw: { done: true } };
    case "extract":
      // Visible ⇒ welcome.getSignedInState reports { signedIn: true }.
      return { status: "completed", raw: { visible: true } };
  }
}

const webInstance: InteractionExecutor<WebAction> = {
  id: "web",
  async execute<A extends WebAction>(action: A) {
    // Single cast: TS cannot narrow the generic A through runWebAction's
    // switch; each per-kind return is still checked there.
    return runWebAction(action) as ExecutorOutcome<RawOf<A>>;
  },
};

const executorCtx: ExecutorContext = { signal: new AbortController().signal };

// `$PASSWORD` shows a placeholder staying legal in operation data while every
// call address is literal.
const wireRunSpec = JSON.parse(
  JSON.stringify({
    version: 2,
    source: { kind: "action", id: "register-account" },
    operations: [
      {
        call: { surface: "web", module: "registration", verb: "submit" },
        body: { name: "Person A", email: "user@example.com", password: "$PASSWORD" },
        assert: [{ expr: ".submitted == true", check: "registration form was submitted" }],
        exports: { REGISTRATION_SUBMITTED: ".submitted" },
      },
      {
        call: { surface: "web", module: "welcome", verb: "getSignedInState" },
        assert: [{ expr: ".signedIn == true", check: "user is signed in after registration" }],
      },
    ],
  }),
);

describe("tracer", () => {
  it("tracer: registration -> resolution -> RunPlan -> dispatch -> envelope -> report", async () => {
    const registry = await app.finalize();

    const spec = parseRunSpecV2(wireRunSpec);

    // The resolved verb functions are kept: the dispatch walk below runs these,
    // not freshly looked-up ones.
    const resolvedVerbs = new Map<string, DriverVerb>();
    for (const op of spec.operations) {
      resolvedVerbs.set(addressKey(op.call), registry.resolveVerb(op.call));
    }

    // The JSON round-trip proves the derived plan is genuine wire JSON before the
    // versioned parse.
    const plan = parseRunPlanV1(
      JSON.parse(
        JSON.stringify({
          version: RUN_PLAN_VERSION,
          planId: "register-account-plan",
          scenario: "New user registers and lands on the welcome screen",
          spec: { specVersion: spec.version, source: spec.source },
          steps: spec.operations.map((op) => ({
            call: op.call,
            ...(op.body !== undefined && { body: op.body }),
            ...(op.assert !== undefined && { assert: op.assert }),
            ...(op.exports !== undefined && { exports: op.exports }),
          })),
        }),
      ),
    );
    expect(plan.steps.map((s) => addressKey(s.call))).toEqual([
      "web/registration/submit",
      "web/welcome/getSignedInState",
    ]);

    const executors: ExecutorInstances = new Map([["web", webInstance]]);
    const verbCtx = createVerbContext({ executors, ctx: executorCtx });
    const envelopes: RuntimeEnvelope[] = [];
    for (const step of plan.steps) {
      const verb = resolvedVerbs.get(addressKey(step.call));
      if (typeof verb !== "function") {
        throw new Error(`tracer: plan step ${addressKey(step.call)} lost its resolved verb`);
      }
      const result = await verb(verbCtx, step.body);
      // The verb returned, so infrastructure status is "completed"; business
      // pass/fail stays with the step's assertions.
      envelopes.push(
        parseRuntimeEnvelope({
          version: RUNTIME_ENVELOPE_VERSION,
          status: "completed",
          data: result,
          diagnostics: [],
          timing: { startedAt: TRACE_STARTED_AT, durationMs: 0 },
        }),
      );
    }

    // submit issues goto, 4 acts (name/email/password fills, create click) and
    // the post-submit extract; getSignedInState issues one extract.
    expect(verbCtx.timeline.entries()).toEqual([
      { event: "dispatch", executor: "web", kind: "goto", status: "completed" },
      { event: "dispatch", executor: "web", kind: "act", status: "completed" },
      { event: "dispatch", executor: "web", kind: "act", status: "completed" },
      { event: "dispatch", executor: "web", kind: "act", status: "completed" },
      { event: "dispatch", executor: "web", kind: "act", status: "completed" },
      { event: "dispatch", executor: "web", kind: "extract", status: "completed" },
      { event: "dispatch", executor: "web", kind: "extract", status: "completed" },
    ]);
    expect(envelopes.map((e) => e.data)).toEqual([{ submitted: true }, { signedIn: true }]);

    const operations = plan.steps.map((step, i) => ({
      call: step.call,
      status: envelopes[i].status === "completed" ? ("passed" as const) : ("failed" as const),
      durationMs: envelopes[i].timing.durationMs,
      diagnostics: envelopes[i].diagnostics,
      evidence: [],
      checks: [],
    }));
    const allPassed = operations.every((s) => s.status === "passed");
    const report = parseScenarioReport(
      JSON.parse(
        JSON.stringify({
          version: SCENARIO_REPORT_VERSION,
          scenario: plan.scenario,
          rule: null,
          outcome: allPassed ? "passed" : "failed",
          sessionStatus: envelopes.every((e) => e.status === "completed") ? "completed" : "failed",
          startedAt: TRACE_STARTED_AT,
          durationMs: 0,
          sessions: [{ persona: "visitor", sessionId: "sid_tracer", baseRelease: null }],
          steps: [
            {
              stepText: plan.scenario,
              phase: "when",
              persona: "visitor",
              source: { l2File: "business-actions/register-account.md", kind: "action" },
              status: allPassed ? "passed" : "failed",
              startedAt: TRACE_STARTED_AT,
              durationMs: 0,
              operations,
            },
          ],
          pulledEvidence: [],
          diagnostics: [],
          llm: {
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            cachedInputTokens: 0,
            inferenceTimeMs: 0,
            costUsd: 0,
            verbCallCount: 0,
            meteredCallCount: 0,
            llmCallCount: 0,
          },
        }),
      ),
    );

    const flatOps = report.steps.flatMap((s) => s.operations);
    expect(report.scenario).toBe(plan.scenario);
    expect(flatOps.map((s) => addressKey(s.call))).toEqual(
      plan.steps.map((s) => addressKey(s.call)),
    );
    expect(flatOps.map((s) => s.status)).toEqual(["passed", "passed"]);
    expect(report.outcome).toBe("passed");
    expect(report.sessionStatus).toBe("completed");
  });

  it("tracer fails at the resolution arrow when a spec address has no registered verb", async () => {
    const registry = await app.finalize();
    // A well-formed address that resolves to nothing: the compile stub, not the
    // parser, is what must stop the tracer.
    const spec = parseRunSpecV2(
      JSON.parse(
        JSON.stringify({
          version: 2,
          source: { kind: "action", id: "register-account" },
          operations: [{ call: { surface: "web", module: "registration", verb: "cancel" } }],
        }),
      ),
    );
    try {
      registry.resolveVerb(spec.operations[0].call);
      throw new Error("expected resolveVerb to throw for an unregistered verb");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      const diag = diagnosticSchema.parse((err as AttestError).diagnostics[0]);
      expect(diag.code).toBe("attest.compile.unresolved-address");
      expect(diag.detail?.offender).toBe("web/registration/cancel");
    }
  });
});
