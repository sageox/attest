import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EXTRACT_TEXT_EXPRESSION, pageTextSchema } from "../../src/executors/web-fast-extract.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// The text the one-request extract sends to the model, read from a real page.
describe.skipIf(!enabled)("EXTRACT_TEXT_EXPRESSION — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];

  beforeAll(async () => {
    stagehand = new Stagehand({
      env: "LOCAL",
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      disableAPI: true,
      disablePino: true,
      verbose: 0,
      localBrowserLaunchOptions: { executablePath: chromium.executablePath(), headless: true },
    });
    await stagehand.init();
    page = stagehand.context.pages()[0] as typeof page;
  }, 60_000);

  afterAll(async () => {
    await stagehand?.close();
  });

  const textOf = async (html: string) => {
    await page.goto("about:blank");
    await page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}`);
    return pageTextSchema.parse(await page.evaluate(EXTRACT_TEXT_EXPRESSION));
  };

  it("keeps table cells apart, one row per line", async () => {
    const page = await textOf(
      "<table><tr><th>Alert</th><th>Severity</th></tr><tr><td>High temperature</td><td>warning</td></tr></table>",
    );
    expect(page).toEqual({ text: "Alert | Severity\nHigh temperature | warning", opaque: false });
  });

  it("reports a page opaque when a cell's own text holds the separator", async () => {
    const page = await textOf("<table><tr><td>a | b</td><td>c</td></tr></table>");
    expect(page.opaque).toBe(true);
    const plain = await textOf("<p>a | b</p><table><tr><td>a</td><td>c</td></tr></table>");
    expect(plain.opaque).toBe(false);
  });

  it("shows a field's value in brackets, never a password, and skips hidden text", async () => {
    const page = await textOf(
      '<p>Name <input value="Sam"></p><p>Secret <input type="password" value="hunter2"></p><p style="display:none">gone</p>',
    );
    expect(page).toEqual({ text: "Name [Sam]\nSecret", opaque: false });
  });

  it("flags a page whose frame it cannot read", async () => {
    const page = await textOf('<p>Pay</p><iframe srcdoc="<p>Total 5</p>"></iframe>');
    expect(page.opaque).toBe(true);
  });
});
