// A session whose boot died or stalled gets one more boot; nothing else does.
// The adapter decides which throws qualify by marking them
// (`retryableBootFailure`); the orchestrator decides whether anyone still wants
// the session.

import { describe, expect, it } from "vitest";

import type { Diagnostic } from "../../../src/index.js";
import { Orchestrator, SessionPool } from "../../../src/runtime/index.js";
import { deferred, flush, manualScheduler } from "../harness.js";
import { FakeProvider } from "./fake-provider.js";

const BASE = "https://sut.example";
const VM_EXITED = "the session VM exited (code 1, signal null) before its daemon answered";
const BOOT_TIMEOUT = "the session daemon did not answer within 60000ms";

function makeHarness(cap = 4): { orch: Orchestrator; provider: FakeProvider; pool: SessionPool } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool });
  return { orch, provider, pool };
}

function bootRetried(sessionId: string, persona: string, firstFailure: string): Diagnostic {
  return {
    severity: "warning",
    code: "attest.session.boot-retried",
    message: `session ${sessionId} (${persona}) failed to boot and was retried once; first failure: ${firstFailure}`,
    detail: { sessionId, persona },
  };
}

async function waitUntil(predicate: () => boolean, desc: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`waitUntil timed out: ${desc}`);
}

describe("a boot that died is retried once, and the retry is recorded", () => {
  it("aBootThatDiedIsRetriedAndTheSessionComesUpCarryingTheRetryBeforeTheAdaptersFacts", async () => {
    const { orch, provider } = makeHarness();
    const substrate: Diagnostic = {
      severity: "info",
      code: "attest.backend.fake.substrate-version",
      message: "session substrate: fake 1.2.3",
    };
    provider.provisionDiagnostics = [substrate];
    provider.bootFailures = [VM_EXITED];

    const outcome = await orch.requestSession({ persona: "shopper", baseUrl: BASE });

    expect(outcome.ok).toBe(true);
    const view = orch.getSession(outcome.sessionId);
    expect(view?.status).toBe("active");
    // The successful attempt's own facts must not overwrite the retry.
    expect(view?.provisionDiagnostics).toEqual([
      bootRetried(outcome.sessionId, "shopper", VM_EXITED),
      substrate,
    ]);
    await orch.deleteSession(outcome.sessionId);
  });

  it("theRecordedFirstFailureIsMaskedOfCoreHeldEnvValuesLikeAFailureReason", async () => {
    // Opaque, so only exact masking of the core's env values removes it.
    const CORE_HELD = "OPAQUEBOOTRETRYENV44556677";
    const { orch, provider } = makeHarness();
    provider.bootFailures = [`${VM_EXITED}. Guest output:\nboot env ${CORE_HELD}`];

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      env: { FEATURE_TIER: CORE_HELD },
    });

    expect(outcome.ok).toBe(true);
    const retried = orch
      .getSession(outcome.sessionId)
      ?.provisionDiagnostics?.find((d) => d.code === "attest.session.boot-retried");
    expect(retried?.message).toContain(`${VM_EXITED}. Guest output:\nboot env <redacted-secret>`);
    expect(retried?.message).not.toContain(CORE_HELD);
    await orch.deleteSession(outcome.sessionId);
  });

  it("aSecondConsecutiveBootFailureFailsTheSessionAsBeforeAndAThirdBootIsNeverTried", async () => {
    const { orch, provider, pool } = makeHarness(1);
    // A third attempt would succeed, so a session that came up would mean one ran.
    provider.bootFailures = [VM_EXITED, BOOT_TIMEOUT];

    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE });

    expect(outcome).toEqual({
      ok: false,
      sessionId: outcome.sessionId,
      code: "SESSION_PROVISION_FAILED",
      reason: BOOT_TIMEOUT,
    });
    expect(provider.provisionAttempts).toBe(2);
    const view = orch.getSession(outcome.sessionId);
    expect(view?.status).toBe("failed");
    expect(view?.failureReason).toBe(BOOT_TIMEOUT);
    expect(view?.provisionDiagnostics).toEqual([bootRetried(outcome.sessionId, "p", VM_EXITED)]);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
  });

  it("theRetryKeepsItsSlot_soAQueuedSessionCannotStartWhileItBoots", async () => {
    const { orch, provider, pool } = makeHarness(1);
    const retryBoot = deferred<void>();
    provider.bootFailures = [VM_EXITED];
    provider.beforeProvision = async () => {
      if (provider.provisionAttempts === 2) await retryBoot.promise;
    };

    const first = orch.requestSession({ persona: "first", baseUrl: BASE });
    await waitUntil(() => provider.provisionAttempts === 2, "the retry to start booting");
    const second = orch.requestSession({ persona: "second", baseUrl: BASE });
    await waitUntil(() => pool.stats().queued === 1, "the second session to queue");

    expect(pool.stats()).toEqual({ cap: 1, active: 1, queued: 1 });
    retryBoot.resolve();
    const firstOutcome = await first;
    expect(firstOutcome.ok).toBe(true);
    await orch.deleteSession(firstOutcome.sessionId);
    const secondOutcome = await second;
    expect(secondOutcome.ok).toBe(true);
    await orch.deleteSession(secondOutcome.sessionId);
  });
});

describe("nothing else is retried", () => {
  it("aRefusalIsNeverRetried", async () => {
    const { orch, provider } = makeHarness();
    // One-shot, so a retry would have come up.
    provider.failNextProvision = 'refusing to run: checkpoint "attest-base" is not built';

    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE });

    expect(outcome).toMatchObject({
      ok: false,
      code: "SESSION_PROVISION_FAILED",
      reason: 'refusing to run: checkpoint "attest-base" is not built',
    });
    expect(provider.provisionAttempts).toBe(1);
    expect(orch.getSession(outcome.sessionId)?.provisionDiagnostics).toBeUndefined();
  });

  it("anSdkErrorsOwnBooleanRetryableIsNotABootRetryMark", async () => {
    const { orch, provider } = makeHarness();
    provider.beforeProvision = async () => {
      if (provider.provisionAttempts === 1) {
        throw Object.assign(new Error("ThrottlingException: rate exceeded"), { retryable: true });
      }
    };

    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE });

    expect(outcome).toMatchObject({ ok: false, code: "SESSION_PROVISION_FAILED" });
    expect(provider.provisionAttempts).toBe(1);
  });

  it("aBootThatDiedAfterTheRequestWasAbortedIsNotRetried", async () => {
    const { orch, provider, pool } = makeHarness(1);
    const controller = new AbortController();
    provider.bootFailures = [VM_EXITED];
    provider.beforeProvision = async () => controller.abort();

    const outcome = await orch.requestSession({
      persona: "p",
      baseUrl: BASE,
      signal: controller.signal,
    });

    expect(outcome).toMatchObject({
      ok: false,
      code: "SESSION_PROVISION_FAILED",
      reason: VM_EXITED,
    });
    expect(provider.provisionAttempts).toBe(1);
    expect(pool.stats()).toEqual({ cap: 1, active: 0, queued: 0 });
  });

  it("aBootThatDiedAfterItsRunClosedIsNotRetried", async () => {
    const { orch, provider } = makeHarness();
    const run = orch.createRun();
    provider.bootFailures = [VM_EXITED];
    provider.beforeProvision = async () => {
      orch.abortRun(run.runId);
    };

    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE, runId: run.runId });

    expect(outcome).toMatchObject({
      ok: false,
      code: "SESSION_PROVISION_FAILED",
      reason: VM_EXITED,
    });
    expect(provider.provisionAttempts).toBe(1);
  });

  it("aBootThatDiedAfterTheSessionWasDeletedIsNotRetried", async () => {
    const { orch, provider } = makeHarness();
    provider.bootFailures = [VM_EXITED];
    provider.beforeProvision = async (spec) => {
      await orch.deleteSession(spec.sessionId);
    };

    const outcome = await orch.requestSession({ persona: "p", baseUrl: BASE });

    // The delete's `ended` stands, as it does for any provision failure.
    expect(outcome.ok).toBe(true);
    expect(orch.getSession(outcome.sessionId)?.status).toBe("ended");
    expect(provider.provisionAttempts).toBe(1);
    expect(provider.provisionedSpecs).toEqual([]);
  });
});
