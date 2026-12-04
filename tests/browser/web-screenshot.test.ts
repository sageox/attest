import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// Stagehand's default caret hiding injects a <style data-stagehand-style> into every frame it
// knows of and waits up to 1 s per frame for its main world, before and after the capture.
// The home page records any such style when it is added, so the test sees whether the
// per-frame work ran without timing anything.
const HOME = `<!doctype html><title>Home</title><h1 id="heading">Signed in</h1><input id="search">
<script>
  window.__injectedStyles = 0;
  new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes)
        if (node instanceof Element && node.hasAttribute("data-stagehand-style"))
          window.__injectedStyles++;
  }).observe(document.documentElement, { childList: true, subtree: true });
</script>`;

function listen(handler: (path: string) => string): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(handler((req.url ?? "/").split("?")[0] ?? "/"));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    }),
  );
}

describe.skipIf(!enabled)("web action screenshots — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];
  let executor: Awaited<ReturnType<typeof createWebExecutor>>;
  let root: string;
  let app: { server: Server; origin: string };
  let widget: { server: Server; origin: string };
  let widgetRequests = 0;
  const ctx = () => ({ signal: new AbortController().signal });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-screenshot-"));
    widget = await listen(() => {
      widgetRequests++;
      return "<!doctype html><title>Widget</title><p>challenge</p>";
    });
    // `localhost` is a different SITE from `127.0.0.1`, so Chromium puts the
    // widget in its own process, like a third-party CAPTCHA on a sign-up page.
    const widgetUrl = widget.origin.replace("127.0.0.1", "localhost");
    app = await listen((path) =>
      path === "/signup"
        ? `<!doctype html><title>Sign up</title><input id="email"><iframe src="${widgetUrl}/"></iframe>`
        : HOME,
    );
    stagehand = new Stagehand({
      env: "LOCAL",
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      disableAPI: true,
      disablePino: true,
      verbose: 0,
      localBrowserLaunchOptions: { executablePath: chromium.executablePath(), headless: true },
    });
    await stagehand.init();
    page = stagehand.context.pages()[0];
    const driver = driverHandleFor(stagehand, page);
    const browser = await createBrowserResource(
      async () => ({ page: driver, filesystem: "shared", close: async () => stagehand.close() }),
      { artifactsDir: root },
    );
    executor = await createWebExecutor(
      webExecutor.defaults,
      createFixedSessionResources({ browser: browser.resource }),
    );
  }, 60_000);

  afterAll(async () => {
    await executor?.dispose?.();
    await stagehand?.close();
    for (const { server } of [app, widget]) {
      server?.closeAllConnections();
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("captures an action's screenshot without per-frame caret work after a cross-site iframe", async () => {
    await page.goto(`${app.origin}/signup`);
    await page.waitForLoadState("load");
    // The precondition, checked rather than assumed: the widget was served and
    // its frame entered Stagehand's registry.
    expect(widgetRequests).toBeGreaterThan(0);
    await page.goto(`${app.origin}/home`);
    // The frame outlives the page that held it.
    expect(page.frames().length).toBeGreaterThan(1);

    const outcome = await executor.execute(
      webExecutor.actions.inspect("#heading", {
        project: "el => ({text: el.textContent})",
        schema: z.toJSONSchema(z.strictObject({ text: z.string() })),
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    const ref = outcome.evidence?.find((evidence) => evidence.kind === "screenshot");
    if (!ref) throw new Error("the action wrote no screenshot");
    const png = await readFile(join(root, ref.path));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(await page.evaluate("window.__injectedStyles")).toBe(0);
  }, 30_000);
});
