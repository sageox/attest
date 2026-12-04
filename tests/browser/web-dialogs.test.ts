import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

const PAGES: Record<string, string> = {
  "/plain": "<p>no dialog here</p>",
  "/first-script": `<script>
    alert('hostile');
    window.answers = { confirm: confirm('sure?'), prompt: prompt('name?') };
  </script><p id="after">rendered</p>`,
  "/late": "<script>setTimeout(() => { alert('late'); window.lateDone = true; }, 150);</script>",
  "/frame": `<iframe srcdoc="<script>alert('from a frame')</script>"></iframe>`,
  "/guarded": `<button id="touch">touch</button>
    <script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });</script>`,
  "/text-only": "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
};

describe.skipIf(!enabled)(
  "dialog recording — real Stagehand and Chromium",
  { timeout: 60_000 },
  () => {
    let server: ReturnType<typeof createServer>;
    let url: string;
    let stagehand: Stagehand;
    let driver: ReturnType<typeof driverHandleFor>;

    const arm = async () => {
      const record = driver.page.recordDialogs;
      if (record === undefined) throw new Error("the launch seam offers no dialog recording");
      await record();
    };
    const read = () => driver.page.readDialogs?.();

    beforeAll(async () => {
      server = createServer((req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(PAGES[req.url ?? ""] ?? "<p>elsewhere</p>");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      url = `http://127.0.0.1:${address.port}`;
    });

    beforeEach(async () => {
      stagehand = new Stagehand({
        env: "LOCAL",
        model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
        disableAPI: true,
        disablePino: true,
        verbose: 0,
        localBrowserLaunchOptions: { executablePath: chromium.executablePath(), headless: true },
      });
      await stagehand.init();
      driver = driverHandleFor(stagehand, stagehand.context.pages()[0]);
    }, 60_000);

    afterEach(async () => {
      driver?.dispose();
      await stagehand?.close();
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("records dialogs from the page's first script, closes them, and the page goes on", async () => {
      await arm();
      await driver.page.goto(`${url}/first-script`);
      expect(read()).toEqual([{ type: "alert" }, { type: "confirm" }, { type: "prompt" }]);
      expect(await driver.page.evaluate("window.answers")).toEqual({
        confirm: false,
        prompt: null,
      });
      expect(await driver.page.evaluate("document.getElementById('after').textContent")).toBe(
        "rendered",
      );
    });

    it("reads an empty list on a page that opens none", async () => {
      await arm();
      await driver.page.goto(`${url}/plain`);
      expect(read()).toEqual([]);
    });

    it("hostile text rendered as text opens nothing", async () => {
      await arm();
      await driver.page.goto(`${url}/text-only`);
      expect(read()).toEqual([]);
    });

    it("records a dialog opened after the load", async () => {
      await arm();
      await driver.page.goto(`${url}/late`);
      await expect.poll(() => driver.page.evaluate("window.lateDone === true")).toBe(true);
      expect(read()).toEqual([{ type: "alert" }]);
    });

    it("records a dialog from a same-origin frame", async () => {
      await arm();
      await driver.page.goto(`${url}/frame`);
      await expect.poll(() => read()?.length).toBe(1);
      expect(read()).toEqual([{ type: "alert" }]);
    });

    it("keeps the record across a later navigation", async () => {
      await arm();
      await driver.page.goto(`${url}/first-script`);
      await driver.page.goto(`${url}/plain`);
      expect(read()).toHaveLength(3);
    });

    it("a beforeunload guard does not strand the next navigation", async () => {
      await arm();
      await driver.page.goto(`${url}/guarded`);
      // Chromium only raises beforeunload after a real user gesture on the page.
      await driver.page.interact?.("click", "#touch", undefined, new AbortController().signal);
      await driver.page.goto(`${url}/plain`);
      expect(driver.page.url()).toBe(`${url}/plain`);
      expect(read()).toEqual([{ type: "beforeunload" }]);
    });

    it("is undefined when never armed", async () => {
      await driver.page.goto(`${url}/plain`);
      expect(read()).toBeUndefined();
    });
  },
);
