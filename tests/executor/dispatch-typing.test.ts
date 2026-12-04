import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type WebClickAction,
  type WebClickRaw,
  type WebFillAction,
  type WebFillOptions,
  type WebFillRaw,
  type WebURLPattern,
  type WebWaitForURLAction,
  type WebWaitForURLRaw,
  webExecutor,
} from "../../src/index.js";
import type {
  AnyInteractionAction,
  ExecutorOutcome,
  ExecutorOutcomeFor,
  InteractionAction,
  InteractionExecutor,
  RawOf,
} from "../../src/index.js";
import type { FakeAction, FakeAddAction, FakeEchoAction } from "../helpers/fake-executor.js";
import { fakeExecutor } from "../helpers/fake-executor.js";

// The `@ts-expect-error` lines are the assertions: `pnpm typecheck` fails if
// inference widens and mixed action families start to compile. Probes that
// dereference declare-only values live in never-invoked closures, since
// running them would throw.

declare function dispatch<A extends AnyInteractionAction>(
  action: A,
): Promise<ExecutorOutcomeFor<A>>;

declare const executor: InteractionExecutor<FakeAction>;
declare const ctx: { signal: AbortSignal };

type ForeignAction = InteractionAction<"other", "echo", { text: string }, { echoed: string }>;
declare const foreign: ForeignAction;

describe("dispatch typing", () => {
  it("infers each action family's raw result from its constructor", () => {
    expectTypeOf(fakeExecutor.actions.echo("hi")).toEqualTypeOf<FakeEchoAction>();
    expectTypeOf(fakeExecutor.actions.add(1, 2)).toEqualTypeOf<FakeAddAction>();
    expectTypeOf<RawOf<FakeEchoAction>>().toEqualTypeOf<{ echoed: string }>();
    expectTypeOf<RawOf<FakeAddAction>>().toEqualTypeOf<{ sum: number }>();
  });

  it("carries the raw type through dispatch and executor.execute", () => {
    const probe = () => {
      expectTypeOf(dispatch(fakeExecutor.actions.echo("hi"))).resolves.toEqualTypeOf<
        ExecutorOutcome<{ echoed: string }>
      >();
      expectTypeOf(dispatch(fakeExecutor.actions.add(1, 2))).resolves.toEqualTypeOf<
        ExecutorOutcome<{ sum: number }>
      >();
      expectTypeOf(executor.execute(fakeExecutor.actions.add(1, 2), ctx)).resolves.toEqualTypeOf<
        ExecutorOutcome<{ sum: number }>
      >();
    };
    expect(probe).toBeTypeOf("function");
  });

  it("rejects mixing outcome types across action families at compile time", () => {
    const probe = async () => {
      const echoOutcome = await dispatch(fakeExecutor.actions.echo("hi"));
      const addOutcome = await dispatch(fakeExecutor.actions.add(1, 2));
      // @ts-expect-error an add outcome is not an echo outcome — raw shapes differ
      const misfiled: ExecutorOutcome<{ echoed: string }> = addOutcome;
      // @ts-expect-error an echo raw has no sum
      const sum: number = echoOutcome.raw.sum;
      return [misfiled, sum];
    };
    expect(probe).toBeTypeOf("function");
  });

  it("rejects malformed construction and foreign actions at compile time", () => {
    // Constructors are pure data builders, so calling them here is safe.
    // @ts-expect-error payload is built BY the constructor — wrong arg type rejected
    fakeExecutor.actions.echo(42);
    // @ts-expect-error add requires both operands
    fakeExecutor.actions.add(1);
    const probe = () => {
      // @ts-expect-error a "fake"-typed executor cannot execute an "other" action
      return executor.execute(foreign, ctx);
    };
    expect(probe).toBeTypeOf("function");
  });
});

describe("native web dispatch typing", () => {
  it("preserves SDK and portable wire result inference", () => {
    expectTypeOf(webExecutor.actions.click("#save")).toEqualTypeOf<WebClickAction>();
    expectTypeOf(webExecutor.actions.fill("#name", "")).toEqualTypeOf<WebFillAction>();
    const options: WebFillOptions = { verifyValue: false, timeoutMs: 1000, label: "Fill" };
    expectTypeOf(webExecutor.actions.fill("#name", "", options)).toEqualTypeOf<WebFillAction>();
    const probe = () => {
      const wire: WebFillAction = {
        executor: "web",
        kind: "fill",
        payload: { selector: "#name", value: "", timeoutMs: null, label: null },
      };
      expectTypeOf(dispatch(wire)).resolves.toEqualTypeOf<ExecutorOutcome<WebFillRaw>>();
      expectTypeOf(dispatch(webExecutor.actions.click("#save"))).resolves.toEqualTypeOf<
        ExecutorOutcome<WebClickRaw>
      >();
      // @ts-expect-error fill never coerces non-string input
      webExecutor.actions.fill("#name", 3);
      // @ts-expect-error verification accepts booleans only
      webExecutor.actions.fill("#name", "", { verifyValue: "false" });
      // @ts-expect-error verification is a fill-only option
      webExecutor.actions.click("#name", { verifyValue: false });
    };
    expect(probe).toBeTypeOf("function");
  });
});

describe("native URL wait dispatch typing", () => {
  it("preserves public constructor and transported action result inference", () => {
    const pattern: WebURLPattern = { source: "^https://app[.]example/team/", flags: "i" };
    expectTypeOf(webExecutor.actions.waitForURL(pattern)).toEqualTypeOf<WebWaitForURLAction>();
    expectTypeOf(
      webExecutor.actions.waitForURL("https://app.example/team/team_123"),
    ).toEqualTypeOf<WebWaitForURLAction>();
    expectTypeOf<RawOf<WebWaitForURLAction>>().toEqualTypeOf<WebWaitForURLRaw>();
    const probe = async () => {
      const wire: WebWaitForURLAction = {
        executor: "web",
        kind: "waitForURL",
        payload: {
          url: "https://app.example/team/team_123",
          pattern: null,
          timeoutMs: 1_000,
          label: null,
        },
      };
      expectTypeOf(dispatch(wire)).resolves.toEqualTypeOf<ExecutorOutcome<WebWaitForURLRaw>>();
      const result = await dispatch(webExecutor.actions.waitForURL(pattern));
      expectTypeOf(result.raw.url).toEqualTypeOf<string>();
      expectTypeOf(result.raw.waitedMs).toEqualTypeOf<number>();
      expectTypeOf(result.raw.satisfied).toEqualTypeOf<boolean>();
      // @ts-expect-error callbacks cannot cross the portable driver boundary
      webExecutor.actions.waitForURL(() => true);
      // @ts-expect-error the JSON pattern requires a string source
      webExecutor.actions.waitForURL({ source: 42 });
      // @ts-expect-error a URL condition result has no navigation-settled promise
      const settled: boolean = result.raw.settled;
      return settled;
    };
    expect(probe).toBeTypeOf("function");
  });
});
