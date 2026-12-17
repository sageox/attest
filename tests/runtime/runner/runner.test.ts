// Only the substrate is faked (FakeProvider + FakeDaemonClient); the plan walk
// and the Orchestrator are real. No sleeps, no wall-clock assertions.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  type RunPlanStep,
  ZERO_LLM_ROLLUP,
  flattenScenarioOperations,
  parseRunPlanV1,
} from "../../../src/contracts/index.js";
import type { Operation, RunEvent } from "../../../src/contracts/index.js";
import { ATTEST_VERSION, ENGINE_NAME, parseRunReport } from "../../../src/index.js";
import type {
  ExpandedRunPlan,
  JsonObject,
  LlmUsage,
  ScenarioReport,
  SessionSpec,
} from "../../../src/index.js";
import {
  ACTUAL_JSON_CHAR_CAP,
  Orchestrator,
  SessionPool,
  runPlans,
} from "../../../src/runtime/index.js";
import type { RunnerOptions } from "../../../src/runtime/index.js";
import { deferred, flush, manualScheduler } from "../harness.js";
import {
  type FakeDaemonClient,
  FakeProvider,
  completedEnvelope,
  timeoutEnvelope,
} from "../orchestrator/fake-provider.js";

const BASE = "https://sut.example";

function makeOrch(cap = 8): { orch: Orchestrator; provider: FakeProvider } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool });
  return { orch, provider };
}

// The Gherkin identity fields are overridable so a suite can tell the runner's
// threading of them into events from a hardcode.
function xplan(args: {
  persona: string;
  feature: string;
  scenario: string;
  instanceId: string;
  planId: string;
  steps: RunPlanStep[];
  phase?: "given" | "when" | "then";
  rule?: string | null;
  stepText?: string;
  l2File?: string;
  sourceKind?: "action" | "verification";
}): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId: args.planId,
    scenario: args.scenario,
    spec: { specVersion: 2, source: { kind: args.sourceKind ?? "action", id: "src" } },
    steps: args.steps,
  });
  return {
    persona: args.persona,
    feature: args.feature,
    phase: args.phase ?? "when",
    rule: args.rule ?? null,
    l2File: args.l2File ?? "business-actions/src.md",
    scenarioInstanceId: args.instanceId,
    stepText: args.stepText ?? args.scenario,
    plan,
  };
}

function ops(report: ScenarioReport | undefined): Operation[] {
  return report === undefined ? [] : flattenScenarioOperations(report);
}

function baseOpts(orch: Orchestrator, extra: Partial<RunnerOptions> = {}): RunnerOptions {
  return { orchestrator: orch, baseUrl: BASE, ...extra };
}

async function waitUntil(predicate: () => boolean, desc: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`waitUntil timed out: ${desc}`);
}

describe("multi-persona scenario flows exports across personas", () => {
  const INVITE = "https://x/invite/abc";
  const INSTANCE = "features-social-invite-alice-invites-bob-i0";

  function invitePlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "alice",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: INSTANCE,
        planId: "alice-invites-bob-i0-s0",
        steps: [
          {
            call: { surface: "web", module: "invite", verb: "create" },
            exports: { INVITE_URL: ".data.inviteUrl" },
          },
        ],
      }),
      xplan({
        persona: "bob",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: INSTANCE,
        planId: "alice-invites-bob-i0-s1",
        steps: [
          {
            call: { surface: "web", module: "invite", verb: "accept" },
            body: { url: "$INVITE_URL" },
            assert: [{ expr: ".data.joined == true", check: "Bob joined via the invite" }],
          },
        ],
      }),
    ];
  }

  it("aliceExportedInviteUrlReachesBobsStepAndAssertionPassesOnEnvelopeJson", async () => {
    const { orch, provider } = makeOrch();
    // accept returns joined:true only when it received the exact URL alice
    // exported, so a green scenario proves the export crossed personas.
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body) => {
        if (address.verb === "create") return completedEnvelope({ inviteUrl: INVITE });
        if (address.verb === "accept") return completedEnvelope({ joined: body?.url === INVITE });
        return completedEnvelope({});
      };
    };

    const { report, exitCode } = await runPlans(invitePlans(), baseOpts(orch));

    expect(exitCode).toBe(0);
    expect(report.finalizeStatus).toBe("passed");
    expect(provider.clients.size).toBe(2);
    expect(report.scenarios).toHaveLength(1);
    const scenario = report.scenarios[0];
    expect(scenario?.report.outcome).toBe("passed");
    const bobOp = ops(scenario?.report)[1];
    expect(bobOp?.status).toBe("passed");
    expect(bobOp?.envelope?.data).toEqual({ joined: true });
    expect(scenario?.report.steps.map((s) => s.status)).toEqual(["passed", "passed"]);
    expect(scenario?.report.steps.map((s) => s.persona)).toEqual(["alice", "bob"]);
    expect(scenario?.report.sessions.map((s) => s.persona)).toEqual(["alice", "bob"]);
  });

  it("brokenExportFlowFailsBobsAssertionButBothSessionsEndClean (anti-theater: mutate the export)", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body) => {
        if (address.verb === "create") return completedEnvelope({ inviteUrl: "https://x/WRONG" });
        if (address.verb === "accept") return completedEnvelope({ joined: body?.url === INVITE });
        return completedEnvelope({});
      };
    };

    const { report, exitCode } = await runPlans(invitePlans(), baseOpts(orch));
    expect(exitCode).toBe(1);
    expect(report.finalizeStatus).toBe("failed");
    expect(report.scenarios[0]?.report.outcome).toBe("failed");
  });
});

describe("the operation record carries the substituted, redacted request body", () => {
  const INSTANCE = "features-signup-violet-signs-up-i0";

  function signupPlan(steps: RunPlanStep[]): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "violet",
        feature: "features/signup.feature",
        scenario: "Violet signs up",
        instanceId: INSTANCE,
        planId: "violet-signs-up-i0-s0",
        steps,
      }),
    ];
  }

  it("recordsThePostSubstitutionBodyRedactedWhileTheWireCarriesItRaw", async () => {
    const { orch, provider } = makeOrch();
    // What the daemon received: the record is redacted without the wire being
    // touched.
    let wireBody: JsonObject | undefined;
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body) => {
        if (address.verb === "createAccount") {
          wireBody = body;
          return completedEnvelope({ created: true });
        }
        return completedEnvelope({});
      };
    };

    const { report, exitCode } = await runPlans(
      signupPlan([
        {
          call: { surface: "web", module: "signup", verb: "createAccount" },
          body: { email: "$EMAIL", password: "hunter2", plan: "$PLAN" },
          assert: [{ expr: ".data.created == true", check: "the account was created" }],
        },
        // A bodiless step must record no body: a synthesized `{}` would put a
        // request claim on a call that authored none.
        { call: { surface: "web", module: "signup", verb: "ping" } },
      ]),
      baseOpts(orch, { vars: { EMAIL: "violet@example.com", PLAN: "starter" } }),
    );

    expect(exitCode).toBe(0);
    expect(report.finalizeStatus).toBe("passed");
    expect(wireBody).toEqual({
      email: "violet@example.com",
      password: "hunter2",
      plan: "starter",
    });
    const [create, ping] = ops(report.scenarios[0]?.report);
    expect(create?.body).toEqual({ email: "<email>", password: "<redacted>", plan: "starter" });
    expect(ping?.body).toBeUndefined();
  });

  it("aFailedAssertionStillRecordsTheBodyASubstitutionFailureRecordsNone", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ created: false });
    };

    // Two scenarios, not two steps of one: the runner is fail-fast within a
    // scenario, so a second step after a failure is skipped, not exercised.
    const { report, exitCode } = await runPlans(
      [
        ...signupPlan([
          {
            call: { surface: "web", module: "signup", verb: "createAccount" },
            body: { plan: "starter" },
            assert: [{ expr: ".data.created == true", check: "the account was created" }],
          },
        ]),
        xplan({
          persona: "violet",
          feature: "features/signup.feature",
          scenario: "Violet confirms",
          instanceId: "features-signup-violet-confirms-i0",
          planId: "violet-confirms-i0-s0",
          // `$UNBOUND` resolves to nothing, so substitution throws before dispatch
          // and no body is recorded.
          steps: [
            {
              call: { surface: "web", module: "signup", verb: "confirm" },
              body: { t: "$UNBOUND" },
            },
          ],
        }),
      ],
      baseOpts(orch),
    );

    expect(exitCode).toBe(1);
    const failedAssert = ops(report.scenarios[0]?.report)[0];
    const failedSubst = ops(report.scenarios[1]?.report)[0];
    expect(failedAssert?.status).toBe("failed");
    expect(failedAssert?.body).toEqual({ plan: "starter" });
    expect(failedSubst?.status).toBe("failed");
    expect(failedSubst?.body).toBeUndefined();
  });
});

// These drive an ordinary `runPlans` and never delete a session themselves, so
// they prove a shipped caller re-issues the delete that reaps the substrate.

describe("a failed teardown during a normal run is retried, within a stated bound", () => {
  function soloPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/auth/session.feature",
        scenario: "Visitor is signed in",
        instanceId: "features-auth-session-visitor-is-signed-in-i0",
        planId: "visitor-is-signed-in-i0-s0",
        steps: [{ call: { surface: "web", module: "session", verb: "state" } }],
      }),
    ];
  }

  it("transientKillFailureIsReapedByTheEndOfRunPlansWithoutTheCallerDeletingTwice", async () => {
    const { orch, provider } = makeOrch();
    provider.failNextTeardown = "shuru kill: connection reset";

    const { report } = await runPlans(soloPlans(), baseOpts(orch));

    const sessions = orch.snapshot().sessions;
    expect(sessions).toHaveLength(1);
    const sid = sessions[0]?.sessionId;
    expect(sid).toBeDefined();
    expect(provider.reaped.has(sid as string)).toBe(true);
    expect(sessions[0]?.substrateUnreaped).toBe(false);
    // A later successful reap does not rewrite the verdict of a session whose
    // first teardown threw.
    expect(sessions[0]?.status).toBe("failed");
    expect(report.scenarios[0]?.report.sessionStatus).toBe("failed");
  });

  it("wedgedSubstrateIsRetriedABoundedNumberOfTimesSoTheRunStillFinishes", async () => {
    const { orch, provider } = makeOrch();
    provider.alwaysFailTeardown = "shuru kill: vm is wedged";

    const { report, exitCode } = await runPlans(soloPlans(), baseOpts(orch));

    expect(exitCode).toBe(1);
    expect(report.finalizeStatus).toBe("failed");
    // 1 delete + 2 bounded reap retries.
    expect(provider.teardownCount).toBe(3);
    expect(provider.reaped.size).toBe(0);
    expect(orch.snapshot().sessions[0]?.substrateUnreaped).toBe(true);
  });

  it("aSubstrateStillStandingAfterTheBoundIsReportedAsALeakWithItsRemedy", async () => {
    // The retry is bounded because a wedged backend must not stall every
    // remaining scenario.
    const { orch, provider } = makeOrch();
    provider.alwaysFailTeardown = "shuru kill: vm is wedged";

    const { report } = await runPlans(soloPlans(), baseOpts(orch));

    const diagnostics = report.scenarios[0]?.report.diagnostics ?? [];
    const leak = diagnostics.find((d) => d.code === "attest.runner.substrate-unreaped");
    expect(leak).toBeDefined();
    expect(leak?.message).toContain("still standing after 3 teardown attempts");
    expect(leak?.message).toContain("vm is wedged");
    expect(leak?.message).toContain("attest prune");
  });

  it("aPassingScenarioWhoseSubstrateLeakedStillCarriesTheLeakDiagnostic", async () => {
    // Every step passed, so a leak report gated on a failed scenario would be
    // silent exactly here.
    const { orch, provider } = makeOrch();
    provider.alwaysFailTeardown = "shuru kill: vm is wedged";

    const { report } = await runPlans(soloPlans(), baseOpts(orch));

    const scenario = report.scenarios[0]?.report;
    expect(scenario?.outcome).toBe("passed");
    expect(scenario?.diagnostics.map((d) => d.code)).toContain("attest.runner.substrate-unreaped");
  });

  it("aRunWhoseSubstrateWasReclaimedCarriesNoLeakDiagnostic", async () => {
    const { orch, provider } = makeOrch();
    provider.failNextTeardown = "shuru kill: connection reset";

    const { report } = await runPlans(soloPlans(), baseOpts(orch));

    expect(provider.reaped.size).toBe(1);
    expect(report.scenarios[0]?.report.diagnostics.map((d) => d.code) ?? []).not.toContain(
      "attest.runner.substrate-unreaped",
    );
  });
});

describe("assertion failure fails the scenario while the session ends cleanly", () => {
  it("scenarioFailedButSessionStatusCompletedAndSessionEnded", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ signedIn: false });
    };
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/auth/session.feature",
        scenario: "Visitor is signed in",
        instanceId: "features-auth-session-visitor-is-signed-in-i0",
        planId: "visitor-is-signed-in-i0-s0",
        steps: [
          {
            call: { surface: "web", module: "session", verb: "state" },
            assert: [{ expr: ".data.signedIn == true", check: "is signed in" }],
          },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    expect(report.finalizeStatus).toBe("failed");
    const scenario = report.scenarios[0];
    expect(scenario?.report.outcome).toBe("failed");
    expect(scenario?.report.sessionStatus).toBe("completed");
    expect(ops(scenario?.report)[0]?.status).toBe("failed");
    expect(
      ops(scenario?.report)[0]?.diagnostics.some(
        (d) => d.code === "attest.runner.step-failed" && d.message.startsWith("is signed in:"),
      ),
    ).toBe(true);
    expect(ops(scenario?.report)[0]?.checks).toEqual([
      {
        check: "is signed in",
        expr: ".data.signedIn == true",
        outcome: "failed",
        actual: false,
      },
    ]);
    const sessions = orch.snapshot().sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.status).toBe("ended");
    expect(sessions[0]?.scenarioOutcome).toBe("failed");
  });
});

describe("the report's session block carries the substrate's base release", () => {
  function sessionPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/auth/session.feature",
        scenario: "Visitor is signed in",
        instanceId: "features-auth-session-visitor-is-signed-in-i0",
        planId: "visitor-is-signed-in-i0-s0",
        steps: [{ call: { surface: "web", module: "session", verb: "state" } }],
      }),
    ];
  }

  async function sessionsOf(baseRelease?: string | null) {
    const { orch, provider } = makeOrch();
    if (baseRelease !== undefined) provider.baseRelease = baseRelease;
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const { report } = await runPlans(sessionPlans(), baseOpts(orch));
    return report.scenarios[0]?.report.sessions ?? [];
  }

  it("stampsTheAdapterReportedBaseReleaseOnTheActingSession", async () => {
    const sessions = await sessionsOf("bf19b33dffcf67c8");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.persona).toBe("solo");
    expect(sessions[0]?.sessionId).toMatch(/\S/);
    expect(sessions[0]?.baseRelease).toBe("bf19b33dffcf67c8");
  });

  it("recordsNullWhenTheAdapterReportsNoBaseReleaseAtAll", async () => {
    expect((await sessionsOf())[0]?.baseRelease).toBeNull();
  });

  it("normalizesAnEmptyStampToNullRatherThanCarryingAnEmptyString", async () => {
    expect((await sessionsOf(""))[0]?.baseRelease).toBeNull();
  });
});

describe("the assertion checklist records every evaluated check, in order", () => {
  function threeCheckPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/cart/checkout.feature",
        scenario: "Cart totals are right",
        instanceId: "features-cart-checkout-cart-totals-are-right-i0",
        planId: "cart-totals-are-right-i0-s0",
        steps: [
          {
            call: { surface: "web", module: "cart", verb: "total" },
            assert: [
              { expr: '.data.currency == "USD"', check: "the cart is priced in dollars" },
              { expr: ".data.total == 4200", check: "the total includes the discount" },
              { expr: ".data.itemCount == 3", check: "every item is counted" },
            ],
          },
        ],
      }),
    ];
  }

  it("recordsAPassedVerdictForEveryAssertionWhenAllOfThemHold", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () =>
        completedEnvelope({ currency: "USD", total: 4200, itemCount: 3 });
    };

    const { report, exitCode } = await runPlans(threeCheckPlans(), baseOpts(orch));

    expect(exitCode).toBe(0);
    // `actual` is absent on a pass: it is recoverable from the stored envelope.
    expect(ops(report.scenarios[0]?.report)[0]?.checks).toEqual([
      {
        check: "the cart is priced in dollars",
        expr: '.data.currency == "USD"',
        outcome: "passed",
        actual: null,
      },
      {
        check: "the total includes the discount",
        expr: ".data.total == 4200",
        outcome: "passed",
        actual: null,
      },
      {
        check: "every item is counted",
        expr: ".data.itemCount == 3",
        outcome: "passed",
        actual: null,
      },
    ]);
  });

  it("truncatesTheChecklistAtTheFirstFailure_keepingThePassedPrefixAndTheFailedActual", async () => {
    const { orch, provider } = makeOrch();
    // #1 holds, #2 fails, #3 would fail too and must never be evaluated.
    provider.onProvision = (client) => {
      client.invokeImpl = async () =>
        completedEnvelope({ currency: "USD", total: 3999, itemCount: 99 });
    };

    const { report, exitCode } = await runPlans(threeCheckPlans(), baseOpts(orch));

    expect(exitCode).toBe(1);
    const operation = ops(report.scenarios[0]?.report)[0];
    expect(operation?.status).toBe("failed");
    expect(operation?.checks).toEqual([
      {
        check: "the cart is priced in dollars",
        expr: '.data.currency == "USD"',
        outcome: "passed",
        actual: null,
      },
      {
        check: "the total includes the discount",
        expr: ".data.total == 4200",
        outcome: "failed",
        actual: 3999,
      },
    ]);
    expect(operation?.checks.map((c) => c.check)).not.toContain("every item is counted");
    expect(
      operation?.diagnostics.some(
        (d) =>
          d.code === "attest.runner.step-failed" &&
          d.message.startsWith("the total includes the discount:"),
      ),
    ).toBe(true);
  });
});

describe("a failed check's recorded actual is capped", () => {
  function blobPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/api/payload.feature",
        scenario: "The payload is the expected one",
        instanceId: "features-api-payload-the-payload-i0",
        planId: "the-payload-i0-s0",
        steps: [
          {
            call: { surface: "web", module: "api", verb: "fetch" },
            assert: [
              { expr: '.data.blob == "the expected payload"', check: "the payload matches" },
            ],
          },
        ],
      }),
    ];
  }

  async function failedCheckActualFor(blob: string): Promise<unknown> {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ blob });
    };
    const { report } = await runPlans(blobPlans(), baseOpts(orch));
    const operation = ops(report.scenarios[0]?.report)[0];
    expect(operation?.status).toBe("failed");
    expect(operation?.checks[0]?.outcome).toBe("failed");
    expect((operation?.envelope?.data as { blob?: string } | undefined)?.blob).toBe(blob);
    return operation?.checks[0]?.actual;
  }

  it("recordsAnOversizedActualAsATruncatedMarkerNamingTheRealSize", async () => {
    const blob = "x".repeat(ACTUAL_JSON_CHAR_CAP * 3);
    const actual = await failedCheckActualFor(blob);
    expect(typeof actual).toBe("string");
    const text = actual as string;
    // The marker carries the JSON form's prefix, opening quote included.
    expect(text.startsWith(`"${"x".repeat(64)}`)).toBe(true);
    expect(text).toContain(`[actual truncated: ${JSON.stringify(blob).length} chars serialized`);
    expect(text).toContain(`capped at ${ACTUAL_JSON_CHAR_CAP}]`);
    expect(text.length).toBeLessThan(ACTUAL_JSON_CHAR_CAP + 120);
    expect(text.length).toBeLessThan(blob.length);
  });

  it("recordsAnActualUnderTheCapVERBATIM_soTheCapNeverEatsAnOrdinaryFailure", async () => {
    const blob = "y".repeat(ACTUAL_JSON_CHAR_CAP - 2); // JSON form: exactly the cap
    const actual = await failedCheckActualFor(blob);
    expect(actual).toBe(blob);
  });
});

describe("cross-feature same-named scenarios do not collide", () => {
  it("twoFeaturesWithScenarioLoginAtIndex0ProduceTwoDistinctScenarioResults", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const step: RunPlanStep = { call: { surface: "web", module: "login", verb: "submit" } };
    const plans = [
      xplan({
        persona: "user",
        feature: "features/auth/login.feature",
        scenario: "Login",
        instanceId: "features-auth-login-login-i0",
        planId: "login-i0-s0",
        steps: [step],
      }),
      xplan({
        persona: "user",
        feature: "features/admin/login.feature",
        scenario: "Login",
        instanceId: "features-admin-login-login-i0",
        planId: "login-i0-s0",
        steps: [step],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(0);
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios).toHaveLength(2);
    expect(provider.clients.size).toBe(2);
    const ids = report.scenarios.map((s) => s.scenarioInstanceId);
    expect(new Set(ids).size).toBe(2);
    expect(report.scenarios.map((s) => s.report.scenario)).toEqual(["Login", "Login"]);
    expect(report.scenarios.map((s) => s.feature)).toEqual([
      "features/auth/login.feature",
      "features/admin/login.feature",
    ]);
  });
});

describe("reserved runtime vars are bound into the substitution bag (finding 2)", () => {
  it("bindsPersonaRunIdScenarioIdAndSessionIdSoAStepBodyCanSubstituteThem", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async (_address, body) => completedEnvelope(body ?? {});
    };
    const plans = [
      xplan({
        persona: "captain",
        feature: "features/reserved.feature",
        scenario: "Reserved vars",
        instanceId: "features-reserved-reserved-vars-i0",
        planId: "reserved-vars-i0-s0",
        steps: [
          {
            call: { surface: "web", module: "echo", verb: "back" },
            body: { who: "$PERSONA", run: "$RUN_ID", scen: "$SCENARIO_ID", sid: "$SESSION_ID" },
            assert: [{ expr: '.data.who == "captain"', check: "PERSONA is bound at dispatch" }],
          },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(0);
    const step = ops(report.scenarios[0]?.report)[0];
    expect(step?.status).toBe("passed");
    const data = step?.envelope?.data as Record<string, string> | undefined;
    expect(data?.who).toBe("captain");
    expect(data?.scen).toBe("features-reserved-reserved-vars-i0");
    expect(data?.run).toMatch(/^run_/);
    expect(data?.sid).toMatch(/^sid_/);
  });
});

describe("envelope evidence reaches the step report", () => {
  it("stepCarriesEnvelopeEvidenceIntoTheReportInsteadOfDroppingIt", async () => {
    const { orch, provider } = makeOrch();
    const refs = [{ kind: "screenshot", path: "web/001-goto.png", label: "goto after-screenshot" }];
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true }, refs);
    };
    const plans = [
      xplan({
        persona: "captain",
        feature: "features/evidence.feature",
        scenario: "Evidence flows",
        instanceId: "features-evidence-evidence-flows-i0",
        planId: "evidence-flows-i0-s0",
        steps: [{ call: { surface: "web", module: "shot", verb: "take" } }],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(0);
    const step = ops(report.scenarios[0]?.report)[0];
    expect(step?.status).toBe("passed");
    expect(step?.evidence).toEqual(refs);
  });
});

describe("the report states which engine produced it and which corpus it ran (RunReport v4)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function probe(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "user",
        feature: "features/probe.feature",
        scenario: "Probe",
        instanceId: "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
      }),
    ];
  }

  it("stampsTheEngineIdentityOnRunStartedAndTheReport", async () => {
    // Witnessed through the observer so the assertion is on the event, not only
    // on its fold.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const events: RunEvent[] = [];
    const { report } = await runPlans(probe(), baseOpts(orch, { onEvent: (e) => events.push(e) }));
    const started = events.find((e) => e.kind === "run-started");
    if (started === undefined || started.kind !== "run-started") {
      throw new Error("no run-started event observed");
    }
    // An embedder named no project: both corpus facts are STATED null.
    const expected = {
      name: ENGINE_NAME,
      version: ATTEST_VERSION,
      corpusHash: null,
      corpusRoot: null,
    };
    expect(started.engine).toEqual(expected);
    expect(report.engine).toEqual(expected);
    expect(report.engine.name).toBe("@sageox/attest");
  });

  it("carriesTheCallersCorpusIdentity", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const manifestHash = `sha256:${"7".repeat(64)}` as const;
    const { report } = await runPlans(
      probe(),
      baseOpts(orch, { corpus: { root: "tests/acceptance", manifestHash } }),
    );
    expect(report.engine.corpusRoot).toBe("tests/acceptance");
    expect(report.engine.corpusHash).toBe(manifestHash);
    // A root with no committed manifest is the gate-off, never-compiled shape.
    const { report: uncompiled } = await runPlans(
      probe(),
      baseOpts(orch, { corpus: { root: "acceptance", manifestHash: null } }),
    );
    expect(uncompiled.engine).toMatchObject({ corpusRoot: "acceptance", corpusHash: null });
  });

  it("refusesAnUnsafeCorpusRootBeforeAnyRunExists", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-corpus-gate-"));
    tmpDirs.push(runsRoot);
    for (const root of ["/etc", "..", "../sibling/acceptance", "file:///x"]) {
      await expect(
        runPlans(probe(), baseOpts(orch, { runsRoot, corpus: { root, manifestHash: null } })),
        root,
      ).rejects.toThrow(TypeError);
      await expect(
        runPlans(probe(), baseOpts(orch, { runsRoot, corpus: { root, manifestHash: null } })),
        root,
      ).rejects.toThrow(/corpus\.root/);
    }
    await expect(
      runPlans(
        probe(),
        baseOpts(orch, {
          runsRoot,
          corpus: { root: "acceptance", manifestHash: "sha1:abc" as never },
        }),
      ),
    ).rejects.toThrow(/corpus\.manifestHash/);
    expect(readdirSync(runsRoot)).toEqual([]);
    expect(provider.clients.size).toBe(0);
    expect(orch.snapshot().sessions).toHaveLength(0);
  });
});

describe("per-run evidence document is written under runsRoot", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it("writesRunReportJsonThatStrictParsesAndMatchesTheReturnedReport", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-runs-"));
    tmpDirs.push(runsRoot);

    const plans = [
      xplan({
        persona: "user",
        feature: "features/probe.feature",
        scenario: "Probe",
        instanceId: "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
      }),
    ];

    const { report } = await runPlans(plans, baseOpts(orch, { runsRoot }));

    const onDisk = readFileSync(join(runsRoot, report.runId, "run-report.json"), "utf8");
    const parsed = parseRunReport(JSON.parse(onDisk));
    expect(parsed).toEqual(report);
    expect(parsed.finalizeStatus).toBe("passed");
    expect(ops(parsed.scenarios[0]?.report)[0]?.envelope?.status).toBe("completed");
  });

  it("invokeRejectionReachesTheReportRedactedOnBothTheStepAndTheSession: an adapter message is not published by the step channel", async () => {
    // Both literals are opaque (neither matches a credential shape), so the
    // generic scrubber cannot rescue either assertion: without `maskPlainEnv`
    // CORE_HELD lands on disk, and without the adapter's
    // `withRedactedInvokeErrors` ADAPTER_RESOLVED does.
    const CORE_HELD = "OPAQUECOREENVVALUE998877";
    const ADAPTER_RESOLVED = "OPAQUEADAPTERSECRET1122334455";
    const { orch, provider } = makeOrch();
    provider.resolveSecret = () => ADAPTER_RESOLVED;
    provider.onProvision = (client) => {
      client.invokeImpl = async () => {
        throw new Error(
          `guest connection reset; last stderr: FEATURE_TIER=${CORE_HELD} STRIPE_KEY=${ADAPTER_RESOLVED}`,
        );
      };
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-runs-"));
    tmpDirs.push(runsRoot);

    const plans = [
      xplan({
        persona: "user",
        feature: "features/probe.feature",
        scenario: "Probe",
        instanceId: "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
      }),
    ];

    const { report } = await runPlans(
      plans,
      baseOpts(orch, {
        runsRoot,
        env: { FEATURE_TIER: CORE_HELD },
        secretNames: ["STRIPE_KEY"],
      }),
    );

    const onDisk = readFileSync(join(runsRoot, report.runId, "run-report.json"), "utf8");
    expect(onDisk).not.toContain(CORE_HELD);
    expect(onDisk).not.toContain(ADAPTER_RESOLVED);

    const parsed = parseRunReport(JSON.parse(onDisk));
    expect(parsed.finalizeStatus).toBe("failed");
    const step = ops(parsed.scenarios[0]?.report)[0];
    expect(step?.status).toBe("failed");
    const diagnostic = step?.diagnostics.find((d) => d.code === "attest.runner.step-failed");
    expect(diagnostic?.message).toContain("invoke rejected");
    expect(diagnostic?.message).toContain("guest connection reset");
    expect(diagnostic?.message).toContain("<redacted-secret>");
  });

  it("refusesARunIdThatEscapesTheRunsRoot: nothing is written before the id is a segment", async () => {
    // `createRun` is a public, overridable seam and its runId becomes a
    // directory name: the journal writer mkdirs `<runsRoot>/<runId>` as the
    // first side effect of a run.
    class EscapingOrchestrator extends Orchestrator {
      override createRun(opts: { features?: string[]; reason?: string } = {}) {
        return { ...super.createRun(opts), runId: "../escaped-run" };
      }
    }
    const pool = new SessionPool({ scheduler: manualScheduler() });
    pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const orch = new EscapingOrchestrator({ provider, pool });
    const parent = mkdtempSync(join(tmpdir(), "attest-runs-parent-"));
    tmpDirs.push(parent);
    const runsRoot = join(parent, "runs");
    mkdirSync(runsRoot, { recursive: true });

    const plans = [
      xplan({
        persona: "user",
        feature: "features/probe.feature",
        scenario: "Probe",
        instanceId: "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
      }),
    ];

    await expect(runPlans(plans, baseOpts(orch, { runsRoot }))).rejects.toThrow(
      /not a path segment/,
    );
    expect(readdirSync(parent)).toEqual(["runs"]);
    expect(readdirSync(runsRoot)).toEqual([]);

    // With no runsRoot nothing is ever written, so zero provisions is what shows
    // the refusal happens at run start and not at the final report parse.
    await expect(runPlans(plans, baseOpts(orch))).rejects.toThrow(/not a path segment/);
    expect(provider.provisionedSpecs).toEqual([]);
    orch.dispose();
  });
});

describe("hand-built plan identity fields are gated at runPlans ENTRY, before any provisioning", () => {
  // ExpandedRunPlan is a public shape: an embedder calling runPlans directly can
  // hand-build a plan the compiler would never emit.
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function probePlan(overrides: {
    persona?: string;
    instanceId?: string;
    feature?: string;
    stepText?: string;
    l2File?: string;
    rule?: string | null;
  }): ExpandedRunPlan[] {
    return [
      xplan({
        persona: overrides.persona ?? "user",
        feature: overrides.feature ?? "features/probe.feature",
        scenario: "Probe",
        instanceId: overrides.instanceId ?? "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
        ...(overrides.stepText !== undefined ? { stepText: overrides.stepText } : {}),
        ...(overrides.l2File !== undefined ? { l2File: overrides.l2File } : {}),
        ...(overrides.rule !== undefined ? { rule: overrides.rule } : {}),
      }),
    ];
  }

  it("refusesAPersonaThatIsNotAPathSegmentBeforeAnySessionProvisions", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-entry-gate-"));
    tmpDirs.push(runsRoot);

    await expect(
      runPlans(probePlan({ persona: "team/alice" }), baseOpts(orch, { runsRoot })),
    ).rejects.toThrow(TypeError);
    await expect(
      runPlans(probePlan({ persona: "team/alice" }), baseOpts(orch, { runsRoot })),
    ).rejects.toThrow(/persona "team\/alice" of plan "probe-i0-s0" \(scenario "Probe"\)/);
    expect(provider.provisionedSpecs).toEqual([]);
    expect(readdirSync(runsRoot)).toEqual([]);
    orch.dispose();
  });

  it("refusesAScenarioInstanceIdThatWouldEscapeTheRunsRoot", async () => {
    const { orch, provider } = makeOrch();
    const parent = mkdtempSync(join(tmpdir(), "attest-entry-gate-parent-"));
    tmpDirs.push(parent);
    const runsRoot = join(parent, "runs");
    mkdirSync(runsRoot, { recursive: true });

    await expect(
      runPlans(probePlan({ instanceId: "../escaped" }), baseOpts(orch, { runsRoot })),
    ).rejects.toThrow(/scenarioInstanceId "\.\.\/escaped".*not a path segment/);
    expect(provider.provisionedSpecs).toEqual([]);
    expect(readdirSync(parent)).toEqual(["runs"]);
    expect(readdirSync(runsRoot)).toEqual([]);
    orch.dispose();
  });

  it("stillWalksACompiledShapedPlanSetUnchanged: the gate refuses only unsafe identities", async () => {
    // Dot and space personas are segment-legal, so the gate must not reject them.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const { report } = await runPlans(probePlan({ persona: "ops.alice" }), baseOpts(orch));
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios[0]?.report.sessions[0]?.persona).toBe("ops.alice");
  });

  it.each([
    ["feature", { feature: "" }],
    ["stepText", { stepText: "" }],
    ["l2File", { l2File: "" }],
    ["rule", { rule: "" }],
  ] as const)(
    "refusesAnEmptyReportRequiredField(%s)BeforeAnySessionProvisions",
    async (field, override) => {
      const { orch, provider } = makeOrch();
      const runsRoot = mkdtempSync(join(tmpdir(), "attest-entry-gate-report-"));
      tmpDirs.push(runsRoot);

      await expect(runPlans(probePlan(override), baseOpts(orch, { runsRoot }))).rejects.toThrow(
        TypeError,
      );
      await expect(runPlans(probePlan(override), baseOpts(orch, { runsRoot }))).rejects.toThrow(
        new RegExp(`${field} ""`),
      );
      expect(provider.provisionedSpecs).toEqual([]);
      expect(readdirSync(runsRoot)).toEqual([]);
      orch.dispose();
    },
  );

  // Bypasses parseRunPlanV1 on purpose: every other fixture routes through
  // xplan, which can never carry the invalid RunPlan an embedder hand-builds.
  function rawPlan(planOverrides: Record<string, unknown>): ExpandedRunPlan[] {
    return [
      {
        persona: "user",
        feature: "features/probe.feature",
        phase: "when",
        rule: null,
        l2File: "business-actions/src.md",
        scenarioInstanceId: "features-probe-probe-i0",
        stepText: "Probe",
        plan: {
          version: 1,
          planId: "probe-i0-s0",
          scenario: "Probe",
          spec: { specVersion: 2, source: { kind: "action", id: "src" } },
          steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
          ...planOverrides,
        },
      } as unknown as ExpandedRunPlan,
    ];
  }

  it.each([
    ["scenario", { scenario: "" }, /scenario/],
    ["steps", { steps: [] }, /steps/],
    ["planId", { planId: "Not A Slug!" }, /planId/],
    [
      "call.verb",
      { steps: [{ call: { surface: "web", module: "probe", verb: "" } }] },
      /steps\.0\.call\.verb/,
    ],
    ["version", { version: 2 }, /version mismatch/],
  ] as const)(
    "refusesAHandBuiltEmbeddedRunPlanTheReportCannotParse(%s)BeforeAnySessionProvisions",
    async (_field, overrides, detail) => {
      const { orch, provider } = makeOrch();
      const runsRoot = mkdtempSync(join(tmpdir(), "attest-entry-gate-embedded-"));
      tmpDirs.push(runsRoot);

      await expect(runPlans(rawPlan(overrides), baseOpts(orch, { runsRoot }))).rejects.toThrow(
        TypeError,
      );
      await expect(runPlans(rawPlan(overrides), baseOpts(orch, { runsRoot }))).rejects.toThrow(
        /embedded RunPlan of plan/,
      );
      await expect(runPlans(rawPlan(overrides), baseOpts(orch, { runsRoot }))).rejects.toThrow(
        detail,
      );
      expect(provider.provisionedSpecs).toEqual([]);
      expect(readdirSync(runsRoot)).toEqual([]);
      orch.dispose();
    },
  );

  it("refusesAnUnresolvedGherkinPhaseBeforeAnySessionProvisions", async () => {
    // The compiler resolves And/But/* to the phase they inherit, so "and"
    // reaches the runner only from a hand-built plan.
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-entry-gate-phase-"));
    tmpDirs.push(runsRoot);
    const unresolved = (): ExpandedRunPlan[] => {
      const plans = rawPlan({});
      (plans[0] as unknown as { phase: string }).phase = "and";
      return plans;
    };

    await expect(runPlans(unresolved(), baseOpts(orch, { runsRoot }))).rejects.toThrow(TypeError);
    await expect(runPlans(unresolved(), baseOpts(orch, { runsRoot }))).rejects.toThrow(
      /phase "and" of plan "probe-i0-s0" \(scenario "Probe"\)/,
    );
    expect(provider.provisionedSpecs).toEqual([]);
    expect(readdirSync(runsRoot)).toEqual([]);
    orch.dispose();
  });

  it.each(["given", "when", "then"] as const)(
    "stillWalksAHandBuiltPlanCarryingTheResolvedPhase(%s)",
    async (phase) => {
      const { orch, provider } = makeOrch();
      provider.onProvision = (client) => {
        client.invokeImpl = async () => completedEnvelope({ ok: true });
      };
      const plans = rawPlan({});
      (plans[0] as unknown as { phase: string }).phase = phase;
      const { report } = await runPlans(plans, baseOpts(orch));
      expect(report.finalizeStatus).toBe("passed");
      expect(report.scenarios[0]?.report.steps[0]?.phase).toBe(phase);
      orch.dispose();
    },
  );

  it("stillWalksAHandBuiltPlanWhoseEmbeddedRunPlanParses: the gate refuses shapes, not hand-building", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const { report } = await runPlans(rawPlan({}), baseOpts(orch));
    expect(report.finalizeStatus).toBe("passed");
    expect(report.scenarios[0]?.report.scenario).toBe("Probe");
    orch.dispose();
  });

  it("neverSegmentGatesTheProvenanceFieldsTheReportDoesNotPathJoin", async () => {
    // feature and l2File are paths, stepText is free prose and rule an arbitrary
    // title. None is joined into a filesystem path by the runner, so the
    // path-segment rule must not apply.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const { report } = await runPlans(
      probePlan({
        feature: "features/shop/cart & checkout.feature",
        stepText: 'the guest POSTs "/cart/items?sku=1" and sees: success',
        l2File: "business-actions/cart/add-item.md",
        rule: "Carts: persistence / recovery",
      }),
      baseOpts(orch),
    );
    expect(report.finalizeStatus).toBe("passed");
    const scenario = report.scenarios[0];
    expect(scenario?.feature).toBe("features/shop/cart & checkout.feature");
    expect(scenario?.report.rule).toBe("Carts: persistence / recovery");
    expect(scenario?.report.steps[0]?.stepText).toBe(
      'the guest POSTs "/cart/items?sku=1" and sees: success',
    );
    expect(scenario?.report.steps[0]?.source.l2File).toBe("business-actions/cart/add-item.md");
  });
});

describe("signal triggers teardown of live sessions and aborts the run", () => {
  it("firingTheInjectedSignalHandlerMidInvokeTearsDownTheLiveSessionAndAbortsTheRun", async () => {
    const { orch, provider } = makeOrch();
    const gate = deferred<void>();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => {
        await gate.promise; // hold the invoke so the session stays live
        return completedEnvelope({ ok: true });
      };
    };

    let captured: (() => Promise<void>) | undefined;
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/long.feature",
        scenario: "Long running",
        instanceId: "features-long-long-running-i0",
        planId: "long-running-i0-s0",
        steps: [{ call: { surface: "web", module: "task", verb: "run" } }],
      }),
    ];
    const runP = runPlans(
      plans,
      baseOpts(orch, {
        installSignalHandlers: true,
        registerSignalHandler: (cleanup) => {
          captured = cleanup;
          return () => {};
        },
      }),
    );

    await waitUntil(() => captured !== undefined, "signal handler registered");
    await waitUntil(
      () => orch.snapshot().sessions.some((s) => s.status === "active"),
      "session active",
    );

    if (!captured) throw new Error("no cleanup captured");
    await captured();
    const sessionAfterSignal = orch.snapshot().sessions[0];
    expect(sessionAfterSignal?.status === "ended" || sessionAfterSignal?.status === "failed").toBe(
      true,
    );
    expect(orch.getRun(sessionAfterSignal?.runId ?? "")?.status).toBe("aborted");

    gate.resolve();
    const { report, exitCode } = await runP;
    expect(report.finalizeStatus).toBe("aborted");
    expect(exitCode).toBe(1);
  });

  it("abortiveTeardownDeletesEveryLiveSessionAndAbortsTheRun (unit, no process signals)", async () => {
    const { orch } = makeOrch();
    const { abortiveTeardown } = await import("../../../src/runtime/index.js");
    const run = orch.createRun();
    const a = await orch.requestSession({ persona: "a", baseUrl: BASE, runId: run.runId });
    const b = await orch.requestSession({ persona: "b", baseUrl: BASE, runId: run.runId });
    if (!a.ok || !b.ok) throw new Error("expected both sessions admitted");
    expect(orch.snapshot().sessions.every((s) => s.status === "active")).toBe(true);

    await abortiveTeardown(orch, run.runId, [a.sessionId, b.sessionId]);

    expect(orch.getSession(a.sessionId)?.status).toBe("ended");
    expect(orch.getSession(b.sessionId)?.status).toBe("ended");
    expect(orch.getRun(run.runId)?.status).toBe("aborted");
    expect(orch.getRun(run.runId)?.finalizeStatus).toBe("aborted");
  });

  it("abortsTheRunBeforeDeletingSessionsSoAnInFlightProvisionCannotSlipPastTheRunClosedGuard", async () => {
    // The teardown's `sessionIds` snapshot holds only members already admitted at
    // signal time. A sibling still mid-provision would otherwise resolve while
    // the run is `running` and land active with its resources never torn down,
    // so abortRun must fire before the deletes.
    const { orch, provider } = makeOrch();
    const { abortiveTeardown } = await import("../../../src/runtime/index.js");
    const run = orch.createRun();
    const a = await orch.requestSession({ persona: "a", baseUrl: BASE, runId: run.runId });
    if (!a.ok) throw new Error("A should be active");

    const gateB = deferred<void>();
    provider.provisionGate = gateB.promise;
    const bP = orch.requestSession({ persona: "b", baseUrl: BASE, runId: run.runId });
    await waitUntil(() => provider.provisionGate === undefined, "B reached the provision gate");

    // abortiveTeardown aborts the run synchronously, before its first await, so
    // B resolves into a terminal run.
    const teardownP = abortiveTeardown(orch, run.runId, [a.sessionId]);
    gateB.resolve();
    const b = await bP;
    await teardownP;

    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.code).toBe("RUN_CLOSED");
    expect(orch.getSession(b.sessionId)?.status).toBe("failed");
    expect(provider.teardownCount).toBe(2);
    expect(orch.getRun(run.runId)?.status).toBe("aborted");
  });
});

describe("Gherkin identity threads through the runner into the report", () => {
  it("aRuleScopedScenarioReportsItsRuleAndEachStepsAuthoredPhasePersonaAndL2Source", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const RULE = "Only workspace admins may invite";
    const INSTANCE = "features-workspace-team-invite-admin-invites-i0";
    const common = {
      feature: "features/workspace/team-invite.feature",
      scenario: "An admin invites a teammate",
      instanceId: INSTANCE,
      rule: RULE,
    };
    const plans = [
      xplan({
        ...common,
        persona: "captain",
        planId: "invite-i0-s0",
        phase: "given",
        stepText: "Captain administers the workspace",
        l2File: "business-actions/workspace-admin.md",
        steps: [{ call: { surface: "web", module: "workspace", verb: "open" } }],
      }),
      xplan({
        ...common,
        persona: "captain",
        planId: "invite-i0-s1",
        phase: "when",
        stepText: "Captain invites Casey",
        l2File: "business-actions/team-invite.md",
        steps: [{ call: { surface: "web", module: "workspace", verb: "invite" } }],
      }),
      xplan({
        ...common,
        persona: "casey",
        planId: "invite-i0-s2",
        phase: "then",
        stepText: "Casey sees the invitation",
        l2File: "verifications/team-invite.md",
        sourceKind: "verification",
        steps: [{ call: { surface: "web", module: "inbox", verb: "read" } }],
      }),
    ];

    const { report } = await runPlans(plans, baseOpts(orch));

    const scenario = report.scenarios[0]?.report;
    expect(scenario?.rule).toBe(RULE);
    expect(scenario?.steps.map((s) => s.phase)).toEqual(["given", "when", "then"]);
    expect(scenario?.steps.map((s) => s.stepText)).toEqual([
      "Captain administers the workspace",
      "Captain invites Casey",
      "Casey sees the invitation",
    ]);
    expect(scenario?.steps.map((s) => s.persona)).toEqual(["captain", "captain", "casey"]);
    expect(scenario?.steps.map((s) => s.source)).toEqual([
      { l2File: "business-actions/workspace-admin.md", kind: "action" },
      { l2File: "business-actions/team-invite.md", kind: "action" },
      { l2File: "verifications/team-invite.md", kind: "verification" },
    ]);
    expect(scenario?.outcome).toBe("passed");
  });
});

describe("gang bootstrap failure tears down the partial gang and the next scenario still runs", () => {
  it("oneMembersProvisionFailsSoAllStepsSkipTheGangIsTornDownAndNextScenarioPasses", async () => {
    const { orch, provider } = makeOrch();
    provider.failNextProvision = "spawn failed";
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const INSTANCE = "features-pair-pair-works-i0";
    const gangPlans = [
      xplan({
        persona: "alice",
        feature: "features/pair.feature",
        scenario: "Pair works",
        instanceId: INSTANCE,
        planId: "pair-works-i0-s0",
        steps: [{ call: { surface: "web", module: "pair", verb: "one" } }],
      }),
      xplan({
        persona: "bob",
        feature: "features/pair.feature",
        scenario: "Pair works",
        instanceId: INSTANCE,
        planId: "pair-works-i0-s1",
        steps: [{ call: { surface: "web", module: "pair", verb: "two" } }],
      }),
    ];
    const soloPlan = xplan({
      persona: "solo",
      feature: "features/solo.feature",
      scenario: "Solo works",
      instanceId: "features-solo-solo-works-i0",
      planId: "solo-works-i0-s0",
      steps: [{ call: { surface: "web", module: "solo", verb: "go" } }],
    });

    const { report, exitCode } = await runPlans([...gangPlans, soloPlan], baseOpts(orch));

    expect(exitCode).toBe(1);
    const gang = report.scenarios.find((s) => s.feature === "features/pair.feature");
    // A provisioning fault is never a failed scenario (ADR-002 amendment):
    // nothing ran, so the business verdict is "unknown" and the infra fault is
    // carried by sessionStatus and the bootstrap diagnostic.
    expect(gang?.report.outcome).toBe("unknown");
    expect(gang?.report.steps.every((s) => s.status === "skipped")).toBe(true);
    expect(gang?.report.steps).toHaveLength(2);
    expect(
      gang?.report.diagnostics.some((d) => d.code === "attest.runner.gang-bootstrap-failed"),
    ).toBe(true);
    expect(gang?.report.sessionStatus).toBe("failed");
    // The failed member threw before provisioning a client; only the sibling and
    // the later solo did.
    expect(provider.clients.size).toBe(2);
    const pairSessions = orch
      .snapshot()
      .sessions.filter((s) => s.feature === "features/pair.feature");
    expect(pairSessions).toHaveLength(2);
    expect(pairSessions.every((s) => s.status === "ended" || s.status === "failed")).toBe(true);
    const solo = report.scenarios.find((s) => s.feature === "features/solo.feature");
    expect(solo?.report.outcome).toBe("passed");
    expect(orch.snapshot().pool.active).toBe(0);
    expect(orch.snapshot().pool.queued).toBe(0);
  });
});

describe("a timeout envelope that invalidates the session fails the scenario and skips every persona", () => {
  it("timeoutThenInvalidSkipsAllRemainingStepsStampsGangFailedAndReportsSessionStatusFailed", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async (address) => {
        if (address.verb === "slow") {
          client.markInvalid();
          return timeoutEnvelope();
        }
        return completedEnvelope({ ok: true });
      };
    };
    const INSTANCE = "features-gang-two-actors-i0";
    const plans = [
      xplan({
        persona: "alice",
        feature: "features/gang.feature",
        scenario: "Two actors",
        instanceId: INSTANCE,
        planId: "two-actors-i0-s0",
        steps: [{ call: { surface: "web", module: "job", verb: "slow" } }],
      }),
      xplan({
        persona: "bob",
        feature: "features/gang.feature",
        scenario: "Two actors",
        instanceId: INSTANCE,
        planId: "two-actors-i0-s1",
        steps: [{ call: { surface: "web", module: "job", verb: "fast" } }],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    const scenario = report.scenarios[0];
    expect(scenario?.report.outcome).toBe("failed");
    expect(ops(scenario?.report)[0]?.status).toBe("failed");
    expect(ops(scenario?.report)[1]?.status).toBe("skipped");
    expect(scenario?.report.sessionStatus).toBe("failed");
    const sessions = orch.snapshot().sessions;
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.scenarioOutcome === "failed")).toBe(true);
    expect(sessions.some((s) => s.status === "failed")).toBe(true);
    expect(orch.snapshot().pool.active).toBe(0);
  });
});

describe("an invoke rejection from an invalidated session fails the step and skips the rest", () => {
  it("invokeRejectionFailsTheStepSkipsLaterStepsFailsScenarioAndSessionIsNotReused", async () => {
    const { orch, provider } = makeOrch();
    let invoked = 0;
    provider.onProvision = (client) => {
      client.markInvalid();
      client.invokeImpl = async () => {
        invoked += 1;
        return completedEnvelope({ ok: true });
      };
    };
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/invalid.feature",
        scenario: "Invalid session",
        instanceId: "features-invalid-invalid-session-i0",
        planId: "invalid-session-i0-s0",
        steps: [
          { call: { surface: "web", module: "a", verb: "one" } },
          { call: { surface: "web", module: "a", verb: "two" } },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    const scenario = report.scenarios[0];
    expect(ops(scenario?.report)[0]?.status).toBe("failed");
    expect(ops(scenario?.report)[1]?.status).toBe("skipped");
    expect(scenario?.report.outcome).toBe("failed");
    expect(
      ops(scenario?.report)[0]?.diagnostics.some((d) => d.code === "attest.runner.step-failed"),
    ).toBe(true);
    expect(invoked).toBe(0);
    const session = orch.snapshot().sessions[0];
    expect(session?.status).toBe("failed");
    expect(provider.teardownCount).toBe(1);
    expect(orch.snapshot().pool.active).toBe(0);
  });

  it("browserDeathOnTheThirdVerbAfterTwoSuccessesFailsThatVerbSkipsTheRestAndPriorScenarioStaysIntact", async () => {
    // Not a first-verb failure: the partial-progress state, with earlier verbs'
    // outcomes already recorded, is what this pins.
    const { orch, provider } = makeOrch();
    const clients: FakeDaemonClient[] = [];
    provider.onProvision = (client) => {
      clients.push(client);
      let calls = 0;
      client.invokeImpl = async () => {
        calls += 1;
        if (clients.length > 1 && calls >= 3) {
          client.markInvalid();
          throw new Error("browser died: CDP connection closed mid-action");
        }
        return completedEnvelope({ ok: true });
      };
    };
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/first.feature",
        scenario: "First scenario",
        instanceId: "features-first-first-i0",
        planId: "first-i0-s0",
        steps: [{ call: { surface: "web", module: "a", verb: "only" } }],
      }),
      xplan({
        persona: "solo",
        feature: "features/death.feature",
        scenario: "Browser dies late",
        instanceId: "features-death-dies-late-i0",
        planId: "dies-late-i0-s0",
        steps: [
          { call: { surface: "web", module: "a", verb: "one" } },
          { call: { surface: "web", module: "a", verb: "two" } },
          { call: { surface: "web", module: "a", verb: "three" } },
          { call: { surface: "web", module: "a", verb: "four" } },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    const first = report.scenarios.find((s) => s.feature === "features/first.feature");
    expect(first?.report.outcome).toBe("passed");
    const death = report.scenarios.find((s) => s.feature === "features/death.feature");
    expect(ops(death?.report).map((s) => s.status)).toEqual([
      "passed",
      "passed",
      "failed",
      "skipped",
    ]);
    const failedStep = ops(death?.report)[2];
    expect(
      failedStep?.diagnostics.some(
        (d) =>
          d.code === "attest.runner.step-failed" &&
          d.message.includes("browser died: CDP connection closed mid-action"),
      ),
    ).toBe(true);
    // A mid-scenario death is a step failure and charges the scenario, unlike a
    // launch failure.
    expect(death?.report.outcome).toBe("failed");
    expect(death?.report.sessionStatus).toBe("failed");
    expect(clients).toHaveLength(2);
    expect(provider.teardownCount).toBe(2);
    expect(provider.reaped.size).toBe(2);
    expect(orch.snapshot().pool.active).toBe(0);
  });
});

describe("a non-completed envelope with no assertions fails the step and skips the rest (executor timeout column)", () => {
  it("timeoutStatusEnvelopeWithoutAssertionsFailsTheStepAndSkipsTheNextWhileTheSessionEndsClean", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async (address) =>
        address.verb === "first" ? timeoutEnvelope() : completedEnvelope({ ok: true });
    };
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/timeout.feature",
        scenario: "Timeout",
        instanceId: "features-timeout-timeout-i0",
        planId: "timeout-i0-s0",
        steps: [
          { call: { surface: "web", module: "a", verb: "first" } },
          { call: { surface: "web", module: "a", verb: "second" } },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    const scenario = report.scenarios[0];
    expect(ops(scenario?.report)[0]?.status).toBe("failed");
    expect(ops(scenario?.report)[1]?.status).toBe("skipped");
    expect(scenario?.report.outcome).toBe("failed");
    // The implicit completion gate is a recorded check (expr null) whose failure
    // actual is the observed envelope status.
    expect(ops(scenario?.report)[0]?.checks).toEqual([
      { check: "verb completed", expr: null, outcome: "failed", actual: "timeout" },
    ]);
    expect(scenario?.report.sessionStatus).toBe("completed");
  });
});

describe("a substitution failure fails the step before dispatch and skips the rest", () => {
  it("unboundPlaceholderInBodyFailsTheStepPreDispatchAndSkipsTheNext", async () => {
    const { orch, provider } = makeOrch();
    let invoked = 0;
    provider.onProvision = (client) => {
      client.invokeImpl = async () => {
        invoked += 1;
        return completedEnvelope({ ok: true });
      };
    };
    const plans = [
      xplan({
        persona: "solo",
        feature: "features/subst.feature",
        scenario: "Missing var",
        instanceId: "features-subst-missing-var-i0",
        planId: "missing-var-i0-s0",
        steps: [
          { call: { surface: "web", module: "a", verb: "one" }, body: { token: "$UNBOUND" } },
          { call: { surface: "web", module: "a", verb: "two" } },
        ],
      }),
    ];

    const { report, exitCode } = await runPlans(plans, baseOpts(orch));

    expect(exitCode).toBe(1);
    const scenario = report.scenarios[0];
    expect(ops(scenario?.report)[0]?.status).toBe("failed");
    expect(ops(scenario?.report)[1]?.status).toBe("skipped");
    expect(invoked).toBe(0);
    expect(ops(scenario?.report)[0]?.checks).toEqual([]);
    expect(
      ops(scenario?.report)[0]?.diagnostics.some(
        (d) => d.code === "attest.runner.step-failed" && d.message.startsWith("substitution:"),
      ),
    ).toBe(true);
  });
});

describe("runner forwards the portable session channels to every session spec", () => {
  function soloPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/session.feature",
        scenario: "Session config",
        instanceId: "features-session-session-config-i0",
        planId: "session-config-i0-s0",
        steps: [{ call: { surface: "web", module: "a", verb: "one" } }],
      }),
    ];
  }

  it("declaredAllowHostsEnvAndSecretNamesReachTheSpec", async () => {
    const { orch, provider } = makeOrch();
    const specs: SessionSpec[] = [];
    provider.onProvision = (client, spec) => {
      specs.push(spec);
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    await runPlans(
      soloPlans(),
      baseOpts(orch, {
        env: { FEATURE_TIER: "pro" },
        secretNames: ["API_TOKEN"],
        allowHosts: ["api.example.com"],
      }),
    );

    expect(specs[0]?.baseUrl).toBe(BASE);
    expect(specs[0]?.env).toEqual({ FEATURE_TIER: "pro" });
    expect(specs[0]?.secretNames).toEqual(["API_TOKEN"]);
    expect(specs[0]?.allowHosts).toEqual(["api.example.com"]);
  });

  it("undeclaredAllowHostsDefaultsToDenyAll", async () => {
    const { orch, provider } = makeOrch();
    const specs: SessionSpec[] = [];
    provider.onProvision = (client, spec) => {
      specs.push(spec);
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    await runPlans(soloPlans(), baseOpts(orch));

    expect(specs[0]?.allowHosts).toEqual([]);
  });

  it("reportStatesWhetherTheAllowlistWasActuallyEnforced", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const enforced = await runPlans(
      soloPlans(),
      baseOpts(orch, { allowHosts: ["api.example.com"] }),
    );
    expect(enforced.report.network).toEqual({
      allowHosts: ["api.example.com"],
      enforced: true,
      unrestricted: false,
    });
  });

  it("reportRecordsUnenforcedWhenTheBackendCannotRestrictTheNetwork", async () => {
    const { orch, provider } = makeOrch();
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const result = await runPlans(soloPlans(), baseOpts(orch));
    expect(result.report.network).toEqual({ allowHosts: [], enforced: false, unrestricted: false });
  });

  it("allowAllHostsReachesTheSpecAndTheReportReadsTheHonestyTriple", async () => {
    // Distinguishable from a deny-all run, whose allowHosts is the same empty
    // list.
    const { orch, provider } = makeOrch();
    const specs: SessionSpec[] = [];
    provider.onProvision = (client, spec) => {
      specs.push(spec);
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const result = await runPlans(soloPlans(), baseOpts(orch, { allowAllHosts: true }));

    expect(specs[0]?.allowAllHosts).toBe(true);
    expect(specs[0]?.allowHosts).toEqual([]);
    expect(result.report.network).toEqual({ allowHosts: [], enforced: true, unrestricted: true });
  });

  it("bothNetworkPosturesAreRefusedAtEntryBeforeAnyRunOrReportExists", async () => {
    // The CLI config schema refuses this combination, so only a programmatic
    // caller can hand it to runPlans.
    const { orch, provider } = makeOrch();
    let provisioned = 0;
    provider.onProvision = () => {
      provisioned += 1;
    };

    await expect(
      runPlans(
        soloPlans(),
        baseOpts(orch, { allowAllHosts: true, allowHosts: ["api.example.com"] }),
      ),
    ).rejects.toThrow(/mutually exclusive/);

    expect(provisioned).toBe(0);
    expect(orch.snapshot().runs).toEqual([]);
  });

  it("allowAllHostsAgainstANonEnforcingBackendIsRefusedAtEntryBeforeAnyRunExists", async () => {
    // Otherwise every session is refused before provisioning, yet the run still
    // persists a report claiming a grant the backend never applied.
    const { orch, provider } = makeOrch();
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };
    let provisioned = 0;
    provider.onProvision = () => {
      provisioned += 1;
    };

    await expect(runPlans(soloPlans(), baseOpts(orch, { allowAllHosts: true }))).rejects.toThrow(
      /allowAllHosts/,
    );

    expect(provisioned).toBe(0);
    expect(orch.snapshot().runs).toEqual([]);
  });

  it("aDeclaredAllowlistAgainstANonEnforcingBackendIsRefusedAtEntryBeforeAnyRunExists", async () => {
    const { orch, provider } = makeOrch();
    provider.capabilities = { enforcesNetworkAllowlist: false, supportsRealBrowser: false };
    let provisioned = 0;
    provider.onProvision = () => {
      provisioned += 1;
    };

    await expect(
      runPlans(soloPlans(), baseOpts(orch, { allowHosts: ["api.example.com"] })),
    ).rejects.toThrow(/network allowlist/);

    expect(provisioned).toBe(0);
    expect(orch.snapshot().runs).toEqual([]);
  });

  it("providerProvisioningDiagnosticsLandInTheScenarioReport", async () => {
    const { orch, provider } = makeOrch();
    provider.provisionDiagnostics = [
      {
        severity: "info",
        code: "attest.backend.fake.substrate-version",
        message: "session substrate: fake 1.2.3",
      },
    ];
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const result = await runPlans(soloPlans(), baseOpts(orch));
    const diagnostics = result.report.scenarios[0]?.report.diagnostics ?? [];
    expect(diagnostics).toContainEqual({
      severity: "info",
      code: "attest.backend.fake.substrate-version",
      message: "session substrate: fake 1.2.3",
    });
  });

  it("aRetriedBootIsRecordedInTheScenarioReportAndTheScenarioStillPasses", async () => {
    const { orch, provider } = makeOrch();
    provider.bootFailures = [
      "the session VM exited (code 1, signal null) before its daemon answered",
    ];
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const result = await runPlans(soloPlans(), baseOpts(orch));

    // Round-tripped through the report schema, so the warning is one the
    // persisted report accepts.
    const report = parseRunReport(JSON.parse(JSON.stringify(result.report)));
    expect(result.exitCode).toBe(0);
    const scenario = report.scenarios[0]?.report;
    expect(scenario?.outcome).toBe("passed");
    const retried = scenario?.diagnostics.filter((d) => d.code === "attest.session.boot-retried");
    expect(retried).toHaveLength(1);
    expect(retried?.[0]?.severity).toBe("warning");
    expect(retried?.[0]?.message).toMatch(
      /^session sid_\S+ \(solo\) failed to boot and was retried once; first failure: the session VM exited \(code 1, signal null\) before its daemon answered$/,
    );
  });
});

describe("browser mode flows to sessions and is recorded in the report", () => {
  function webPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/auth/session.feature",
        scenario: "Visitor is signed in",
        instanceId: "features-auth-session-visitor-is-signed-in-i0",
        planId: "visitor-is-signed-in-i0-s0",
        steps: [{ call: { surface: "web", module: "session", verb: "state" } }],
      }),
    ];
  }

  function subprocessOnlyPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "solo",
        feature: "features/tools/build.feature",
        scenario: "Build completes",
        instanceId: "features-tools-build-build-completes-i0",
        planId: "build-completes-i0-s0",
        steps: [{ call: { surface: "cli", module: "build", verb: "run" } }],
      }),
    ];
  }

  it("realModeReachesEverySessionSpecAndTheReportSaysReal", async () => {
    const { orch, provider } = makeOrch();
    const specs: SessionSpec[] = [];
    provider.onProvision = (client, spec) => {
      specs.push(spec);
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const { report } = await runPlans(webPlans(), baseOpts(orch, { browser: { mode: "real" } }));

    expect(specs[0]?.browser).toEqual({ mode: "real" });
    // "real" is the session's own fact, reported by the fake daemon's health,
    // not an echo of the request.
    expect(report.browser).toEqual({ mode: "real" });
  });

  it("reportSaysSimulatedWhenSessionsActuallyRanTheStubDespiteARealRequest", async () => {
    // In-repo backends refuse instead, so this models a third-party adapter that
    // neither refuses nor launches.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.browserMode = "simulated";
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const { report } = await runPlans(webPlans(), baseOpts(orch, { browser: { mode: "real" } }));

    expect(report.browser).toEqual({ mode: "simulated" });
  });

  it("reportFallsBackToTheRequestedModeWhenNoSessionEverProvisioned", async () => {
    const { orch, provider } = makeOrch();
    provider.failNextProvision = "no substrate today";

    const result = await runPlans(webPlans(), baseOpts(orch, { browser: { mode: "real" } }));

    expect(result.report.browser).toEqual({ mode: "real" });
    expect(result.exitCode).toBe(1);
    expect(result.report.scenarios[0]?.report.outcome).toBe("unknown");
    expect(result.report.scenarios[0]?.report.sessionStatus).toBe("failed");
  });

  it("dryRunWebPlansReportSimulatedAndSerializeNoSpecField", async () => {
    const { orch, provider } = makeOrch();
    const specs: SessionSpec[] = [];
    provider.onProvision = (client, spec) => {
      specs.push(spec);
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const { report } = await runPlans(webPlans(), baseOpts(orch));

    expect(specs).toHaveLength(1);
    expect("browser" in (specs[0] ?? {})).toBe(false);
    expect(report.browser).toEqual({ mode: "simulated" });
  });

  it("subprocessOnlyRunsCarryNoBrowserModeAtAll", async () => {
    // Absent, not "simulated": that would imply web scenarios were simulated
    // when none existed.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const { report } = await runPlans(subprocessOnlyPlans(), baseOpts(orch));

    expect(report.browser).toBeUndefined();
  });
});

describe("the run report bills what the sessions spent", () => {
  const GANG = "features-social-invite-alice-invites-bob-i0";
  const SOLO = "features-shop-cart-guest-i0";

  function spend(over: Partial<LlmUsage> = {}): LlmUsage {
    return {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      inferenceTimeMs: 0,
      model: "anthropic/claude-sonnet-5",
      ...over,
    };
  }

  function spendingPlans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "alice",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: "alice-invites-bob-i0-s0",
        steps: [{ call: { surface: "web", module: "invite", verb: "create" } }],
      }),
      xplan({
        persona: "bob",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: "alice-invites-bob-i0-s1",
        steps: [{ call: { surface: "web", module: "invite", verb: "accept" } }],
      }),
      xplan({
        persona: "guest",
        feature: "features/shop/cart.feature",
        scenario: "Guest keeps a cart",
        instanceId: SOLO,
        planId: "guest-keeps-a-cart-i0-s0",
        steps: [
          { call: { surface: "web", module: "cart", verb: "add" } },
          { call: { surface: "cli", module: "seed", verb: "run" } },
        ],
      }),
    ];
  }

  it("rollsPerCallUsageUpToScenariosAndTheRunWithoutDoubleCountingAGang", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async (address) => {
        if (address.verb === "create")
          return completedEnvelope(
            { ok: true },
            [],
            [
              spend({ promptTokens: 100, completionTokens: 10, inferenceTimeMs: 500 }),
              spend({ promptTokens: 50, cachedInputTokens: 20, inferenceTimeMs: 250 }),
            ],
          );
        if (address.verb === "accept") return completedEnvelope({ ok: true }, [], [spend()]); // cache hit
        if (address.verb === "add")
          return completedEnvelope(
            { ok: true },
            [],
            [spend({ promptTokens: 7, reasoningTokens: 3 })],
          );
        return completedEnvelope({ ok: true });
      };
    };

    const { report, exitCode } = await runPlans(spendingPlans(), baseOpts(orch));
    expect(exitCode).toBe(0);

    const gang = report.scenarios.find((s) => s.scenarioInstanceId === GANG)?.report;
    const solo = report.scenarios.find((s) => s.scenarioInstanceId === SOLO)?.report;
    // 3 LLM-capable calls, 2 of which reached the model.
    expect(gang?.llm).toEqual({
      promptTokens: 150,
      completionTokens: 10,
      reasoningTokens: 0,
      cachedInputTokens: 20,
      inferenceTimeMs: 750,
      // Priced by src/events/pricing.ts (sonnet-5: $2/M in, $0.20/M cache read,
      // $10/M out; Anthropic's prompt count is a SIBLING of the cached count):
      // (100·2 + 10·10) + (50·2 + 20·0.2) = 404 per-million-units → $0.000404
      // (closeTo: the sum is not exactly representable in binary floating point).
      costUsd: expect.closeTo(0.000404, 12),
      verbCallCount: 3,
      meteredCallCount: 3,
      llmCallCount: 2,
    });
    // The solo scenario's `cli` verb reported nothing, so only the web call
    // counts as a verb call.
    expect(solo?.llm.verbCallCount).toBe(1);
    expect(solo?.llm.promptTokens).toBe(7);
    expect(report.llmTotals).toEqual({
      promptTokens: 157,
      completionTokens: 10,
      reasoningTokens: 3,
      cachedInputTokens: 20,
      inferenceTimeMs: 750,
      // Gang's 0.000404 plus the solo web call (7·2 + 3·10 = 44 → $0.000044);
      // reasoning bills at the output rate.
      costUsd: expect.closeTo(0.000448, 12),
      verbCallCount: 4,
      meteredCallCount: 4,
      llmCallCount: 3,
    });
  });

  it("statesZeroTotalsForARunWhoseSessionsSpentNothing: zeros, never absent", async () => {
    const { orch } = makeOrch();
    const { report } = await runPlans(spendingPlans(), baseOpts(orch));
    expect(report.llmTotals).toEqual(ZERO_LLM_ROLLUP);
    for (const scenario of report.scenarios) {
      expect(scenario.report.llm).toEqual(ZERO_LLM_ROLLUP);
    }
    // Round-tripped and strictly parsed so presence is proven on the wire shape.
    expect(parseRunReport(JSON.parse(JSON.stringify(report))).llmTotals).toEqual(ZERO_LLM_ROLLUP);
  });
});

describe("preparation before scenario evidence collection", () => {
  function plans(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "casey",
        feature: "approval.feature",
        scenario: "Approval",
        instanceId: "approval-i0",
        planId: "approval-p0",
        steps: [{ call: { surface: "web", module: "approval", verb: "start" } }],
      }),
    ];
  }
  it("pulls final bytes produced by preparation before teardown removes them, preserving a passing business verdict", async () => {
    const { orch, provider } = makeOrch();
    const root = mkdtempSync(join(tmpdir(), "attest-prepare-"));
    const finalId = "subproc/final.log";
    provider.onProvision = (client) => {
      client.prepareImpl = async () => {
        client.setArtifacts([{ id: finalId, kind: "subproc-log", name: "final.log", bytes: 13 }]);
        client.setArtifactContent(finalId, "final cleanup");
        return {
          diagnostics: [
            {
              severity: "warning",
              code: "attest.cli.unfinished-process-cleaned",
              message: "Stopped unfinished CLI",
            },
          ],
        };
      };
      const read = client.readArtifact.bind(client);
      client.readArtifact = async (id) => {
        if (provider.reaped.has(client.sessionId)) throw new Error("storage removed");
        return read(id);
      };
    };
    try {
      const { report, exitCode } = await runPlans(plans(), baseOpts(orch, { runsRoot: root }));
      expect(exitCode).toBe(0);
      const scenario = report.scenarios[0];
      expect(scenario?.report.outcome).toBe("passed");
      expect(scenario?.report.sessionStatus).toBe("completed");
      expect(
        scenario?.report.diagnostics.some(
          (d) => d.code === "attest.cli.unfinished-process-cleaned",
        ),
      ).toBe(true);
      const sid = [...provider.clients.keys()][0] as string;
      expect(provider.clients.get(sid)?.prepareCount).toBe(1);
      expect(
        readFileSync(
          join(root, report.runId, "scenarios", "approval-i0", "casey", finalId),
          "utf8",
        ),
      ).toBe("final cleanup");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("reports failed preparation as infrastructure failure and still tears down the session", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.prepareImpl = async () => {
        throw new Error("cleanup unconfirmed");
      };
    };
    const { report, exitCode } = await runPlans(plans(), baseOpts(orch));
    expect(exitCode).not.toBe(0);
    expect(report.scenarios[0]?.report.outcome).toBe("passed");
    expect(report.scenarios[0]?.report.sessionStatus).toBe("failed");
    expect(
      report.scenarios[0]?.report.diagnostics.some(
        (d) => d.code === "attest.session.prepare-failed",
      ),
    ).toBe(true);
    expect(orch.getSession([...provider.clients.keys()][0] as string)?.status).toBe("failed");
    expect(provider.teardownCount).toBeGreaterThan(0);
  });
});

describe("onRunCreated: the seam the corpus snapshot is written through", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function probe(): ExpandedRunPlan[] {
    return [
      xplan({
        persona: "user",
        feature: "features/probe.feature",
        scenario: "Probe",
        instanceId: "features-probe-probe-i0",
        planId: "probe-i0-s0",
        steps: [{ call: { surface: "web", module: "probe", verb: "ping" } }],
      }),
    ];
  }

  it("onRunCreatedFiresOnceWithTheReportsRunIdBeforeAnyProvision", async () => {
    const { orch, provider } = makeOrch();
    const order: string[] = [];
    provider.onProvision = (client) => {
      order.push("provision");
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const seen: string[] = [];
    const { report } = await runPlans(
      probe(),
      baseOpts(orch, {
        onRunCreated: ({ runId }) => {
          order.push("created");
          seen.push(runId);
        },
      }),
    );
    expect(seen).toEqual([report.runId]);
    expect(order).toEqual(["created", "provision"]);
    expect(report.finalizeStatus).toBe("passed");
  });

  it("aThrowingOnRunCreatedAbortsBeforeAnySessionOrJournal", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-on-run-created-"));
    tmpDirs.push(runsRoot);
    let runId: string | undefined;
    await expect(
      runPlans(
        probe(),
        baseOpts(orch, {
          runsRoot,
          onRunCreated: (run) => {
            runId = run.runId;
            throw new Error("ENOSPC: no room for the snapshot");
          },
        }),
      ),
    ).rejects.toThrow(/no room for the snapshot/);
    expect(readdirSync(runsRoot)).toEqual([]);
    expect(provider.clients.size).toBe(0);
    expect(runId).toBeDefined();
    const run = orch.getRun(runId as string);
    expect(run?.status).toBe("aborted");
    expect(run?.finalizeReason).toBe("onRunCreated threw before dispatch");
  });
});

describe("bounded scenario submission preserves the corpus and session lifecycle", () => {
  function capacityHarness(cap: number) {
    let now = 0;
    const clock = { now: () => now };
    const scheduler = manualScheduler();
    const pool = new SessionPool({ clock, scheduler });
    // Shortened clocks reproduce a backlog outliving admission's deadline
    // without making the test depend on wall time or extending that deadline.
    pool.init({ cap, queueTimeoutMs: 100, gangAssemblyTimeoutMs: 100 });
    const provider = new FakeProvider();
    const orch = new Orchestrator({ provider, pool, clock, scheduler: manualScheduler() });
    return {
      orch,
      provider,
      clock,
      scheduler,
      expireAdmissionWindow() {
        now += 101;
        scheduler.fireAll();
      },
    };
  }

  function scenarioPlans(name: string, personas: number): ExpandedRunPlan[] {
    return Array.from({ length: personas }, (_, index) =>
      xplan({
        persona: `actor-${index}`,
        feature: "features/capacity.feature",
        scenario: name,
        instanceId: `capacity-${name}`,
        planId: `${name}-s${index}`,
        steps: [
          {
            call: { surface: "web", module: "capacity", verb: "complete" },
            assert: [{ expr: `.data.completedFor == "${name}"`, check: "scenario executed" }],
          },
        ],
      }),
    );
  }

  it("executesEveryMixedPersonaScenarioPastTheQueueDeadlineAtTheConfiguredTwelveSessionCap", async () => {
    const { orch, provider, clock, expireAdmissionWindow } = capacityHarness(12);
    const weights = [6, 6, 3, 1, 2, 4, 3, 3, 6, 6];
    const names = weights.map((_, index) => `case-${index}`);
    const gates = new Map(names.map((name) => [name, deferred<void>()]));
    const invoking = new Set<string>();
    const released = new Set<string>();
    const finished = new Set<string>();
    const starts: string[] = [];
    const completions: string[] = [];
    let peakSessions = 0;
    let dispatched = 0;
    provider.onProvision = (client, spec) => {
      peakSessions = Math.max(peakSessions, provider.clients.size - provider.reaped.size + 1);
      client.invokeImpl = async () => {
        const name = spec.scenarioName ?? "missing scenario";
        invoking.add(name);
        await gates.get(name)?.promise;
        dispatched += 1;
        return completedEnvelope({ completedFor: name });
      };
    };
    const run = runPlans(
      names.flatMap((name, index) => scenarioPlans(name, weights[index] ?? 1)),
      baseOpts(orch, {
        clock,
        onEvent: (event) => {
          if (event.kind === "scenario-started") starts.push(event.scenarioInstanceId);
          if (event.kind === "scenario-finished") {
            finished.add(event.scenarioInstanceId);
            completions.push(event.scenarioInstanceId);
          }
        },
      }),
    );

    await waitUntil(() => invoking.size === 2, "the first twelve sessions execute");
    while (finished.size < names.length) {
      await waitUntil(
        () => [...invoking].some((name) => !released.has(name)) || finished.size === names.length,
        "an admitted scenario can complete",
      );
      const name = [...invoking].reverse().find((candidate) => !released.has(candidate));
      if (name === undefined) break;
      // Finish concurrent scenarios in reverse order: the final report must
      // retain corpus order even when completion order differs.
      expireAdmissionWindow();
      released.add(name);
      gates.get(name)?.resolve();
      await waitUntil(() => finished.has(`capacity-${name}`), `${name} finishes cleanup`);
    }

    const { report, exitCode } = await run;
    expect(exitCode).toBe(0);
    expect(report.finalizeStatus).toBe("passed");
    expect(report.durationMs).toBeGreaterThan(100);
    expect(report.scenarios.map((scenario) => scenario.scenarioInstanceId)).toEqual(
      names.map((name) => `capacity-${name}`),
    );
    expect(starts).toEqual(names.map((name) => `capacity-${name}`));
    expect(completions[0]).toBe("capacity-case-1");
    expect(report.scenarios.every((scenario) => scenario.report.outcome === "passed")).toBe(true);
    expect(dispatched).toBe(weights.reduce((total, weight) => total + weight, 0));
    expect(peakSessions).toBe(12);
    expect(provider.reaped.size).toBe(dispatched);
    expect(orch.snapshot().pool).toMatchObject({ cap: 12, active: 0, queued: 0 });
  });

  it.each([3, 4])(
    "doesNotLeapfrogALargeHeadAndLetsThePoolRejectAnOversizedGang (%i personas)",
    async (headSize) => {
      const { orch, provider, clock, expireAdmissionWindow } = capacityHarness(3);
      const firstGate = deferred<void>();
      const headGate = deferred<void>();
      const starts: string[] = [];
      const invoked: string[] = [];
      provider.onProvision = (client, spec) => {
        client.invokeImpl = async () => {
          const name = spec.scenarioName ?? "missing scenario";
          invoked.push(name);
          if (name === "first") await firstGate.promise;
          if (name === "head") await headGate.promise;
          return completedEnvelope({ completedFor: name });
        };
      };
      const run = runPlans(
        [
          ...scenarioPlans("first", 1),
          ...scenarioPlans("head", headSize),
          ...scenarioPlans("tail", 1),
        ],
        baseOpts(orch, {
          clock,
          onEvent: (event) => {
            if (event.kind === "scenario-started") starts.push(event.scenarioInstanceId);
          },
        }),
      );

      await waitUntil(() => invoked.includes("first"), "first scenario holds one slot");
      if (headSize === 4) {
        // An impossible gang owns no slots; its existing fast rejection must
        // not block a later singleton from using capacity already available.
        await waitUntil(() => invoked.includes("tail"), "oversized head rejects before first ends");
        expect(starts).toEqual(["capacity-first", "capacity-head", "capacity-tail"]);
      } else {
        expect(starts).toEqual(["capacity-first"]);
      }
      expireAdmissionWindow();
      firstGate.resolve();
      if (headSize === 3) {
        await waitUntil(() => invoked.includes("head"), "the whole head gang executes");
        expect(starts).toEqual(["capacity-first", "capacity-head"]);
        expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual([
          "first",
          "head",
          "head",
          "head",
        ]);
        headGate.resolve();
      }

      const { report, exitCode } = await run;
      expect(starts).toEqual(["capacity-first", "capacity-head", "capacity-tail"]);
      expect(report.scenarios.map((scenario) => scenario.report.outcome)).toEqual([
        "passed",
        headSize === 3 ? "passed" : "unknown",
        "passed",
      ]);
      expect(exitCode).toBe(headSize === 3 ? 0 : 1);
      if (headSize === 4) {
        expect(report.scenarios[1]?.report.diagnostics).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: "attest.runner.gang-bootstrap-failed" }),
          ]),
        );
        expect(invoked).toEqual(["first", "tail"]);
      }
      expect(provider.reaped.size).toBe(provider.clients.size);
      expect(orch.snapshot().pool).toMatchObject({ active: 0, queued: 0 });
    },
  );

  it("keepsAPartiallyBootstrappedGangReservedUntilItsCleanupAndThenExecutesTheNextScenario", async () => {
    const { orch, provider, clock, expireAdmissionWindow } = capacityHarness(2);
    const teardownGate = deferred<void>();
    let tearingDown = false;
    const starts: string[] = [];
    const invoked: string[] = [];
    provider.beforeProvision = async (spec) => {
      if (spec.scenarioName === "pair" && spec.persona === "actor-1") {
        throw new Error("spawn failed");
      }
    };
    provider.beforeTeardown = async (spec) => {
      if (spec.scenarioName === "pair") {
        tearingDown = true;
        await teardownGate.promise;
      }
    };
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        const name = spec.scenarioName ?? "missing scenario";
        invoked.push(name);
        return completedEnvelope({ completedFor: name });
      };
    };
    const run = runPlans(
      [...scenarioPlans("pair", 2), ...scenarioPlans("next", 1)],
      baseOpts(orch, {
        clock,
        onEvent: (event) => {
          if (event.kind === "scenario-started") starts.push(event.scenarioInstanceId);
        },
      }),
    );

    await waitUntil(() => tearingDown, "the successful sibling reaches teardown");
    expect(starts).toEqual(["capacity-pair"]);
    expireAdmissionWindow();
    expect(provider.reaped.size).toBe(0);
    teardownGate.resolve();
    const { report, exitCode } = await run;

    expect(exitCode).toBe(1);
    expect(invoked).toEqual(["next"]);
    expect(report.scenarios.map((scenario) => scenario.report.outcome)).toEqual([
      "unknown",
      "passed",
    ]);
    expect(ops(report.scenarios[0]?.report).map((operation) => operation.status)).toEqual([
      "skipped",
      "skipped",
    ]);
    expect(report.scenarios[0]?.report.sessionStatus).toBe("failed");
    expect(provider.reaped.size).toBe(provider.clients.size);
    expect(orch.snapshot().pool).toMatchObject({ active: 0, queued: 0 });
  });

  it("abortsAnUnsubmittedBacklogAndJoinsLateProvisionCleanupBeforeReturningTheFullReport", async () => {
    const { orch, provider, clock, scheduler } = capacityHarness(2);
    const provisionGate = deferred<void>();
    let provisionBlocked = false;
    let cleanup: (() => Promise<void>) | undefined;
    let dispatched = 0;
    let returned = false;
    const starts: string[] = [];
    provider.beforeProvision = async (spec) => {
      if (spec.scenarioName === "pair" && spec.persona === "actor-1") {
        provisionBlocked = true;
        await provisionGate.promise;
      }
    };
    provider.onProvision = (client) => {
      client.invokeImpl = async () => {
        dispatched += 1;
        return completedEnvelope();
      };
    };
    const names = ["pair", "next", "later", "last"];
    const run = runPlans(
      names.flatMap((name) => scenarioPlans(name, name === "pair" ? 2 : 1)),
      baseOpts(orch, {
        clock,
        installSignalHandlers: true,
        registerSignalHandler: (handler) => {
          cleanup = handler;
          return () => {};
        },
        onEvent: (event) => {
          if (event.kind === "scenario-started") starts.push(event.scenarioInstanceId);
        },
      }),
    ).then((result) => {
      returned = true;
      return result;
    });

    await waitUntil(
      () =>
        provisionBlocked && orch.snapshot().sessions.some((session) => session.status === "active"),
      "one gang member is active while its sibling is still provisioning",
    );
    expect(starts).toEqual(["capacity-pair"]);
    if (cleanup === undefined) throw new Error("signal handler was not registered");
    await cleanup();
    await flush();
    expect(returned).toBe(false);
    provisionGate.resolve();
    const { report, exitCode } = await run;

    expect(exitCode).toBe(1);
    expect(report.finalizeStatus).toBe("aborted");
    expect(report.scenarios.map((scenario) => scenario.scenarioInstanceId)).toEqual(
      names.map((name) => `capacity-${name}`),
    );
    expect(report.scenarios.every((scenario) => scenario.report.outcome === "unknown")).toBe(true);
    expect(
      report.scenarios
        .flatMap((scenario) => ops(scenario.report))
        .map((operation) => operation.status),
    ).toEqual(["skipped", "skipped", "skipped", "skipped", "skipped"]);
    expect(dispatched).toBe(0);
    expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["pair", "pair"]);
    expect(provider.reaped.size).toBe(2);
    expect(
      orch
        .snapshot()
        .sessions.every((session) => session.status === "ended" || session.status === "failed"),
    ).toBe(true);
    expect(orch.snapshot().pool).toMatchObject({ active: 0, queued: 0 });
    expect(scheduler.pending()).toBe(0);
    await flush();
    expect(provider.clients.size).toBe(2);
  });
});

describe("per-device scenario instances", () => {
  function devicePlans(): ExpandedRunPlan[] {
    return (["desktop", "phone"] as const).map((device) => ({
      ...xplan({
        persona: "sam",
        feature: "features/lists.feature",
        scenario: "Delete the list",
        instanceId: `lists-delete-the-list-i0-1a2b3c4d-d-${device}`,
        planId: `delete-the-list-i0-s0-d-${device}`,
        steps: [{ call: { surface: "web", module: "list", verb: "remove" } }],
      }),
      device,
    }));
  }

  it("carriesTheDeviceFromThePlanToTheSessionRequestTheJournalAndTheReport", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const events: RunEvent[] = [];
    const { report } = await runPlans(
      devicePlans(),
      baseOpts(orch, { onEvent: (e) => events.push(e) }),
    );

    expect(provider.provisionedSpecs.map((spec) => spec.device).sort()).toEqual([
      "desktop",
      "phone",
    ]);
    const started = events.flatMap((e) => (e.kind === "scenario-started" ? [e] : []));
    expect(started.map((e) => [e.scenarioInstanceId, e.device]).sort()).toEqual([
      ["lists-delete-the-list-i0-1a2b3c4d-d-desktop", "desktop"],
      ["lists-delete-the-list-i0-1a2b3c4d-d-phone", "phone"],
    ]);
    expect(report.scenarios.map((s) => [s.scenarioInstanceId, s.report.device]).sort()).toEqual([
      ["lists-delete-the-list-i0-1a2b3c4d-d-desktop", "desktop"],
      ["lists-delete-the-list-i0-1a2b3c4d-d-phone", "phone"],
    ]);
    // the report round-trips its own strict schema with the new field
    expect(parseRunReport(JSON.parse(JSON.stringify(report))).scenarios).toHaveLength(2);
  });

  it("writesNoDeviceKeyAnywhereForAPlanWithoutOne", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const events: RunEvent[] = [];
    const [first] = devicePlans();
    const { device: _device, ...bare } = first as ExpandedRunPlan;
    const { report } = await runPlans([bare], baseOpts(orch, { onEvent: (e) => events.push(e) }));
    expect(provider.provisionedSpecs.every((spec) => !("device" in spec))).toBe(true);
    expect(events.every((e) => !("device" in e))).toBe(true);
    expect(report.scenarios.every((s) => !("device" in s.report))).toBe(true);
  });
});
