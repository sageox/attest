import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";
// Drops the browser's own favicon fetch: Chromium makes it after the load, and on a loaded
// Linux runner it lands in a cursor's window despite the fixture's inline icon.
const pageRequests = (seen: readonly { url: string }[]) =>
  seen.filter((request) => new URL(request.url).pathname !== "/favicon.ico");

describe.skipIf(!enabled)(
  "click response cursor — real Stagehand and Chromium",
  { timeout: 60_000 },
  () => {
    let server: ReturnType<typeof createServer>;
    let url: string;
    let reactStatus = 202;
    // An earlier POST /rooms/react the page sends on load, held until the test
    // releases it, so its response can land while a later cursor waits.
    let releaseEarly: () => void = () => {};
    let earlyHeld: Promise<void> = Promise.resolve();
    let stagehand: Stagehand;
    let driver: ReturnType<typeof driverHandleFor>;
    const signal = () => new AbortController().signal;
    const REACT = { method: "POST", urlPath: "/rooms/react" };

    beforeAll(async () => {
      server = createServer(async (req, res) => {
        for await (const _ of req) {
          // drain the body
        }
        if (req.url === "/rooms/react" && req.method === "POST") {
          const early = req.headers["x-early"] === "1";
          if (early) await earlyHeld;
          res.statusCode = early ? 299 : reactStatus;
          res.end("{}");
          return;
        }
        if (req.url === "/rooms/other" && req.method === "POST") {
          res.end("{}");
          return;
        }
        res.setHeader("content-type", "text/html");
        // An inline icon: full Chromium otherwise fetches /favicon.ico after
        // load, and that late request lands in a response cursor's window.
        res.end(`<link rel="icon" href="data:,"><p>fixture</p><script>
          if (location.hash === '#early')
            fetch('/rooms/react', { method: 'POST', headers: { 'x-early': '1' }, body: '{}' });
          </script>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      url = `http://127.0.0.1:${address.port}/`;
    });

    beforeEach(async () => {
      reactStatus = 202;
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
      releaseEarly();
      driver?.dispose();
      await stagehand?.close();
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const fetchFromPage = (path: string) =>
      driver.page.evaluate(
        `fetch(${JSON.stringify(path)}, { method: 'POST', body: '{}' }).then(r => r.status)`,
      );

    it.each([202, 403])(
      "reads the %i of a request the page made after it opened",
      async (status) => {
        reactStatus = status;
        await driver.page.goto(url);
        const cursor = driver.page.watchResponses?.(REACT);
        if (cursor === undefined) throw new Error("the launch seam offers no response cursor");
        try {
          await fetchFromPage("/rooms/react");
          await expect(cursor.wait(10_000, signal())).resolves.toEqual({
            matched: true,
            status,
            failed: false,
          });
        } finally {
          cursor.close();
        }
      },
    );

    it("reads a named field of the JSON body the page really sent", async () => {
      await driver.page.goto(url);
      const cursor = driver.page.watchResponses?.({ ...REACT, requestFields: ["terms_version"] });
      if (cursor === undefined) throw new Error("the launch seam offers no response cursor");
      try {
        await driver.page.evaluate(
          `fetch('/rooms/react', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ terms_version: 'v3', other: 'kept out' }) }).then(r => r.status)`,
        );
        await expect(cursor.wait(10_000, signal())).resolves.toEqual({
          matched: true,
          status: 202,
          failed: false,
          requestFields: { terms_version: "v3" },
        });
      } finally {
        cursor.close();
      }
    });

    it("lists a different request, never matching it", async () => {
      await driver.page.goto(url);
      const cursor = driver.page.watchResponses?.(REACT);
      if (cursor === undefined) throw new Error("the launch seam offers no response cursor");
      try {
        await fetchFromPage("/rooms/other");
        const answer = await cursor.wait(1_000, signal());
        expect(answer.matched).toBe(false);
        expect(answer.matched ? [] : pageRequests(answer.seen)).toEqual([
          { method: "POST", url: `${url}rooms/other`, status: 200 },
        ]);
      } finally {
        cursor.close();
      }
    });

    it("never takes the response of a request issued before it opened", async () => {
      earlyHeld = new Promise<void>((resolve) => {
        releaseEarly = resolve;
      });
      await driver.page.goto(`${url}#early`);
      const cursor = driver.page.watchResponses?.(REACT);
      if (cursor === undefined) throw new Error("the launch seam offers no response cursor");
      try {
        const waiting = cursor.wait(2_000, signal());
        releaseEarly();
        const answer = await waiting;
        expect(answer.matched ? answer : { ...answer, seen: pageRequests(answer.seen) }).toEqual({
          matched: false,
          started: false,
          seen: [],
        });
      } finally {
        cursor.close();
      }
    });
  },
);
