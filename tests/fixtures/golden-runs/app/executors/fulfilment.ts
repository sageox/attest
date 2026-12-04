import { defineExecutor } from "../../../../../src/index.js";
import type { FulfilAction } from "./fulfilment-factory.js";

// Host-side registration only; the runtime factory is in fulfilment-factory.ts.
export const fulfilmentExecutor = defineExecutor({
  id: "fulfilment",
  defaults: { queue: "orders-main" },
  evidence: {},
  runtime: { module: "./executors/fulfilment-factory.js", exportName: "createFulfilmentExecutor" },
  actions: {
    enqueue: (sku: string): FulfilAction => ({
      executor: "fulfilment",
      kind: "enqueue",
      payload: { sku },
    }),
  },
});
