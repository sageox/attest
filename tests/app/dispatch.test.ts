import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ExecutorInstances,
  createLlmUsageSink,
  createSubActionSink,
  createVerbContext,
} from "../../src/app/index.js";
import { diagnosticSchema } from "../../src/contracts/index.js";
// Not a package root export: ADR-002 keeps `resources.require()` the only public surface.
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createScreenExecutor, screenExecutor } from "../../src/executors/screen.js";
import {
  type AnyInteractionAction,
  AttestError,
  type ExecutorContext,
  type ExecutorOutcome,
  type InteractionExecutor,
  type LlmUsage,
  type RawOf,
} from "../../src/index.js";
import { createBrowserResource } from "../../src/runtime/resources.js";
import {
  FAKE_FAILING_TEXT,
  FAKE_TIMEOUT_TEXT,
  type FakeAction,
  createFakeExecutor,
  fakeExecutor,
} from "../helpers/fake-executor.js";

const ctx: ExecutorContext = { signal: new AbortController().signal };

async function fakeInstance(): Promise<InteractionExecutor<FakeAction>> {
  return createFakeExecutor(
    { prefix: "p:" },
    createFixedSessionResources({ subprocess: { kind: "subprocess" } }),
  );
}

describe("ctx.dispatch routing", () => {
  it("routes an action to the executor instance registered under its static id", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });

    const echo = await verbCtx.dispatch(fakeExecutor.actions.echo("hi"));
    expect(echo).toEqual({ status: "completed", raw: { echoed: "p:hi" } });
    const add = await verbCtx.dispatch(fakeExecutor.actions.add(2, 3));
    expect(add).toEqual({ status: "completed", raw: { sum: 5 } });
  });

  it("records each successful dispatch on the timeline (no wall clock)", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });
    await verbCtx.dispatch(fakeExecutor.actions.echo("hi"));
    expect(verbCtx.timeline.entries()).toEqual([
      { event: "dispatch", executor: "fake", kind: "echo", status: "completed" },
    ]);
  });

  it("timelineEntriesAreImmutableOnceWritten: mutating the source event or a returned entry cannot rewrite history", async () => {
    const { createTimeline } = await import("../../src/app/index.js");
    const timeline = createTimeline();
    const event: Record<string, unknown> = { event: "custom", note: "original" };
    timeline.write(event as never);
    event.note = "mutated-after-write";
    const first = timeline.entries();
    expect(first[0]).toEqual({ event: "custom", note: "original" });
    (first[0] as Record<string, unknown>).note = "mutated-returned-entry";
    expect(timeline.entries()[0]).toEqual({ event: "custom", note: "original" });
  });

  it("returns an executor 'failed' outcome VERBATIM and records its real status", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });
    const outcome = await verbCtx.dispatch(fakeExecutor.actions.echo(FAKE_FAILING_TEXT));
    expect(outcome).toEqual({
      status: "failed",
      raw: { echoed: "" },
      diagnostics: [
        {
          severity: "error",
          code: "attest.fake.echo-failed",
          message: "fake executor was asked to fail",
        },
      ],
    });
    expect(verbCtx.timeline.entries()).toEqual([
      { event: "dispatch", executor: "fake", kind: "echo", status: "failed" },
    ]);
  });

  it("returns an executor 'timeout' outcome VERBATIM and records its real status", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });
    const outcome = await verbCtx.dispatch(fakeExecutor.actions.echo(FAKE_TIMEOUT_TEXT));
    expect(outcome).toEqual({ status: "timeout", raw: { echoed: "" } });
    expect(verbCtx.timeline.entries()).toEqual([
      { event: "dispatch", executor: "fake", kind: "echo", status: "timeout" },
    ]);
  });

  it("fails an unregistered executor id BEFORE any interaction runs", async () => {
    const calls: string[] = [];
    const recorder: InteractionExecutor<FakeAction> = {
      id: "fake",
      async execute(action, c) {
        calls.push(action.kind);
        return (await (await fakeInstance()).execute(action, c)) as never;
      },
    };
    const executors: ExecutorInstances = new Map([["fake", recorder]]);
    const verbCtx = createVerbContext({ executors, ctx });

    const ghost: AnyInteractionAction = { executor: "ghost", kind: "noop", payload: {} };
    try {
      await verbCtx.dispatch(ghost);
      throw new Error("expected dispatch to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      const diag = diagnosticSchema.parse((err as AttestError).diagnostics[0]);
      expect(diag.code).toBe("attest.dispatch.unknown-executor");
      expect(diag.detail?.offender).toBe("ghost");
    }
    expect(calls).toEqual([]);
    expect(verbCtx.timeline.entries()).toEqual([]);
  });
});

describe("ctx.session — read-only session facts", () => {
  it("carriesTheBaseUrlTheDaemonSeeds", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({
      executors,
      ctx,
      sessionInfo: { baseUrl: "http://192-168-0-17.sslip.io:3000" },
    });
    expect(verbCtx.session.baseUrl).toBe("http://192-168-0-17.sslip.io:3000");
  });

  it("isAlwaysPresentWithFieldsAbsentWhenNothingWasDeclared", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });
    expect(verbCtx.session).toEqual({});
    expect(verbCtx.session.baseUrl).toBeUndefined();
  });
});

describe("sub-action timeline composition", () => {
  it("recordsOneRowPerDispatchWithRouterOwnedFacts: seq, status, measured duration, fallback label", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    let t = 1_000;
    const tick = (): number => {
      t += 25;
      return t;
    };
    const sink = createSubActionSink(tick);
    const verbCtx = createVerbContext({ executors, ctx, subActions: sink });

    await verbCtx.dispatch(fakeExecutor.actions.echo("hi"));
    await verbCtx.dispatch(fakeExecutor.actions.echo(FAKE_FAILING_TEXT));

    const rows = sink.collected();
    // The fake executor contributes no SubActionDetail, so the label falls back to
    // `<executor> <kind>` and the LLM block stays null.
    expect(rows.map((r) => ({ seq: r.seq, status: r.status, label: r.label, llm: r.llm }))).toEqual(
      [
        { seq: 1, status: "completed", label: "fake echo", llm: null },
        { seq: 2, status: "failed", label: "fake echo", llm: null },
      ],
    );
    expect(rows.map((r) => r.durationMs)).toEqual([25, 25]);
    expect(rows[0]?.evidence).toEqual([]);
  });

  it("numbersRowsByDispatchOrderNotCompletionOrder: concurrent actions settle reversed", async () => {
    const gate: { resolveFirst?: () => void; resolveSecond?: () => void } = {};
    const deferred: InteractionExecutor<FakeAction> = {
      id: "fake",
      async execute(action) {
        const text = (action.payload as { text?: string }).text;
        await new Promise<void>((resolve) => {
          if (text === "first") gate.resolveFirst = resolve;
          else gate.resolveSecond = resolve;
        });
        return { status: "completed", raw: { echoed: String(text) } } as never;
      },
    };
    const sink = createSubActionSink();
    const verbCtx = createVerbContext({
      executors: new Map([["fake", deferred]]) as ExecutorInstances,
      ctx,
      subActions: sink,
    });

    const first = verbCtx.dispatch(fakeExecutor.actions.echo("first"));
    const second = verbCtx.dispatch(fakeExecutor.actions.echo("second"));
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolveSecond?.();
    await second;
    gate.resolveFirst?.();
    await first;

    expect(sink.collected().map((r) => r.seq)).toEqual([1, 2]);
    expect(sink.collected().every((r) => r.status === "completed")).toBe(true);
  });

  it("keepsARowForAnActionStillInFlight: the wedged dispatch is what a timeout must show", async () => {
    const sink = createSubActionSink();
    const wedged: InteractionExecutor<FakeAction> = {
      id: "fake",
      execute: () => new Promise(() => {}) as never,
    };
    const verbCtx = createVerbContext({
      executors: new Map([["fake", wedged]]) as ExecutorInstances,
      ctx,
      subActions: sink,
    });

    void verbCtx.dispatch(fakeExecutor.actions.echo("never settles"));
    await new Promise((resolve) => setImmediate(resolve));

    const rows = sink.collected();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("timeout");
    expect(rows[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("settlesTheRowOfAnExecutorThatTHREW: the action that blew up is not the one omitted", async () => {
    const sink = createSubActionSink();
    const thrower: InteractionExecutor<FakeAction> = {
      id: "fake",
      execute: () => Promise.reject(new Error("executor exploded")),
    };
    const verbCtx = createVerbContext({
      executors: new Map([["fake", thrower]]) as ExecutorInstances,
      ctx,
      subActions: sink,
    });

    await expect(verbCtx.dispatch(fakeExecutor.actions.echo("boom"))).rejects.toThrow(
      "executor exploded",
    );
    const rows = sink.collected();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.failureMessage).toBe("executor exploded");
  });

  it("reservesTheAuthoredLabelSoAnInFlightRowIsRecognizable", async () => {
    const sink = createSubActionSink();
    const wedged: InteractionExecutor<AnyInteractionAction> = {
      id: "web",
      execute: () => new Promise(() => {}) as never,
    };
    const verbCtx = createVerbContext({
      executors: new Map([["web", wedged]]) as ExecutorInstances,
      ctx,
      subActions: sink,
    });

    void verbCtx.dispatch({
      executor: "web",
      kind: "goto",
      payload: { path: "https://app.example/", label: "Open the app" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sink.collected()[0]?.label).toBe("Open the app");
  });

  it("neverShowsAScreenCapturesCustomLabelOnItsInFlightRow", async () => {
    const artifactsDir = mkdtempSync(join(tmpdir(), "attest-dispatch-screen-"));
    try {
      const { resource } = await createBrowserResource(
        async () => ({
          page: { renderHtml: () => new Promise<Uint8Array>(() => undefined) },
          close: async () => undefined,
        }),
        { artifactsDir },
      );
      const screen = await createScreenExecutor(
        {},
        createFixedSessionResources({ browser: resource }),
      );
      const sink = createSubActionSink();
      const verbCtx = createVerbContext({
        executors: new Map([["screen", screen]]) as ExecutorInstances,
        ctx,
        subActions: sink,
      });
      void verbCtx.dispatch(
        screenExecutor.actions.capture({
          surface: "email",
          subject: "Your code",
          html: "<p>x</p>",
          label: "Your code 832491",
        }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      const [row] = sink.collected();
      expect(row?.status).toBe("timeout");
      expect(row?.label).toBe("screen capture");
    } finally {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it("aVerbThatWiresNoSinkStillDispatchesNormally", async () => {
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx });
    const echo = await verbCtx.dispatch(fakeExecutor.actions.echo("hi"));
    expect(echo.status).toBe("completed");
  });
});

describe("LLM usage composition", () => {
  const USAGE = {
    promptTokens: 120,
    completionTokens: 30,
    reasoningTokens: 0,
    cachedInputTokens: 20,
    inferenceTimeMs: 900,
    model: "anthropic/claude-sonnet-5",
  } as const;

  function spendingExecutor(records: LlmUsage[][]): InteractionExecutor<AnyInteractionAction> {
    let call = 0;
    return {
      id: "fake",
      async execute<A extends AnyInteractionAction>(): Promise<ExecutorOutcome<RawOf<A>>> {
        const llm = records[Math.min(call++, records.length - 1)] ?? [];
        return { status: "completed", raw: {}, llm } as ExecutorOutcome<RawOf<A>>;
      },
    };
  }

  it("collectsEveryDispatchedActionsSpendWithoutTheVerbCopyingIt", async () => {
    const sink = createLlmUsageSink();
    const executors: ExecutorInstances = new Map([
      ["fake", spendingExecutor([[USAGE], [{ ...USAGE, promptTokens: 5 }]])],
    ]);
    const verbCtx = createVerbContext({ executors, ctx, llm: sink });

    await verbCtx.dispatch(fakeExecutor.actions.echo("one"));
    await verbCtx.dispatch(fakeExecutor.actions.echo("two"));

    expect(sink.collected()).toEqual([USAGE, { ...USAGE, promptTokens: 5 }]);
  });

  it("collectsNothingFromAnExecutorThatReportsNoSpend", async () => {
    const sink = createLlmUsageSink();
    const executors: ExecutorInstances = new Map([["fake", await fakeInstance()]]);
    const verbCtx = createVerbContext({ executors, ctx, llm: sink });
    await verbCtx.dispatch(fakeExecutor.actions.echo("hi"));
    expect(sink.collected()).toEqual([]);
  });

  it("handsOutASnapshot: a caller mutating the collected list cannot rewrite the bill", async () => {
    const sink = createLlmUsageSink();
    sink.add([USAGE]);
    sink.collected().push({ ...USAGE, promptTokens: 9_999 });
    expect(sink.collected()).toEqual([USAGE]);
  });
});
