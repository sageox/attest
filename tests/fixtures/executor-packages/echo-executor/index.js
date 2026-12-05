// An executor package's session factory. Both imports are runtime imports: the
// declared dependency must be staged beside it, and the framework must resolve
// to the session runtime itself. The optional dependency is tried the way a
// package with a native accelerator tries it, and must be absent in a session.
import { ATTEST_VERSION } from "@sageox/attest";
import { tag } from "echo-dep";

async function optionalNative() {
  try {
    await import("echo-native");
    return "loaded";
  } catch {
    return "absent";
  }
}

export function createEchoExecutor(config) {
  return {
    // From config, so a project that already has an `echo` executor can
    // register this one under another id.
    id: typeof config.id === "string" ? config.id : "echo",
    async execute(action) {
      return {
        status: "completed",
        raw: {
          echoed: action.payload,
          greeting: config.greeting,
          dependency: tag,
          framework: ATTEST_VERSION,
          optional: await optionalNative(),
        },
      };
    },
  };
}
