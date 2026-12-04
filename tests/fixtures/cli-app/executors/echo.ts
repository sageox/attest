import { defineExecutor } from "@sageox/attest";
import type { EchoAction } from "./echo-factory.js";

// Host-side registration only, so a value import of the framework is fine here.
// The runtime factory lives in echo-factory.ts, which is transpiled into the
// session and must keep its framework imports type-only.

export const echoExecutor = defineExecutor({
  id: "echo",
  defaults: { prefix: "echo:" },
  evidence: {},
  runtime: { module: "./executors/echo-factory.js", exportName: "createEchoExecutor" },
  actions: {
    echo: (text: string): EchoAction => ({ executor: "echo", kind: "echo", payload: { text } }),
  },
});
