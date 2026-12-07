import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { registryDrawsScreens, sessionBrowserRequest } from "../../src/cli/session-browser.js";
import { parseRuntimeEnvelope } from "../../src/contracts/index.js";
import {
  type FinalizedRegistry,
  type InteractionAction,
  type JsonObject,
  type VerbContext,
  cliExecutor,
  createDaemonSession,
  createScreenExecutor,
  createWebExecutor,
  defineExecutor,
  screenExecutor,
  webExecutor,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { makeManifest, makeModules } from "../runtime/harness.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

// What the driver verb reports of the web outcome it got back.
const webOutcomeSchema = z.strictObject({
  status: z.string(),
  codes: z.array(z.string()),
  messages: z.array(z.string()),
});

describe("a session whose browser is render-only", () => {
  it("failsEveryWebActionAndNavigatesNothing: a non-web driver cannot reach the app through it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-render-only-"));
    tmpDirs.push(dir);
    const navigations: string[] = [];
    const navigate = async (url: string): Promise<void> => {
      navigations.push(url);
    };
    const session = await createDaemonSession({
      sessionId: "render-only",
      // Both registered: screen asked for the browser, web would drive it.
      manifest: makeManifest([{ id: "screen" }, { id: "web" }]),
      modules: makeModules(
        {
          screen: createScreenExecutor as unknown as AnyExecutorFactory,
          web: createWebExecutor as unknown as AnyExecutorFactory,
        },
        {
          surface: "svc",
          module: "mail",
          verbs: {
            async open(ctx: VerbContext): Promise<JsonObject> {
              const outcome = await ctx.dispatch({
                executor: "web",
                kind: "goto",
                payload: { path: "/inbox", timeoutMs: null, label: null },
              });
              return {
                status: outcome.status,
                codes: (outcome.diagnostics ?? []).map((diagnostic) => diagnostic.code),
                messages: (outcome.diagnostics ?? []).map((diagnostic) => diagnostic.message),
              };
            },
          },
        },
      ),
      artifactsDir: join(dir, "artifacts"),
      baseUrl: "http://192.0.2.10:3000",
      launchBrowser: async () => ({
        renderOnly: true,
        page: {
          goto: navigate,
          page: { goto: navigate, url: () => "about:blank" },
          renderHtml: async () => ({ png: new Uint8Array() }),
        },
        close: async () => undefined,
      }),
    });
    try {
      const envelope = parseRuntimeEnvelope(
        await session.invoke({ surface: "svc", module: "mail", verb: "open" }, {}),
      );
      expect(envelope.status).toBe("completed");
      expect(webOutcomeSchema.parse(envelope.data)).toEqual({
        status: "failed",
        codes: ["attest.web.render-only-browser"],
        messages: [
          "this session's browser is render-only; register a web step to get a real browser",
        ],
      });
      expect(navigations).toEqual([]);
    } finally {
      await session.dispose();
    }
  });
});
