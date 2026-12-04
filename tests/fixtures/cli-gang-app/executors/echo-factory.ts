import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "@sageox/attest";

// Type-only framework imports: this file is transpiled into the session bundle,
// where `@sageox/attest` is not installed.

export type EchoAction = InteractionAction<"echo", "echo", { text: string }, { echoed: string }>;

export const createEchoExecutor: InteractionExecutorFactory<{ prefix: string }, EchoAction> = (
  config,
  resources,
) => {
  // Test seam: ATTEST_FIXTURE_FAIL_BOOT=1 throws during daemon boot, a provider
  // fault that exec must report as an infra failure, not a scenario failure.
  if (process.env.ATTEST_FIXTURE_FAIL_BOOT === "1") {
    throw new Error("fixture: simulated daemon boot failure");
  }
  // The public resource type is brand-only (ADR-002); narrow to the `run`
  // method the daemon injects.
  const subprocess = resources.require("subprocess") as {
    run(opts: { command: string; args: string[]; tag?: string }): Promise<unknown>;
  };
  return {
    id: "echo",
    async execute<A extends EchoAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
      // The probe goes through the session's subprocess runner and echoes
      // FIXTURE_API_KEY, so tests can check the value is masked in the persisted
      // log.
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
