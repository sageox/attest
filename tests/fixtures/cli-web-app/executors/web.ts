import { defineExecutor } from "@sageox/attest";
import type { OpenAction } from "./web-factory.js";

// Test seam: the real-mode preflight reads `model` off the executor holding the
// `web` id. Unset means no model.
const declaredModel = process.env.ATTEST_FIXTURE_WEB_MODEL;

export const webExecutor = defineExecutor({
  id: "web",
  defaults: { ...(declaredModel ? { model: declaredModel } : {}) },
  evidence: {},
  runtime: { module: "./executors/web-factory.js", exportName: "createWebExecutor" },
  actions: {
    open: (path: string): OpenAction => ({ executor: "web", kind: "open", payload: { path } }),
  },
});
