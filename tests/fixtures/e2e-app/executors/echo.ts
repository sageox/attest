import { defineExecutor } from "@sageox/attest";
import type { EchoAction } from "./echo-factory.js";

// Host-side registration only, so a value import of the framework is fine. The
// runtime factory is in echo-factory.ts.

export const echoExecutor = defineExecutor({
  id: "echo",
  defaults: { prefix: "echo:" },
  evidence: {},
  runtime: { module: "./executors/echo-factory.js", exportName: "createEchoExecutor" },
  actions: {
    echo: (text: string): EchoAction => ({ executor: "echo", kind: "echo", payload: { text } }),
  },
});
