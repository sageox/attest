import { describe, expect, it } from "vitest";
import { runtimeEnvelopeStatusSchema } from "../../src/contracts/index.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import {
  type ExecutorContext,
  type InteractionExecutor,
  MissingSessionResourceError,
} from "../../src/index.js";
import {
  FAKE_FAILING_TEXT,
  FAKE_TIMEOUT_TEXT,
  type FakeAction,
  createFakeExecutor,
  fakeExecutor,
} from "../helpers/fake-executor.js";

const ctx: ExecutorContext = { signal: new AbortController().signal };

async function makeExecutor(): Promise<InteractionExecutor<FakeAction>> {
  return createFakeExecutor(
    { prefix: "p:" },
    createFixedSessionResources({ subprocess: { kind: "subprocess" } }),
  );
}

describe("fake executor: the executor contract is implementable", () => {
  it("dispatches echo to its typed completed outcome, applying session config", async () => {
    const executor = await makeExecutor();
    const outcome = await executor.execute(fakeExecutor.actions.echo("hello"), ctx);
    expect(outcome).toEqual({ status: "completed", raw: { echoed: "p:hello" } });
  });

  it("dispatches add to a DIFFERENT typed outcome than echo", async () => {
    const executor = await makeExecutor();
    const outcome = await executor.execute(fakeExecutor.actions.add(2, 3), ctx);
    expect(outcome).toEqual({ status: "completed", raw: { sum: 5 } });
  });

  it("surfaces a failed outcome with a structured diagnostic", async () => {
    const executor = await makeExecutor();
    const outcome = await executor.execute(fakeExecutor.actions.echo(FAKE_FAILING_TEXT), ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics).toEqual([
      {
        severity: "error",
        code: "attest.fake.echo-failed",
        message: "fake executor was asked to fail",
      },
    ]);
  });

  it("surfaces a timeout outcome deterministically — no clocks involved", async () => {
    const executor = await makeExecutor();
    const outcome = await executor.execute(fakeExecutor.actions.echo(FAKE_TIMEOUT_TEXT), ctx);
    expect(outcome.status).toBe("timeout");
  });

  it("outcome statuses stay aligned with the RuntimeEnvelope status vocabulary", async () => {
    // Alignment guard: if either alphabet drifts, translating outcomes into
    // envelopes would need a mapping layer the contract forbids.
    const executor = await makeExecutor();
    for (const text of ["plain", FAKE_FAILING_TEXT, FAKE_TIMEOUT_TEXT]) {
      const outcome = await executor.execute(fakeExecutor.actions.echo(text), ctx);
      expect(runtimeEnvelopeStatusSchema.parse(outcome.status)).toBe(outcome.status);
    }
  });

  it("factory fails before creating an instance when its borrowed resource is absent", async () => {
    await expect(async () =>
      createFakeExecutor({ prefix: "p:" }, createFixedSessionResources({})),
    ).rejects.toThrow(MissingSessionResourceError);
  });
});
