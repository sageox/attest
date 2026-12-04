import { readFileSync } from "node:fs";
import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "@sageox/attest";

// Type-only framework imports: this file is transpiled into the session bundle,
// where `@sageox/attest` is not installed.

// `baseRelease` is declared in the type so that a test reading it stops
// compiling if the fixture stops emitting it.
export type EchoAction = InteractionAction<
  "echo",
  "echo",
  { text: string },
  { echoed: string; baseRelease: string | null }
>;

// `/etc/attest/base-release` is stamped into the `attest-base` image and exists
// on no host, so a non-null value means the verb ran inside the microVM.
function baseRelease(): string | null {
  try {
    return readFileSync("/etc/attest/base-release", "utf8").trim();
  } catch {
    return null;
  }
}

export const createEchoExecutor: InteractionExecutorFactory<{ prefix: string }, EchoAction> = (
  config,
) => ({
  id: "echo",
  async execute<A extends EchoAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
    return {
      status: "completed",
      raw: { echoed: `${config.prefix}${action.payload.text}`, baseRelease: baseRelease() },
    } as ExecutorOutcome<RawOf<A>>;
  },
});
