import { getEventListeners, getMaxListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunPlanStep, parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { ExpandedRunPlan } from "../../../src/index.js";
import {
  Orchestrator,
  type RunnerOptions,
  SessionPool,
  runPlans,
} from "../../../src/runtime/index.js";
import { deferred, flush, manualScheduler } from "../harness.js";
import { FakeProvider, completedEnvelope } from "../orchestrator/fake-provider.js";

const orchestrators: Orchestrator[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const orch of orchestrators) orch.dispose();
  orchestrators.length = 0;
});

function harness(cap: number) {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool, scheduler: manualScheduler() });
  orchestrators.push(orch);
  return { orch, pool, provider };
}

function plans(
  scenario: string,
  personas: string[] = ["user"],
  operations: RunPlanStep[][] = personas.map(() => [
    { call: { surface: "web", module: "probe", verb: "run" } },
  ]),
): ExpandedRunPlan[] {
  return personas.map((persona, index) => ({
    persona,
    feature: "features/concurrency.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/probe.md",
    scenarioInstanceId: scenario,
    stepText: `${scenario} step ${index}`,
    plan: parseRunPlanV1({
      version: 1,
      planId: `${scenario}-s${index}`,
      scenario,
      spec: { specVersion: 2, source: { kind: "action", id: "probe" } },
      steps: operations[index],
    }),
  }));
}

function options(orch: Orchestrator, extra: Partial<RunnerOptions> = {}): RunnerOptions {
  return { orchestrator: orch, baseUrl: "https://sut.example", ...extra };
}

async function until(predicate: () => boolean, description: string): Promise<void> {
  // Flush scheduling turns, not wall time; the bound makes a missing dispatch
  // fail promptly while allowing the runner's nested async cleanup to settle.
  for (let turn = 0; turn < 100; turn++) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`did not reach ${description}`);
}

describe("concurrent scenario admission", () => {
  it("refillsCapacityWhenTheSecondScenarioFinishesWhileTheFirstRemainsBlocked", async () => {
    const { orch, pool, provider } = harness(2);
    const gates = new Map(["a", "b", "c"].map((name) => [name, deferred<void>()]));
    const invoked = new Set<string>();
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        const name = spec.scenarioName ?? "";
        invoked.add(name);
        await gates.get(name)?.promise;
        return completedEnvelope({ ok: true });
      };
    };
    const running = runPlans([...plans("a"), ...plans("b"), ...plans("c")], options(orch));
    try {
      await until(() => invoked.has("a") && invoked.has("b"), "two overlapping invocations");
      expect(pool.stats()).toEqual({ cap: 2, active: 2, queued: 0 });
      expect(orch.snapshot().sessions.map((session) => session.scenarioName)).toEqual(["a", "b"]);
      expect(invoked.has("c")).toBe(false);

      gates.get("b")?.resolve();
      await until(() => invoked.has("c"), "replacement scenario while a remains blocked");
      expect(provider.reaped.size).toBe(1);
      expect(pool.stats()).toEqual({ cap: 2, active: 2, queued: 0 });
      expect(orch.snapshot().runs[0]?.status).toBe("running");
      gates.get("c")?.resolve();
      gates.get("a")?.resolve();

      const { report, exitCode } = await running;
      expect(exitCode).toBe(0);
      expect(report.scenarios.map((scenario) => scenario.scenarioInstanceId)).toEqual([
        "a",
        "b",
        "c",
      ]);
      expect(provider.reaped.size).toBe(3);
      expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await running;
    }
  });

  it("aCapAboveTheDefaultAdmitsThatManySessionsAtOnce", async () => {
    const cap = 6;
    const { orch, pool, provider } = harness(cap);
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const gates = new Map(names.map((name) => [name, deferred<void>()]));
    const invoked = new Set<string>();
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        const name = spec.scenarioName ?? "";
        invoked.add(name);
        await gates.get(name)?.promise;
        return completedEnvelope();
      };
    };
    const running = runPlans(
      names.flatMap((name) => plans(name)),
      options(orch),
    );
    try {
      await until(() => invoked.size === cap, "six overlapping invocations");
      expect(pool.stats()).toEqual({ cap, active: cap, queued: 0 });
      expect(orch.snapshot().sessions).toHaveLength(cap);
      expect(invoked.has("g")).toBe(false);
      gates.get("a")?.resolve();
      await until(() => invoked.has("g"), "the seventh scenario once a slot frees");
      for (const gate of gates.values()) gate.resolve();
      expect((await running).exitCode).toBe(0);
      expect(pool.stats()).toEqual({ cap, active: 0, queued: 0 });
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await running;
    }
  });

  it("capOneKeepsTheNextScenarioUnsubmittedUntilTheFirstSessionEnds", async () => {
    const { orch, pool, provider } = harness(1);
    const gate = deferred<void>();
    let firstInvoked = false;
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        if (spec.scenarioName === "a") {
          firstInvoked = true;
          await gate.promise;
        }
        return completedEnvelope();
      };
    };
    const running = runPlans([...plans("a"), ...plans("b")], options(orch));
    try {
      await until(() => firstInvoked, "first invocation");
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
      expect(orch.snapshot().sessions).toHaveLength(1);
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["a"]);
      gate.resolve();
      expect((await running).exitCode).toBe(0);
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["a", "b"]);
      expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    } finally {
      gate.resolve();
      await running;
    }
  });

  it("admitsWholeGangsInFifoOrderEvenWhenASmallerScenarioFitsTheSpareSlots", async () => {
    const { orch, pool, provider } = harness(4);
    const gates = new Map(["a", "b", "c"].map((name) => [name, deferred<void>()]));
    const invoked = new Set<string>();
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        const name = spec.scenarioName ?? "";
        invoked.add(name);
        await gates.get(name)?.promise;
        return completedEnvelope();
      };
    };
    const running = runPlans(
      [...plans("a", ["alice", "bob"]), ...plans("b", ["alice", "bob", "carol"]), ...plans("c")],
      options(orch),
    );
    try {
      await until(() => invoked.has("a"), "first gang invoking");
      expect(pool.stats()).toEqual({ cap: 4, active: 2, queued: 0 });
      expect(orch.snapshot().sessions).toHaveLength(2);
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["a", "a"]);
      gates.get("a")?.resolve();
      await until(() => invoked.has("b") && invoked.has("c"), "next gang and singleton admitted");
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual([
        "a",
        "a",
        "b",
        "b",
        "b",
        "c",
      ]);
      expect(pool.stats()).toEqual({ cap: 4, active: 4, queued: 0 });
      gates.get("b")?.resolve();
      gates.get("c")?.resolve();
      expect((await running).exitCode).toBe(0);
      expect(provider.reaped.size).toBe(6);
      expect(pool.stats().active).toBe(0);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await running;
    }
  });

  it("anOversizedGangFailsWithoutBlockingIndependentScenarios", async () => {
    const { orch, pool, provider } = harness(2);
    const { report, exitCode } = await runPlans(
      [...plans("too-large", ["alice", "bob", "carol"]), ...plans("fits")],
      options(orch),
    );
    expect(exitCode).toBe(1);
    expect(report.scenarios.map((scenario) => scenario.report.outcome)).toEqual([
      "unknown",
      "passed",
    ]);
    expect(report.scenarios[0]?.report.sessionStatus).toBe("failed");
    expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["fits"]);
    expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
  });

  it("keepsCapacityHeldThroughCollectionPreparationAndTeardown", async () => {
    const { orch, pool, provider } = harness(1);
    const collection = deferred<void>();
    const teardown = deferred<void>();
    let collecting = false;
    let tearingDown = false;
    provider.onProvision = (client, spec) => {
      if (spec.scenarioName === "a") {
        client.prepareImpl = async () => {
          collecting = true;
          await collection.promise;
          return { diagnostics: [] };
        };
      }
    };
    provider.beforeTeardown = async (spec) => {
      if (spec.scenarioName === "a") {
        tearingDown = true;
        await teardown.promise;
      }
    };
    const running = runPlans([...plans("a"), ...plans("b")], options(orch));
    try {
      await until(() => collecting, "collection preparation");
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
      expect(provider.reaped.size).toBe(0);
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["a"]);
      collection.resolve();
      await until(() => tearingDown, "teardown");
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 0 });
      expect(provider.reaped.size).toBe(0);
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual(["a"]);
      teardown.resolve();
      expect((await running).exitCode).toBe(0);
      expect(provider.reaped.size).toBe(2);
      expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    } finally {
      collection.resolve();
      teardown.resolve();
      await running;
    }
  });
});

describe("concurrent scenario failures and cancellation", () => {
  it.each(["assertion", "provision"] as const)(
    "%s failureDoesNotAbortAnIndependentScenario",
    async (failureKind) => {
      const { orch, pool, provider } = harness(2);
      const fail = deferred<void>();
      const finish = deferred<void>();
      let goodInvoked = false;
      let badFinished = false;
      provider.beforeProvision = async (spec) => {
        if (failureKind === "provision" && spec.scenarioName === "bad") {
          await fail.promise;
          throw new Error("controlled provisioning failure");
        }
      };
      provider.onProvision = (client, spec) => {
        client.invokeImpl = async () => {
          if (spec.scenarioName === "good") {
            goodInvoked = true;
            await finish.promise;
            return completedEnvelope({ ok: true });
          }
          await fail.promise;
          return completedEnvelope({ ok: false });
        };
      };
      const running = runPlans(
        [
          ...plans(
            "bad",
            ["user"],
            [
              [
                {
                  call: { surface: "web", module: "probe", verb: "run" },
                  assert: [{ expr: ".data.ok == true", check: "probe succeeded" }],
                },
              ],
            ],
          ),
          ...plans("good"),
        ],
        options(orch, {
          onEvent: (event) => {
            if (event.kind === "scenario-finished" && event.scenarioInstanceId === "bad") {
              badFinished = true;
            }
          },
        }),
      );
      try {
        await until(() => goodInvoked, "independent scenario invocation");
        fail.resolve();
        await until(() => badFinished, "failed scenario completed");
        const good = provider.provisionedSpecs.find((spec) => spec.scenarioName === "good");
        expect(orch.getSession(good?.sessionId ?? "")?.status).toBe("active");
        expect(orch.snapshot().runs[0]?.status).toBe("running");
        finish.resolve();
        const { report, exitCode } = await running;
        expect(exitCode).toBe(1);
        expect(report.scenarios.map((scenario) => scenario.report.outcome)).toEqual([
          failureKind === "provision" ? "unknown" : "failed",
          "passed",
        ]);
        expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
      } finally {
        fail.resolve();
        finish.resolve();
        await running;
      }
    },
  );

  it("isolatesSameNamedExportsWhilePreservingStepOrderWithinEachScenario", async () => {
    const { orch, provider } = harness(2);
    const exported = new Set<string>();
    const gate = deferred<void>();
    const consumed = new Map<string, unknown>();
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async (call, body) => {
        const name = spec.scenarioName ?? "";
        if (call.verb === "create") {
          exported.add(name);
          await gate.promise;
          return completedEnvelope({ token: `${name}-token` });
        }
        consumed.set(name, body?.token);
        return completedEnvelope({ correct: body?.token === `${name}-token` });
      };
    };
    const operations: RunPlanStep[][] = [
      [
        {
          call: { surface: "web", module: "probe", verb: "create" },
          exports: { TOKEN: ".data.token" },
        },
      ],
      [
        {
          call: { surface: "web", module: "probe", verb: "consume" },
          body: { token: "$TOKEN" },
          assert: [{ expr: ".data.correct == true", check: "own token consumed" }],
        },
      ],
    ];
    const running = runPlans(
      [...plans("a", ["user", "user"], operations), ...plans("b", ["user", "user"], operations)],
      options(orch),
    );
    try {
      await until(() => exported.size === 2, "both scenarios exporting");
      expect(consumed.size).toBe(0);
      gate.resolve();
      const { report, exitCode } = await running;
      expect(exitCode).toBe(0);
      expect(consumed).toEqual(
        new Map([
          ["a", "a-token"],
          ["b", "b-token"],
        ]),
      );
      expect(
        report.scenarios.map((scenario) => scenario.report.steps.map((step) => step.stepText)),
      ).toEqual([
        ["a step 0", "a step 1"],
        ["b step 0", "b step 1"],
      ]);
    } finally {
      gate.resolve();
      await running;
    }
  });

  it("unexpectedScenarioRejectionCancelsTheQueueAndDrainsOtherScenarioTasks", async () => {
    const { orch, pool, provider } = harness(3);
    const invocation = deferred<void>();
    const failure = deferred<void>();
    const provision = deferred<void>();
    const unexpected = new Error("unexpected scenario request failure");
    const provisioning = new Set<string>();
    let invoking = false;
    let signal: AbortSignal | undefined;
    provider.beforeProvision = async (spec) => {
      const name = spec.scenarioName ?? "";
      provisioning.add(name);
      if (name === "broken") {
        await failure.promise;
        throw new Error("controlled provider failure");
      }
      if (name === "starting") await provision.promise;
    };
    provider.onProvision = (client, spec) => {
      if (spec.scenarioName === "active") {
        client.invokeImpl = async () => {
          invoking = true;
          await invocation.promise;
          return completedEnvelope();
        };
      }
    };
    const request = orch.requestSession.bind(orch);
    vi.spyOn(orch, "requestSession").mockImplementation(async (opts) => {
      signal = opts.signal;
      const result = await request(opts);
      if (opts.scenarioName === "broken") throw unexpected;
      return result;
    });
    let settled = false;
    const running = runPlans(
      [
        ...plans("active"),
        ...plans("broken"),
        ...plans("starting"),
        ...plans("queued", ["alice", "bob"]),
      ],
      options(orch),
    );
    const observed = running.then(
      (value) => {
        settled = true;
        return { value };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    try {
      await until(() => invoking && provisioning.has("starting"), "invoke and provision in flight");
      expect(pool.stats()).toEqual({ cap: 3, active: 3, queued: 0 });
      expect(orch.snapshot().sessions).toHaveLength(3);
      failure.resolve();
      await until(
        () => signal?.aborted === true && provider.reaped.size === 1,
        "active session cancelled",
      );
      expect(provisioning).toEqual(new Set(["active", "broken", "starting"]));
      expect(pool.stats()).toEqual({ cap: 3, active: 1, queued: 0 });
      expect(settled).toBe(false);
      provision.resolve();
      await until(() => provider.reaped.size === 2, "late provision reclaimed");
      expect(settled).toBe(false);
      invocation.resolve();
      expect(await observed).toEqual({ error: unexpected });
      expect(pool.stats()).toEqual({ cap: 3, active: 0, queued: 0 });
      expect(orch.snapshot().runs[0]?.status).toBe("aborted");
    } finally {
      failure.resolve();
      provision.resolve();
      invocation.resolve();
      await observed;
    }
  });

  it("unexpectedPersonaRejectionDrainsItsStillProvisioningSiblingBeforeRejectingTheRun", async () => {
    const { orch, pool, provider } = harness(2);
    const failureGate = deferred<void>();
    const provisionGate = deferred<void>();
    const unexpected = new Error("unexpected request failure after a handled provider failure");
    const provisioning = new Set<string>();
    let signal: AbortSignal | undefined;
    let disposedSignals = false;
    provider.beforeProvision = async (spec) => {
      provisioning.add(spec.persona);
      if (spec.persona === "broken") {
        await failureGate.promise;
        throw new Error("controlled provider failure");
      }
      if (spec.persona === "sibling") await provisionGate.promise;
    };
    const request = orch.requestSession.bind(orch);
    vi.spyOn(orch, "requestSession").mockImplementation(async (opts) => {
      signal = opts.signal;
      const result = await request(opts);
      // The provider failure already released this member's slot. Raising at
      // the public request boundary leaves only the real sibling to drain.
      if (opts.persona === "broken") throw unexpected;
      return result;
    });
    let settled = false;
    const running = runPlans(
      [...plans("gang", ["broken", "sibling"]), ...plans("queued", ["queued-a", "queued-b"])],
      options(orch, {
        installSignalHandlers: true,
        registerSignalHandler: () => () => {
          disposedSignals = true;
        },
      }),
    );
    // Attach the rejection handler immediately, including on a broken runner,
    // so the test observes early return instead of an unhandled rejection.
    const observed = running.then(
      (value) => {
        settled = true;
        return { value };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    try {
      await until(
        () => provisioning.has("broken") && provisioning.has("sibling"),
        "gang provisioning",
      );
      failureGate.resolve();
      await until(() => signal?.aborted === true, "unexpected failure cancels queued work");
      await flush();
      expect(settled).toBe(false);
      expect(disposedSignals).toBe(false);
      expect(provisioning).toEqual(new Set(["broken", "sibling"]));
      expect(pool.stats()).toEqual({ cap: 2, active: 1, queued: 0 });
      provisionGate.resolve();
      expect(await observed).toEqual({ error: unexpected });
      expect(disposedSignals).toBe(true);
      expect(provider.clients.size).toBe(1);
      expect(provider.reaped.size).toBe(1);
      expect(pool.stats()).toEqual({ cap: 2, active: 0, queued: 0 });
      expect(orch.snapshot().runs[0]?.status).toBe("aborted");
    } finally {
      failureGate.resolve();
      provisionGate.resolve();
      await observed;
    }
  });

  it("queuesMoreThanTenSessionsWithoutExceedingItsOwnedAbortSignalListenerBudget", async () => {
    const cap = 12;
    const { orch, pool, provider } = harness(cap);
    // Another pool consumer can hold capacity even though this runner bounds
    // its own submissions. Keep the real queued-listener path under test.
    for (let slot = 0; slot < cap; slot++) expect(await pool.acquire()).toEqual({ ok: true });
    let signal: AbortSignal | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    const request = orch.requestSession.bind(orch);
    vi.spyOn(orch, "requestSession").mockImplementation((opts) => {
      signal = opts.signal;
      return request(opts);
    });
    // More than Node's default ten listeners makes the intentional fan-out
    // observable without depending on asynchronously delivered process warnings.
    const count = 16;
    const running = runPlans(
      Array.from({ length: count }, (_, index) => plans(`scenario-${index}`)).flat(),
      options(orch, {
        installSignalHandlers: true,
        registerSignalHandler: (handler) => {
          cleanup = handler;
          return () => {};
        },
      }),
    );
    try {
      await until(() => pool.stats().queued === cap, "externally blocked capacity window");
      expect(pool.stats()).toEqual({ cap, active: cap, queued: cap });
      expect(orch.snapshot().sessions).toHaveLength(cap);
      if (!signal || !cleanup) throw new Error("runner did not install run cancellation");
      expect(getEventListeners(signal, "abort")).toHaveLength(cap);
      const max = getMaxListeners(signal);
      expect(max === 0 || max >= cap).toBe(true);
      await cleanup();
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      const { report, exitCode } = await running;
      expect(exitCode).toBe(1);
      expect(report.finalizeStatus).toBe("aborted");
      expect(report.scenarios).toHaveLength(count);
      expect(provider.provisionedSpecs).toHaveLength(0);
      expect(provider.reaped.size).toBe(0);
      expect(pool.stats()).toEqual({ cap, active: cap, queued: 0 });
    } finally {
      await cleanup?.();
      for (let slot = 0; slot < cap; slot++) pool.release();
      await running;
    }
  });

  it("abortingOneRunDoesNotCancelAnotherRunSharingItsOrchestrator", async () => {
    const { orch, pool, provider } = harness(1);
    const gate = deferred<void>();
    let active = false;
    let cleanup: (() => Promise<void>) | undefined;
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        if (spec.scenarioName === "cancel-active") {
          active = true;
          await gate.promise;
        }
        return completedEnvelope();
      };
    };
    const cancelled = runPlans(
      [...plans("cancel-active"), ...plans("cancel-queued")],
      options(orch, {
        installSignalHandlers: true,
        registerSignalHandler: (handler) => {
          cleanup = handler;
          return () => {};
        },
      }),
    );
    const surviving = runPlans(plans("survivor"), options(orch));
    try {
      await until(() => active, "cancelled run active while survivor waits");
      expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 1 });
      if (!cleanup) throw new Error("no signal handler installed");
      await cleanup();
      gate.resolve();
      expect((await cancelled).report.finalizeStatus).toBe("aborted");
      const survived = await surviving;
      expect(survived.exitCode).toBe(0);
      expect(survived.report.finalizeStatus).toBe("passed");
      expect(provider.provisionedSpecs.map((spec) => spec.scenarioName)).toEqual([
        "cancel-active",
        "survivor",
      ]);
      expect(provider.reaped.size).toBe(2);
      expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
    } finally {
      gate.resolve();
      await Promise.all([cancelled, surviving]);
    }
  });
});
