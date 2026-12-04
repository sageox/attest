import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "../../../../../src/index.js";

// Always throws: that is the executor-error exit class. The message is a fixed
// string with no path, port or timestamp, because these bytes are committed.
// Type-only framework imports, as this file is transpiled into the session
// bundle.

export type FulfilAction = InteractionAction<
  "fulfilment",
  "enqueue",
  { sku: string },
  { enqueued: boolean }
>;

export const createFulfilmentExecutor: InteractionExecutorFactory<
  { queue: string },
  FulfilAction
> = (config) => ({
  id: "fulfilment",
  async execute<A extends FulfilAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
    throw new Error(
      `fulfilment queue ${config.queue} refused order ${action.payload.sku}: the queue connection is gone`,
    );
  },
});
