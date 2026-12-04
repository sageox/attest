import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

describe.skipIf(!enabled)(
  "settled document — real Stagehand and Chromium",
  { timeout: 60_000 },
  () => {
    let server: ReturnType<typeof createServer>;
    let port: number;
    let url: string;
    let stagehand: Stagehand;
    let driver: ReturnType<typeof driverHandleFor>;

    const visit = async (target: string) => {
      const watch = driver.page.watchDocument;
      if (watch === undefined) throw new Error("the launch seam offers no document record");
      const cursor = watch(["x-zone"]);
      try {
        await driver.page.goto(target);
        return cursor.read();
      } finally {
        cursor.close();
      }
    };

    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = req.url ?? "/";
        if (path === "/redirect") {
          res.writeHead(308, { location: "/landed", "x-zone": "redirecting" });
          res.end();
          return;
        }
        if (path === "/elsewhere") {
          // The same server on another site, which Chromium may place in another process.
          res.writeHead(302, { location: `http://localhost:${port}/landed` });
          res.end();
          return;
        }
        res.statusCode = path === "/missing" ? 404 : 200;
        res.setHeader("content-type", "text/html");
        res.setHeader("x-zone", path === "/frame-doc" ? "iframe" : "main-zone");
        if (path === "/no-header") res.removeHeader("x-zone");
        if (path === "/with-frame") res.end('<iframe src="/frame-doc"></iframe>');
        else res.end(`<p>${path}</p>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      port = address.port;
      url = `http://127.0.0.1:${port}`;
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
      await driver.page.networkReady;
    }, 60_000);

    afterEach(async () => {
      driver?.dispose();
      await stagehand?.close();
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("reads the status and the named header of the document", async () => {
      expect(await visit(`${url}/page`)).toEqual({
        status: 200,
        url: `${url}/page`,
        headers: { "x-zone": "main-zone" },
      });
    });

    it("reads an error status as a status", async () => {
      expect((await visit(`${url}/missing`))?.status).toBe(404);
    });

    it("answers from the page a redirect landed on, never the hop", async () => {
      expect(await visit(`${url}/redirect`)).toEqual({
        status: 200,
        url: `${url}/landed`,
        headers: { "x-zone": "main-zone" },
      });
    });

    it("follows a redirect across sites", async () => {
      const seen = await visit(`${url}/elsewhere`);
      expect(seen?.url).toBe(`http://localhost:${port}/landed`);
      expect(seen?.headers).toEqual({ "x-zone": "main-zone" });
    });

    it("an iframe's document never answers for the page", async () => {
      expect((await visit(`${url}/with-frame`))?.headers).toEqual({ "x-zone": "main-zone" });
    });

    it("reports a header the response did not carry as null", async () => {
      expect((await visit(`${url}/no-header`))?.headers).toEqual({ "x-zone": null });
    });
  },
);
