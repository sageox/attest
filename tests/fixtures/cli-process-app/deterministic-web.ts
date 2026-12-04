import type { InteractionExecutorFactory, WebAction } from "@sageox/attest";
import type { Page } from "playwright";

// Test adapter: a fixed instruction-to-Playwright mapping, with real navigation
// and clicks. It does not simulate a browser or claim to exercise an LLM.
export const createDeterministicWebExecutor: InteractionExecutorFactory<
  Record<string, never>,
  WebAction
> = (_config, resources) => {
  const page = (resources.require("browser") as unknown as { page: Page }).page;
  return {
    id: "web",
    async execute(action) {
      if (action.kind === "goto") {
        await page.goto(action.payload.path);
        return { status: "completed", raw: { url: page.url(), settled: true } } as never;
      }
      if (action.kind === "act" && action.payload.instruction === "Click the Approve button") {
        await page.getByRole("button", { name: "Approve", exact: true }).click();
        return {
          status: "completed",
          raw: {
            success: true,
            action: "Click the Approve button",
            cacheStatus: "bypass",
            message: "Deterministic real Playwright click",
          },
        } as never;
      }
      throw new Error("Unsupported deterministic test instruction");
    },
  };
};
