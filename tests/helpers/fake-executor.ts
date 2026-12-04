import { z } from "zod";
import {
  type ExecutorOutcome,
  type InteractionAction,
  type InteractionExecutorFactory,
  type RawOf,
  defineExecutor,
} from "../../src/index.js";

// The shared fake executor: extend it rather than forking a private stub.
// Outcomes are pure functions of (config, action).

export const fakeConfigSchema = z.strictObject({
  prefix: z.string(),
});

export type FakeConfig = z.infer<typeof fakeConfigSchema>;

export type FakeEchoAction = InteractionAction<
  "fake",
  "echo",
  { text: string },
  { echoed: string }
>;
export type FakeAddAction = InteractionAction<
  "fake",
  "add",
  { a: number; b: number },
  { sum: number }
>;
export type FakeAction = FakeEchoAction | FakeAddAction;

export const fakeExecutor = defineExecutor({
  id: "fake",
  defaults: { prefix: "fake:" },
  configSchema: fakeConfigSchema,
  evidence: { onFailure: ["fake-log"] },
  runtime: {
    // Not a resolvable module on purpose: the type half only records the
    // factory LOCATION; tests wire createFakeExecutor directly.
    module: "attest-fixture:fake-executor",
    exportName: "createFakeExecutor",
  },
  actions: {
    echo: (text: string): FakeEchoAction => ({ executor: "fake", kind: "echo", payload: { text } }),
    add: (a: number, b: number): FakeAddAction => ({
      executor: "fake",
      kind: "add",
      payload: { a, b },
    }),
  },
});

// Reserved payloads that drive the failure outcomes deterministically.
export const FAKE_FAILING_TEXT = "fake:fail";
export const FAKE_TIMEOUT_TEXT = "fake:timeout";

function runFakeAction(config: FakeConfig, action: FakeAction): ExecutorOutcome<RawOf<FakeAction>> {
  switch (action.kind) {
    case "echo": {
      if (action.payload.text === FAKE_FAILING_TEXT) {
        return {
          status: "failed",
          raw: { echoed: "" },
          diagnostics: [
            {
              severity: "error",
              code: "attest.fake.echo-failed",
              message: "fake executor was asked to fail",
            },
          ],
        };
      }
      if (action.payload.text === FAKE_TIMEOUT_TEXT) {
        return { status: "timeout", raw: { echoed: "" } };
      }
      return { status: "completed", raw: { echoed: `${config.prefix}${action.payload.text}` } };
    }
    case "add":
      return { status: "completed", raw: { sum: action.payload.a + action.payload.b } };
  }
}

export const createFakeExecutor: InteractionExecutorFactory<FakeConfig, FakeAction> = (
  config,
  resources,
) => {
  resources.require("subprocess");
  return {
    id: "fake",
    async execute<A extends FakeAction>(action: A) {
      // Single cast: TS cannot narrow the generic A through the switch in
      // runFakeAction; each per-kind return is still checked there.
      return runFakeAction(config, action) as ExecutorOutcome<RawOf<A>>;
    },
  };
};
