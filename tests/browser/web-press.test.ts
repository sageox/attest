import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

const seenSchema = z.array(
  z.strictObject({
    type: z.string(),
    key: z.string(),
    code: z.string(),
    keyCode: z.number(),
    trusted: z.boolean(),
  }),
);

const FIXTURE = `<!doctype html>
<button id="first">first</button><button id="second">second</button>
<input id="field">
<form id="form" action="/submitted"><input id="in-form" name="q"></form>
<script>
  window.seen = [];
  window.clicks = [];
  for (const type of ['keydown', 'keypress', 'keyup'])
    document.addEventListener(type, (e) => {
      window.seen.push({ type: e.type, key: e.key, code: e.code, keyCode: e.keyCode, trusted: e.isTrusted });
    });
  for (const b of document.querySelectorAll('button'))
    b.addEventListener('click', () => window.clicks.push(b.id));
</script>`;

describe.skipIf(!enabled)("web.press — real Stagehand and Chromium", { timeout: 60_000 }, () => {
  let server: ReturnType<typeof createServer>;
  let url: string;
  let stagehand: Stagehand;
  let driver: ReturnType<typeof driverHandleFor>;
  const press = async (key: string) => {
    const send = driver.page.press;
    if (send === undefined) throw new Error("the launch seam offers no key press");
    await send(key, new AbortController().signal);
  };
  const seen = async () => seenSchema.parse(await driver.page.evaluate("window.seen"));

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(FIXTURE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind");
    url = `http://127.0.0.1:${address.port}/`;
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
    await driver.page.goto(url);
  }, 60_000);

  afterEach(async () => {
    driver?.dispose();
    await stagehand?.close();
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("a bare letter reaches a keydown listener as that key, and is trusted", async () => {
    await press("j");
    expect(await seen()).toEqual([
      { type: "keydown", key: "j", code: "KeyJ", keyCode: 74, trusted: true },
      { type: "keypress", key: "j", code: "KeyJ", keyCode: 106, trusted: true },
      { type: "keyup", key: "j", code: "KeyJ", keyCode: 74, trusted: true },
    ]);
  });

  it("Stagehand's own keyPress leaves event.key empty, which is why it is not used", async () => {
    await stagehand.context.pages()[0].keyPress("j");
    const down = (await seen()).find((e) => e.type === "keydown");
    expect(down?.key).not.toBe("j");
  });

  it("types a letter into a focused field", async () => {
    await driver.page.evaluate("document.getElementById('field').focus()");
    await press("j");
    expect(await driver.page.evaluate("document.getElementById('field').value")).toBe("j");
  });

  it("Space activates the focused button", async () => {
    await driver.page.evaluate("document.getElementById('second').focus()");
    await press(" ");
    expect(await driver.page.evaluate("window.clicks")).toEqual(["second"]);
  });

  it("Tab moves focus and draws :focus-visible", async () => {
    await press("Tab");
    expect(
      await driver.page.evaluate(
        "[document.activeElement.id, document.activeElement.matches(':focus-visible')]",
      ),
    ).toEqual(["first", true]);
  });

  it("Enter submits the focused form", async () => {
    await driver.page.evaluate("document.getElementById('in-form').focus()");
    await press("Enter");
    await expect.poll(() => driver.page.url()).toContain("/submitted");
  });

  it("Escape arrives as a named key with no character", async () => {
    await press("Escape");
    expect((await seen()).map((e) => [e.type, e.key])).toEqual([
      ["keydown", "Escape"],
      ["keyup", "Escape"],
    ]);
  });
});
