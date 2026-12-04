import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

describe.skipIf(!enabled)("browser log — real Stagehand and Chromium", { timeout: 60_000 }, () => {
  let server: ReturnType<typeof createServer>;
  let url: string;
  let stagehand: Stagehand;
  let driver: ReturnType<typeof driverHandleFor>;

  const read = async () => {
    const log = driver.page.readBrowserLog;
    if (log === undefined) throw new Error("the launch seam offers no browser log");
    return log();
  };
  const refusals = async () =>
    (await read()).entries.filter((entry) => /Content Security Policy/i.test(entry.text));

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/strict") res.setHeader("content-security-policy", "connect-src 'self'");
      res.end("<p>fixture</p>");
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

  const blockedFetch = (target: string) =>
    `fetch(${JSON.stringify(target)}).then(() => 'sent', () => 'refused')`;

  it("records a Content Security Policy refusal, with the signature out of the text", async () => {
    await driver.page.goto(`${url}/strict`);
    await read();
    expect(
      await driver.page.evaluate(blockedFetch("https://bucket.test/o?X-Amz-Signature=secretsig")),
    ).toBe("refused");
    // Chromium may log one refusal more than once, so the count is not the claim.
    await expect.poll(async () => (await refusals()).length).toBeGreaterThan(0);
    const seen = await refusals();
    expect(seen.some((entry) => entry.text.includes("bucket.test"))).toBe(true);
    for (const entry of seen) expect(entry.text).not.toContain("secretsig");
  });

  // Each ends with a real refusal and waits for it: the log is ordered, so seeing that
  // one proves anything raised before it has already been delivered.
  it("a request the policy allows leaves no refusal", async () => {
    await driver.page.goto(`${url}/strict`);
    await read();
    await driver.page.evaluate("fetch('/same-origin').then(r => r.status)");
    await driver.page.evaluate(blockedFetch("https://control.test/o"));
    await expect.poll(async () => (await refusals()).length).toBeGreaterThan(0);
    for (const entry of await refusals()) expect(entry.text).toContain("control.test");
  });

  it("the page's own console.error is not in the browser log", async () => {
    await driver.page.goto(`${url}/strict`);
    await read();
    await driver.page.evaluate("console.error('Content Security Policy from the page')");
    await driver.page.evaluate(blockedFetch("https://control.test/o"));
    await expect.poll(async () => (await refusals()).length).toBeGreaterThan(0);
    for (const entry of await refusals()) expect(entry.text).not.toContain("from the page");
  });

  it("a refusal from before the first read is replayed", async () => {
    await driver.page.goto(`${url}/strict`);
    await driver.page.evaluate(blockedFetch("https://bucket.test/o"));
    await expect.poll(async () => (await refusals()).length).toBeGreaterThan(0);
  });
});
