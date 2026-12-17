// Registers under the id `web` so a bundle can carry `browser.devices` config
// the way a real web executor does, without a browser. It is never dispatched to.
import type { InteractionAction, InteractionExecutorFactory } from "../../../../src/index.js";

type NeverAction = InteractionAction<"web", "never", Record<string, never>, Record<string, never>>;

export const createRuntimeWebStub: InteractionExecutorFactory<
  Record<string, never>,
  NeverAction
> = () => ({
  id: "web",
  async execute() {
    throw new Error("the web stub executes nothing");
  },
});
