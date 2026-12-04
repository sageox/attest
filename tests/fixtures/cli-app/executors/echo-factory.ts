import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "@sageox/attest";

// Framework imports here are type-only: this file is transpiled into the session
// bundle, and a runtime import of "@sageox/attest" does not resolve inside a
// session.

export type EchoAction = InteractionAction<"echo", "echo", { text: string }, { echoed: string }>;

export const createEchoExecutor: InteractionExecutorFactory<{ prefix: string }, EchoAction> = (
  config,
  resources,
) => {
  // Test seam: ATTEST_FIXTURE_FAIL_BOOT=1 throws during daemon boot, a harness
  // fault that never exercises the system under test (infra exit code, not a
  // scenario failure).
  if (process.env.ATTEST_FIXTURE_FAIL_BOOT === "1") {
    throw new Error("fixture: simulated daemon boot failure");
  }
  // ADR-002 keeps the public resource surface brand-only; the daemon injects the
  // full runner at runtime, so narrow to its `run` method.
  const subprocess = resources.require("subprocess") as {
    run(opts: { command: string; args: string[]; tag?: string }): Promise<unknown>;
  };
  return {
    id: "echo",
    async execute<A extends EchoAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
      // The probe goes through the session's subprocess runner so a per-call log
      // is written under <artifactsDir>/subproc. It echoes the approved secret
      // FIXTURE_API_KEY, whose value must appear masked in that log.
      await subprocess.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('echo-probe:' + (process.env.FIXTURE_API_KEY ?? ''))"],
        tag: "echo-probe",
      });
      return {
        status: "completed",
        raw: { echoed: `${config.prefix}${action.payload.text}` },
      } as ExecutorOutcome<RawOf<A>>;
    },
  };
};
