import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "@sageox/attest";

// Type-only framework imports so this file can be transpiled into the session
// bundle.

export type OpenAction = InteractionAction<"web", "open", { path: string }, { opened: boolean }>;

export const createWebExecutor: InteractionExecutorFactory<Record<string, never>, OpenAction> = (
  _config,
  resources,
) => {
  resources.require("browser");
  return {
    id: "web",
    async execute<A extends OpenAction>(_action: A): Promise<ExecutorOutcome<RawOf<A>>> {
      return { status: "completed", raw: { opened: true } } as ExecutorOutcome<RawOf<A>>;
    },
  };
};
