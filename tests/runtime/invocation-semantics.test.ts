import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseRuntimeEnvelope } from "../../src/contracts/index.js";
import {
  type AnyInteractionAction,
  type BundleModules,
  type CallAddress,
  type LlmUsage,
  type VerbFn,
  createDaemonSession,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import {
  asFactory,
  deferred,
  flush,
  makeExecutor,
  makeManifest,
  makeModules,
  makeUsageExecutor,
  manualScheduler,
} from "./harness.js";

const RUN: CallAddress = { surface: "svc", module: "worker", verb: "run" };

const tmpDirs: string[] = [];
function artifactsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-daemon-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("cleanupFailuresIdentifyTheirPhaseAndResourceWithoutLeakingErrorValues", async () => {
  const secret = "OPAQUECLEANUPVALUE112233";
  const fail = async () => {
    throw new Error(secret);
  };
  const daemon = await createDaemonSession({
    sessionId: "sess-cleanup-identities",
    manifest: makeManifest([{ id: "broken" }]),
    modules: makeModules(
      { broken: makeExecutor("broken", async () => ({}), fail) },
      { surface: "svc", module: "worker", verbs: {} },
    ),
    artifactsDir: artifactsDir(),
    env: { FIXTURE_VALUE: secret },
    launchBrowser: async () => ({ page: {}, close: fail }),
  });
  try {
    const result = await daemon.prepareForCollection();
    expect(result.diagnostics).toEqual([
      {
        code: "attest.session.cleanup-failed",
        severity: "error",
        message: "Executor broken disposal failed: Error: <redacted-secret>",
        detail: { offender: daemon.sessionId, phase: "executor-dispose", executorId: "broken" },
      },
      {
        code: "attest.session.cleanup-failed",
        severity: "error",
        message: "Resource browser close failed: Error: <redacted-secret>",
        detail: { offender: daemon.sessionId, phase: "resource-close", kind: "browser" },
      },
    ]);
  } finally {
    await daemon.dispose();
  }
});

describe("per-session invocations are serialized (C4)", () => {
  it("concurrentInvokesExecuteOneAtATime: the second never starts before the first finishes", async () => {
    const order: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    gates.set("A", deferred());
    gates.set("B", deferred());

    const factory: AnyExecutorFactory = makeExecutor("gate", async (action) => {
      const id = String((action.payload as { id: string }).id);
      order.push(`start:${id}`);
      await gates.get(id)?.promise;
      order.push(`end:${id}`);
      return { id };
    });

    const modules: BundleModules = makeModules(
      { gate: factory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run(ctx, body) {
            const id = String((body as { id: string }).id);
            const outcome = await ctx.dispatch({ executor: "gate", kind: "go", payload: { id } });
            return outcome.raw;
          },
        },
      },
    );

    const daemon = await createDaemonSession({
      sessionId: "sess-serial",
      manifest: makeManifest([{ id: "gate" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const pa = daemon.invoke(RUN, { id: "A" });
    const pb = daemon.invoke(RUN, { id: "B" });

    await flush();
    expect(order).toEqual(["start:A"]);

    gates.get("A")?.resolve();
    await flush();
    expect(order).toEqual(["start:A", "end:A", "start:B"]);

    gates.get("B")?.resolve();
    await Promise.all([pa, pb]);
    expect(order).toEqual(["start:A", "end:A", "start:B", "end:B"]);
  });
});

describe("invocation timeout drains with a hard cap before invalidating (C4)", () => {
  function hangingModules(
    hang: ReturnType<typeof deferred<void>>,
    teardownOrder: string[],
  ): BundleModules {
    const factory: AnyExecutorFactory = makeExecutor(
      "hang",
      async () => {
        await hang.promise;
        return {};
      },
      async () => {
        teardownOrder.push("dispose:hang");
      },
    );
    return makeModules(
      { hang: factory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run(ctx) {
            const outcome = await ctx.dispatch({ executor: "hang", kind: "go", payload: {} });
            return outcome.raw;
          },
        },
      },
    );
  }

  it("undrainedTimeoutCapsMarksInvalidTearsDownAndRejectsReuse: verb never settles", async () => {
    const scheduler = manualScheduler();
    const hang = deferred<void>();
    const teardownOrder: string[] = [];

    const daemon = await createDaemonSession({
      sessionId: "sess-timeout",
      manifest: makeManifest([{ id: "hang" }]),
      modules: hangingModules(hang, teardownOrder),
      artifactsDir: artifactsDir(),
      scheduler,
      perInvocationTimeoutMs: 1000,
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          teardownOrder.push("browser-close");
        },
      }),
    });

    const pending = daemon.invoke(RUN);
    await flush();
    expect(scheduler.pending()).toBe(1);

    scheduler.fireAll();
    await flush();

    // The caller gets its timeout envelope before the drain hard cap fires.
    const envelope = await pending;
    expect(envelope.status).toBe("timeout");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.invocation-timeout");
    expect(scheduler.pending()).toBe(1); // the drain hard-cap, awaiting the orphaned verb
    expect(teardownOrder).toEqual([]);
    expect(daemon.health().status).toBe("ok");

    scheduler.fireAll();

    // Reuse chains after the drain continuation on the queue, so awaiting it
    // also proves the continuation ran to completion.
    let caught: unknown;
    try {
      await daemon.invoke(RUN);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { name: string }).name).toBe("AttestError");
    expect((caught as { diagnostics: { code: string }[] }).diagnostics[0]?.code).toBe(
      "attest.session.invalid",
    );

    expect(daemon.health().status).toBe("invalid");
    expect(teardownOrder).toEqual(["dispose:hang", "browser-close"]);
  });

  it("timeoutThatDrainsWithinCapLeavesSessionValidAndServing: verb settles after the budget", async () => {
    const scheduler = manualScheduler();
    const hang = deferred<void>();
    const teardownOrder: string[] = [];

    const daemon = await createDaemonSession({
      sessionId: "sess-recoverable-timeout",
      manifest: makeManifest([{ id: "hang" }]),
      modules: hangingModules(hang, teardownOrder),
      artifactsDir: artifactsDir(),
      scheduler,
      perInvocationTimeoutMs: 1000,
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          teardownOrder.push("browser-close");
        },
      }),
    });

    const pending = daemon.invoke(RUN);
    await flush();
    scheduler.fireAll();
    await flush();
    expect(scheduler.pending()).toBe(1);

    hang.resolve();
    const envelope = await pending;

    expect(envelope.status).toBe("timeout");
    expect(daemon.health().status).toBe("ok");
    expect(teardownOrder).toEqual([]);

    hang.resolve(); // already resolved; second invoke's verb returns immediately
    const next = await daemon.invoke(RUN);
    expect(next.status).toBe("completed");

    await daemon.dispose();
  });
});

describe("executor disposal is reverse registration order before resources close", () => {
  function twoExecutorModules(order: string[]): BundleModules {
    const mk = (id: string): AnyExecutorFactory =>
      makeExecutor(
        id,
        async () => ({}),
        async () => {
          order.push(`dispose:${id}`);
        },
      );
    return {
      executorFactories: new Map([
        ["a", mk("a")],
        ["b", mk("b")],
      ]),
      driverModules: [],
    };
  }

  it("disposesExecutorsInReverseThenClosesResources: happy path", async () => {
    const order: string[] = [];
    const daemon = await createDaemonSession({
      sessionId: "sess-dispose",
      manifest: makeManifest([{ id: "a" }, { id: "b" }]),
      modules: twoExecutorModules(order),
      artifactsDir: artifactsDir(),
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          order.push("browser-close");
        },
      }),
    });

    await daemon.dispose();
    expect(order).toEqual(["dispose:b", "dispose:a", "browser-close"]);
  });

  it("disposeWaitsForInFlightInvocationBeforeTearingDownResources: dispose chains on the queue (finding .3)", async () => {
    const order: string[] = [];
    const gate = deferred<void>();
    const factory: AnyExecutorFactory = makeExecutor(
      "work",
      async () => {
        order.push("verb-start");
        await gate.promise;
        order.push("verb-end");
        return {};
      },
      async () => {
        order.push("executor-dispose");
      },
    );
    const modules: BundleModules = makeModules(
      { work: factory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run(ctx) {
            const outcome = await ctx.dispatch({ executor: "work", kind: "go", payload: {} });
            return outcome.raw;
          },
        },
      },
    );

    const daemon = await createDaemonSession({
      sessionId: "sess-dispose-inflight",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          order.push("browser-close");
        },
      }),
    });

    const pending = daemon.invoke(RUN);
    await flush();
    expect(order).toEqual(["verb-start"]);

    const disposing = daemon.dispose();
    await flush();
    expect(order).toEqual(["verb-start"]);

    gate.resolve();
    await disposing;
    await pending;
    expect(order).toEqual(["verb-start", "verb-end", "executor-dispose", "browser-close"]);
  });

  it("concurrentDisposeAllCallersAwaitTheSameTeardown: a second dispose never resolves before unwind completes (finding .2)", async () => {
    const order: string[] = [];
    const disposeGate = deferred<void>();
    const factory: AnyExecutorFactory = makeExecutor(
      "slow",
      async () => ({}),
      async () => {
        order.push("executor-dispose-start");
        await disposeGate.promise;
        order.push("executor-dispose-end");
      },
    );
    const modules: BundleModules = makeModules(
      { slow: factory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-concurrent-dispose",
      manifest: makeManifest([{ id: "slow" }]),
      modules,
      artifactsDir: artifactsDir(),
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          order.push("browser-close");
        },
      }),
    });

    const first = daemon.dispose();
    const second = daemon.dispose();
    let secondResolved = false;
    void second.then(() => {
      secondResolved = true;
    });

    await flush();
    expect(order).toEqual(["executor-dispose-start"]);
    expect(secondResolved).toBe(false);

    disposeGate.resolve();
    await Promise.all([first, second]);
    expect(secondResolved).toBe(true);
    expect(order).toEqual(["executor-dispose-start", "executor-dispose-end", "browser-close"]);
  });

  it("disposeHardCapTearsDownWhenAWedgedVerbNeverDrains: dispose's own drain cap is the binding backstop", async () => {
    // The invocation timeout never fires here, so firing only the dispose cap
    // (fireLast) makes it the sole backstop under test.
    const scheduler = manualScheduler();
    const hang = deferred<void>();
    const teardownOrder: string[] = [];
    const factory: AnyExecutorFactory = makeExecutor(
      "hang",
      async () => {
        await hang.promise;
        return {};
      },
      async () => {
        teardownOrder.push("dispose:hang");
      },
    );
    const modules: BundleModules = makeModules(
      { hang: factory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run(ctx) {
            const outcome = await ctx.dispatch({ executor: "hang", kind: "go", payload: {} });
            return outcome.raw;
          },
        },
      },
    );

    const daemon = await createDaemonSession({
      sessionId: "sess-dispose-wedged",
      manifest: makeManifest([{ id: "hang" }]),
      modules,
      artifactsDir: artifactsDir(),
      scheduler,
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          teardownOrder.push("browser-close");
        },
      }),
    });

    const pending = daemon.invoke(RUN);
    // The wedged verb never settles or rejects; keep vitest from flagging the
    // dangling promise once teardown abandons it.
    void pending.catch(() => undefined);
    await flush();
    expect(scheduler.pending()).toBe(1);

    const disposing = daemon.dispose();
    await flush();
    expect(scheduler.pending()).toBe(2); // per-invocation timeout + dispose drain cap
    expect(teardownOrder).toEqual([]);

    scheduler.fireLast();
    await disposing;

    expect(teardownOrder).toEqual(["dispose:hang", "browser-close"]);
    expect(daemon.health().status).toBe("invalid");
  });

  it("invokeAfterDisposeIsRejectedAgainstTornDownSession: disposed sessions are not reusable (finding .2)", async () => {
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-disposed",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    await daemon.dispose();
    expect(daemon.health().status).toBe("invalid");

    let caught: unknown;
    try {
      await daemon.invoke(RUN);
    } catch (e) {
      caught = e;
    }
    expect((caught as { name: string }).name).toBe("AttestError");
    expect((caught as { diagnostics: { code: string }[] }).diagnostics[0]?.code).toBe(
      "attest.session.disposed",
    );
  });

  it("unwindsCreatedExecutorsWhenAFactoryThrowsMidBoot: failure path", async () => {
    const order: string[] = [];
    const factoryA: AnyExecutorFactory = makeExecutor(
      "a",
      async () => ({}),
      async () => {
        order.push("dispose:a");
      },
    );
    const factoryB: AnyExecutorFactory = asFactory(() => {
      throw new Error("factory b boom");
    });

    let caught: unknown;
    try {
      await createDaemonSession({
        sessionId: "sess-boot-fail",
        manifest: makeManifest([{ id: "a" }, { id: "b" }]),
        modules: {
          executorFactories: new Map([
            ["a", factoryA],
            ["b", factoryB],
          ]),
          driverModules: [],
        },
        artifactsDir: artifactsDir(),
        launchBrowser: async () => ({
          page: {},
          close: async () => {
            order.push("browser-close");
          },
        }),
      });
    } catch (e) {
      caught = e;
    }

    expect((caught as Error).message).toMatch(/factory b boom/);
    expect(order).toEqual(["dispose:a", "browser-close"]);
  });
});

describe("bundle-completeness boot guards (finding .5 / .6)", () => {
  it("missingExecutorFactoryFailsBoot: bundle declares an executor with no factory", async () => {
    let caught: unknown;
    try {
      await createDaemonSession({
        sessionId: "sess-missing-factory",
        manifest: makeManifest([{ id: "ghost" }]),
        modules: { executorFactories: new Map(), driverModules: [] },
        artifactsDir: artifactsDir(),
      });
    } catch (e) {
      caught = e;
    }
    expect((caught as { name: string }).name).toBe("AttestError");
    expect((caught as { diagnostics: { code: string }[] }).diagnostics[0]?.code).toBe(
      "attest.runtime.missing-executor-factory",
    );
  });

  it("executorIdMismatchFailsBoot: a factory builds an instance with the wrong id", async () => {
    let caught: unknown;
    try {
      await createDaemonSession({
        sessionId: "sess-id-mismatch",
        manifest: makeManifest([{ id: "a" }]),
        modules: {
          executorFactories: new Map([["a", makeExecutor("b", async () => ({}))]]),
          driverModules: [],
        },
        artifactsDir: artifactsDir(),
      });
    } catch (e) {
      caught = e;
    }
    expect((caught as { name: string }).name).toBe("AttestError");
    const diag = (caught as { diagnostics: { code: string; detail?: { produced?: string } }[] })
      .diagnostics[0];
    expect(diag?.code).toBe("attest.runtime.executor-id-mismatch");
    expect(diag?.detail?.produced).toBe("b");
  });

  it("disposesWrongIdInstanceOnBootFailure: an id-mismatched instance owning a disposable is still torn down (finding .5)", async () => {
    const order: string[] = [];
    let caught: unknown;
    try {
      await createDaemonSession({
        sessionId: "sess-id-mismatch-dispose",
        // The id check fires after the instance is created, so unwind must still
        // dispose it.
        manifest: makeManifest([{ id: "a" }]),
        modules: {
          executorFactories: new Map([
            [
              "a",
              makeExecutor(
                "b",
                async () => ({}),
                async () => {
                  order.push("dispose:b");
                },
              ),
            ],
          ]),
          driverModules: [],
        },
        artifactsDir: artifactsDir(),
      });
    } catch (e) {
      caught = e;
    }
    expect((caught as { diagnostics: { code: string }[] }).diagnostics[0]?.code).toBe(
      "attest.runtime.executor-id-mismatch",
    );
    expect(order).toEqual(["dispose:b"]);
  });
});

describe("invocation failure column: verb-throw, non-JSON, unknown-verb (findings .7 / .8 / .9)", () => {
  it("verbThrowFailsEnvelopeButKeepsSessionValid: a throw is NOT an invalidating timeout", async () => {
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            throw new Error("driver boom");
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-throw",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.verb-threw");
    expect(daemon.health().status).toBe("ok");
    const next = await daemon.invoke(RUN);
    expect(next.status).toBe("failed");

    await daemon.dispose();
  });

  it("nonJsonResultFailsEnvelopeWithPath: a verb return value that cannot transport", async () => {
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            // BigInt cannot round-trip through JSON — a driver contract violation.
            return { big: BigInt(1) };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-nonjson",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    const diag = envelope.diagnostics[0] as { code: string; detail?: { path?: string } };
    expect(diag.code).toBe("attest.runtime.non-json-result");
    expect(diag.detail?.path).toBe("$.big");
    expect(daemon.health().status).toBe("ok");

    await daemon.dispose();
  });

  it("forbiddenResultKeyFailsEnvelopeGracefullyNotCrash: a `constructor` data key is a failed envelope, not an uncaught throw", async () => {
    // `constructor` is legal JSON, so findJsonViolation does not flag it; the
    // envelope's forbidden-key sweep throws inside buildEnvelope instead.
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            // JSON.parse makes `constructor` an own enumerable key, as a driver
            // reading an untrusted response would.
            return { fields: JSON.parse('{"constructor":"hi","name":"ok"}') };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-forbidden-key",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    const diag = envelope.diagnostics[0] as { code: string; detail?: { path?: string } };
    expect(diag.code).toBe("attest.runtime.forbidden-result-key");
    expect(diag.detail?.path).toBe("$.fields.constructor");
    expect(daemon.health().status).toBe("ok");
    const next = await daemon.invoke(RUN);
    expect(next.status).toBe("failed");

    await daemon.dispose();
  });

  it("cyclicDispatchedDiagnosticDetailFailsGracefullyNotCrash: a self-referential detail does not reject invoke()", async () => {
    // buildEnvelope deep-redacts each dispatched diagnostic's detail, so a
    // self-referential one must not overflow the stack there.
    const cyclicFactory: AnyExecutorFactory = asFactory((_config, _resources) => ({
      id: "cyc",
      async execute() {
        const detail: Record<string, unknown> = { note: "loop" };
        detail.self = detail;
        return {
          status: "completed",
          raw: { ok: true },
          diagnostics: [
            { severity: "warning", code: "attest.custom.cyclic", message: "cyclic detail", detail },
          ],
        } as never;
      },
    }));
    const modules: BundleModules = makeModules(
      { cyc: cyclicFactory },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run(ctx) {
            const outcome = await ctx.dispatch({ executor: "cyc", kind: "exec", payload: {} });
            return outcome.raw;
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-cyclic-diag",
      manifest: makeManifest([{ id: "cyc" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("completed");
    const diag = envelope.diagnostics.find((d) => d.code === "attest.custom.cyclic");
    expect(diag).toBeDefined();
    const detail = z
      .object({ note: z.literal("loop"), self: z.string() })
      .strict()
      .parse(diag?.detail);
    expect(detail.self).toContain("circular reference");
    expect(daemon.health().status).toBe("ok");
    const next = await daemon.invoke(RUN);
    expect(next.status).toBe("completed");

    await daemon.dispose();
  });

  it("unknownVerbFailsEnvelopeButKeepsSessionValid: a bad address must not invalidate", async () => {
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-unknown-verb",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
    });

    const envelope = await daemon.invoke({ surface: "svc", module: "worker", verb: "nope" });
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.unknown-verb");
    expect(daemon.health().status).toBe("ok");
    const next = await daemon.invoke(RUN);
    expect(next.status).toBe("completed");

    await daemon.dispose();
  });
});

describe("a browser launch failure rejects daemon boot (ADR-002 amendment)", () => {
  it("throwingLaunchBrowserRejectsBootWithTheLaunchErrorAndYieldsNoSession", async () => {
    // The browser resource is created eagerly at boot (ADR-002), so a Chromium
    // that cannot start must reject createDaemonSession rather than serve a stub.
    const modules: BundleModules = makeModules(
      { work: makeExecutor("work", async () => ({})) },
      {
        surface: "svc",
        module: "worker",
        verbs: {
          async run() {
            return { ok: true };
          },
        },
      },
    );

    const boot = createDaemonSession({
      sessionId: "sess-browser-launch-fails",
      manifest: makeManifest([{ id: "work" }]),
      modules,
      artifactsDir: artifactsDir(),
      launchBrowser: async () => {
        // The exact text must survive to the caller: it is the only clue the
        // provisioning diagnostic can carry.
        throw new Error("spawn /usr/bin/chromium EACCES");
      },
    });

    const failure = await boot.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("spawn /usr/bin/chromium EACCES");
  });
});

const SPEND: LlmUsage = {
  promptTokens: 900,
  completionTokens: 120,
  reasoningTokens: 0,
  cachedInputTokens: 300,
  inferenceTimeMs: 2_400,
  model: "anthropic/claude-sonnet-5",
};

describe("the envelope carries what the invocation spent on the model", () => {
  const webAction = (kind: string) =>
    ({ executor: "web", kind, payload: {} }) as unknown as AnyInteractionAction;

  const twoDispatches: Record<string, VerbFn> = {
    async run(ctx) {
      await ctx.dispatch(webAction("act"));
      await ctx.dispatch(webAction("extract"));
      return { indifferent: true };
    },
  };

  function usageModules(records: LlmUsage[][], verbs?: Record<string, VerbFn>): BundleModules {
    return makeModules(
      { web: makeUsageExecutor("web", records) },
      {
        surface: "svc",
        module: "worker",
        verbs: verbs ?? twoDispatches,
      },
    );
  }

  it("aggregatesEveryDispatchedActionsSpendOntoOneEnvelope", async () => {
    const second: LlmUsage = { ...SPEND, promptTokens: 40, cachedInputTokens: 0 };
    const daemon = await createDaemonSession({
      sessionId: "sess-usage",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND], [second]]),
      artifactsDir: artifactsDir(),
    });
    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("completed");
    expect(parseRuntimeEnvelope(JSON.parse(JSON.stringify(envelope))).llm).toEqual([SPEND, second]);
    await daemon.dispose();
  });

  it("billsEachInvocationSEPARATELY: a session's second envelope carries only its own spend", async () => {
    // The usage sink is invocation-scoped. Hoisting it to session scope fails
    // silently: a persona running N verbs at one LLM call each would be billed
    // N(N+1)/2.
    const second: LlmUsage = { ...SPEND, promptTokens: 40, cachedInputTokens: 0 };
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-per-invocation",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND], [second]], {
        async run(ctx) {
          await ctx.dispatch(webAction("act"));
          return { ok: true };
        },
      }),
      artifactsDir: artifactsDir(),
    });
    const first = await daemon.invoke(RUN);
    const next = await daemon.invoke(RUN);
    expect(first.status).toBe("completed");
    expect(next.status).toBe("completed");
    expect(first.llm).toEqual([SPEND]);
    expect(next.llm).toEqual([second]);
    await daemon.dispose();
  });

  it("statesAnEmptyBillRatherThanOmittingIt: a verb that reaches no model still parses as zero spend", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-none",
      manifest: makeManifest([{ id: "work" }]),
      modules: makeModules(
        { work: makeExecutor("work", async () => ({})) },
        {
          surface: "svc",
          module: "worker",
          verbs: {
            async run() {
              return { ok: true };
            },
          },
        },
      ),
      artifactsDir: artifactsDir(),
    });
    const envelope = await daemon.invoke(RUN);
    expect(envelope.llm).toEqual([]);
    await daemon.dispose();
  });

  it("billsAVerbThatThrewAfterSpending: the tokens are gone whether or not the verb finished", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-throw",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND]], {
        async run(ctx) {
          await ctx.dispatch(webAction("act"));
          throw new Error("driver boom after the model answered");
        },
      }),
      artifactsDir: artifactsDir(),
    });
    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.verb-threw");
    expect(envelope.llm).toEqual([SPEND]);
    await daemon.dispose();
  });

  it("billsAVerbWhoseResultCannotTransport: a non-JSON return value does not erase the spend", async () => {
    // The tokens are spent by the dispatch, whatever the verb returns afterwards.
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-nonjson",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND]], {
        async run(ctx) {
          await ctx.dispatch(webAction("act"));
          return { big: BigInt(1) };
        },
      }),
      artifactsDir: artifactsDir(),
    });
    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.non-json-result");
    expect(envelope.llm).toEqual([SPEND]);
    await daemon.dispose();
  });

  it("billsAVerbWhoseResultCarriesAForbiddenKey: a rejected payload does not erase the spend", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-forbidden-key",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND]], {
        async run(ctx) {
          await ctx.dispatch(webAction("extract"));
          return { fields: JSON.parse('{"constructor":"hi","name":"ok"}') };
        },
      }),
      artifactsDir: artifactsDir(),
    });
    const envelope = await daemon.invoke(RUN);
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.forbidden-result-key");
    expect(envelope.llm).toEqual([SPEND]);
    await daemon.dispose();
  });

  it("billsAWedgedVerbTooOnTheTimeoutEnvelope", async () => {
    const gate = deferred<void>();
    const scheduler = manualScheduler();
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-timeout",
      manifest: makeManifest([{ id: "web" }]),
      modules: usageModules([[SPEND]], {
        async run(ctx) {
          await ctx.dispatch(webAction("act"));
          await gate.promise;
          return { ok: true };
        },
      }),
      artifactsDir: artifactsDir(),
      scheduler,
      // Nominal: the timer runs on `manualScheduler()`, so only
      // `scheduler.fireAll()` fires the timeout.
      perInvocationTimeoutMs: 1_000,
    });
    const pending = daemon.invoke(RUN);
    await flush();
    scheduler.fireAll();
    const envelope = await pending;
    expect(envelope.status).toBe("timeout");
    expect(envelope.llm).toEqual([SPEND]);
    gate.resolve();
    await daemon.dispose();
  });
});
