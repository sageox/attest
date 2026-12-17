import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  driverHandleFor,
  initScenarioPage,
  stagehandOptionsFor,
} from "../../src/backends/shuru/guest/stagehand-launch.js";
import {
  DEVICE_PROFILES,
  type DeviceProfileName,
  VIEWS,
} from "../../src/contracts/device-profile.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { WEB_VIEW_RESTORE_DRIFT } from "../../src/executors/web-views.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { decodePngLuminance } from "../../src/publication/screens/png.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// White in light, black in dark: a view screenshot's luminance says which scheme drew it.
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title>
<style>
  html, body { margin: 0; background: #fff; }
  @media (prefers-color-scheme: dark) { html, body { background: #000; } }
</style><main><button>Go</button></main>`;

// A menu that a resize handler closes: the app state a view can change and no restore can undo.
const MENU = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Menu</title>
<nav id="menu"><a href="/x">Item</a></nav><main><button>Go</button></main>
<script>window.addEventListener("resize", function () { var m = document.getElementById("menu"); if (m) m.remove(); });</script>`;

const factsSchema = z.strictObject({ dark: z.boolean(), width: z.number(), height: z.number() });
const FACTS = `({ dark: matchMedia('(prefers-color-scheme: dark)').matches, width: innerWidth, height: innerHeight })`;

const viewRefSchema = z.looseObject({
  kind: z.literal("view-screenshot"),
  path: z.string(),
  label: z.string(),
  view: z.enum(["wide", "dark"]),
});

describe.skipIf(!enabled)("views — real Stagehand and Chromium", () => {
  let app: { server: Server; origin: string };
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-views-"));
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(req.url?.startsWith("/menu") ? MENU : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    app = { server, origin: `http://127.0.0.1:${address.port}` };
  });
  afterAll(async () => {
    app?.server.closeAllConnections();
    if (app) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function session(device: DeviceProfileName) {
    const config = { model: "openai/gpt-4.1", headless: true, device };
    const options = stagehandOptionsFor(config);
    const stagehand = new Stagehand({
      ...options,
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      localBrowserLaunchOptions: {
        ...options.localBrowserLaunchOptions,
        executablePath: chromium.executablePath(),
      },
    });
    const page = await initScenarioPage(stagehand, config);
    const driver = driverHandleFor(stagehand, page, { device });
    // The developer machine may be in dark mode; the claim is about restoring, so start light.
    await driver.cdpSession?.send?.("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });
    const browser = await createBrowserResource(
      async () => ({ page: driver, filesystem: "shared", close: async () => stagehand.close() }),
      { artifactsDir: root },
    );
    const executor = await createWebExecutor(
      { ...webExecutor.defaults, browser: { runOn: [device], views: ["dark", "wide"] } },
      createFixedSessionResources({ browser: browser.resource }),
    );
    const facts = async () => factsSchema.parse(await driver.page.evaluate(FACTS));
    const close = async () => {
      await executor.dispose?.();
      await stagehand.close();
    };
    return { executor, facts, close };
  }
  const ctx = () => ({ signal: new AbortController().signal });

  for (const device of ["phone", "desktop"] as const) {
    it(`leavesA${device}ExactlyAsItWasAfterEveryView`, { timeout: 90_000 }, async () => {
      const s = await session(device);
      try {
        const launched = await s.facts();
        // The first action on a screen is the one that captures its views.
        const outcome = await s.executor.execute(webExecutor.actions.goto(`${app.origin}/`), ctx());
        const views = (outcome.evidence ?? []).filter((r) => r.kind === "view-screenshot");
        expect(views.map((r) => viewRefSchema.parse(r).view)).toEqual(["dark", "wide"]);
        // restored: neither dark nor resized, so the next step sees its own profile
        const after = await s.facts();
        expect(launched.dark).toBe(false);
        expect(after.dark).toBe(false);
        expect(after.width).toBe(DEVICE_PROFILES[device].viewport.width);
        expect(
          (outcome.diagnostics ?? []).filter((d) => d.code === WEB_VIEW_RESTORE_DRIFT),
        ).toEqual([]);
        const dark = views.find((r) => r.view === "dark");
        const shot = decodePngLuminance(await readFile(join(root, dark?.path ?? "")));
        expect(shot?.luma[0]).toBeLessThan(64);
        // the main screenshot is untouched by the views: still light
        const main = (outcome.evidence ?? []).find((r) => r.kind === "screenshot");
        const mainShot = decodePngLuminance(await readFile(join(root, main?.path ?? "")));
        expect(mainShot?.luma[0]).toBeGreaterThan(200);
        // and the wide view really was wider (desktop) or turned landscape (phone)
        const wide = views.find((r) => r.view === "wide");
        const wideShot = decodePngLuminance(await readFile(join(root, wide?.path ?? "")));
        expect(wideShot?.width).toBe(VIEWS.wide[device].width);
      } finally {
        await s.close();
      }
    });
  }

  it("capturesEachDistinctScreenOncePerSession", { timeout: 90_000 }, async () => {
    const s = await session("phone");
    try {
      const first = await s.executor.execute(webExecutor.actions.goto(`${app.origin}/`), ctx());
      expect((first.evidence ?? []).filter((r) => r.kind === "view-screenshot")).toHaveLength(2);
      const repeat = await s.executor.execute(webExecutor.actions.click("button"), ctx());
      expect((repeat.evidence ?? []).filter((r) => r.kind === "view-screenshot")).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  it("warnsWhenAResizeHandlerChangesTheApp", { timeout: 90_000 }, async () => {
    const s = await session("phone");
    try {
      const outcome = await s.executor.execute(
        webExecutor.actions.goto(`${app.origin}/menu`),
        ctx(),
      );
      expect(outcome.status).toBe("completed");
      const drift = (outcome.diagnostics ?? []).filter((d) => d.code === WEB_VIEW_RESTORE_DRIFT);
      expect(drift.map((d) => d.severity)).toEqual(["warning"]);
    } finally {
      await s.close();
    }
  });
});
