import { describe, expect, it } from "vitest";

import { registryDrawsScreens, sessionBrowserRequest } from "../../src/cli/session-browser.js";
import {
  type FinalizedRegistry,
  type InteractionAction,
  cliExecutor,
  defineExecutor,
  screenExecutor,
  webExecutor,
} from "../../src/index.js";

type DrawAction = InteractionAction<"drawer", "draw", Record<string, never>, null>;

const drawer = defineExecutor({
  id: "drawer",
  defaults: {},
  runtime: { module: "@acme/attest-drawer", exportName: "createDrawer" },
  browser: "render",
  actions: { draw: (): DrawAction => ({ executor: "drawer", kind: "draw", payload: {} }) },
});

// Only the registered types matter to the decision.
function registryOf(...types: unknown[]): Pick<FinalizedRegistry, "executors"> {
  return { executors: types.map((type) => ({ type })) } as unknown as Pick<
    FinalizedRegistry,
    "executors"
  >;
}

describe("which executors start a render-only browser", () => {
  it("countsTheScreenExecutorAndAPackageThatDeclaresRender", () => {
    expect(screenExecutor.browser).toBe("render");
    expect(drawer.browser).toBe("render");
    expect(registryDrawsScreens(registryOf(cliExecutor, screenExecutor))).toBe(true);
    expect(registryDrawsScreens(registryOf(drawer))).toBe(true);
  });

  it("neverCountsCliOrWeb: a project that draws nothing launches no Chromium for it", () => {
    expect("browser" in cliExecutor).toBe(false);
    expect("browser" in webExecutor).toBe(false);
    expect(registryDrawsScreens(registryOf(cliExecutor, webExecutor))).toBe(false);
  });

  it("ignoresAForgedDeclaration: only the declared value counts", () => {
    expect(registryDrawsScreens(registryOf({ ...cliExecutor, browser: "real" }))).toBe(false);
    expect(registryDrawsScreens(registryOf({ ...cliExecutor, browser: true }))).toBe(false);
  });
});

describe("the browser a run's sessions ask for", () => {
  const base = {
    dryRun: false,
    webPlans: false,
    drawsScreens: false,
    backendSupportsBrowser: true,
  };

  it("asksForARenderOnlyBrowserWhenOnlyADrawingExecutorNeedsOne", () => {
    expect(sessionBrowserRequest({ ...base, drawsScreens: true })).toEqual({ mode: "render" });
  });

  it("asksForNoneWithoutADrawingExecutorOrWebSteps", () => {
    expect(sessionBrowserRequest(base)).toBeUndefined();
  });

  it("letsWebStepsWin: a real browser draws too", () => {
    expect(sessionBrowserRequest({ ...base, webPlans: true, drawsScreens: true })).toEqual({
      mode: "real",
    });
  });

  it("asksForNoneUnderDryRun", () => {
    expect(
      sessionBrowserRequest({ ...base, dryRun: true, webPlans: true, drawsScreens: true }),
    ).toBeUndefined();
  });

  it("asksForNoRenderBrowserFromABackendThatCannotStandOneUp: captures degrade, the run does not fail", () => {
    expect(
      sessionBrowserRequest({ ...base, drawsScreens: true, backendSupportsBrowser: false }),
    ).toBeUndefined();
    // Web steps still ask, so the up-front capability refusal fires for them.
    expect(
      sessionBrowserRequest({ ...base, webPlans: true, backendSupportsBrowser: false }),
    ).toEqual({ mode: "real" });
  });
});

describe("defineExecutor's browser declaration", () => {
  it("refusesAnyValueButRender: a typo would silently cost every screenshot", () => {
    expect(() =>
      defineExecutor({
        id: "drawer",
        defaults: {},
        runtime: { module: "@acme/attest-drawer", exportName: "createDrawer" },
        browser: "real" as "render",
        actions: {},
      }),
    ).toThrow(/browser must be "render" or omitted/);
  });
});
