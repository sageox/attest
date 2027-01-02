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

  it("joins text nodes as the page does, adding no space of its own", async () => {
    await page.goto("about:blank");
    // What a framework renders for "Total: ${price}" and for a formatted number.
    await page.evaluate(`(() => {
      const p = document.createElement('p');
      p.append(document.createTextNode('Total: $'), document.createTextNode('12.99'));
      const q = document.createElement('p');
      q.innerHTML = 'Count <span>1</span><span>,234</span> items';
      document.body.replaceChildren(p, q);
    })()`);
    const read = pageTextSchema.parse(await page.evaluate(EXTRACT_TEXT_EXPRESSION));
    expect(read).toEqual({ text: "Total: $12.99\nCount 1,234 items", opaque: false });
  });

  it("reads text directly inside a display: contents element", async () => {
    const read = await textOf('<p>Status</p><div style="display:contents">Shipped</div>');
    expect(read).toEqual({ text: "Status\nShipped", opaque: false });
  });

  it.each([
    ["an image with alt text", '<p>Status <img alt="Shipped" src="data:,"></p>'],
    ["a labelled svg", '<p>Status <svg aria-label="Shipped" width="8" height="8"></svg></p>'],
    ["a role=img label", '<p>Status <span role="img" aria-label="Shipped"></span></p>'],
    ["a textless labelled element", '<p>Status <span aria-label="Shipped"></span></p>'],
    ["text-transform", '<p style="text-transform:uppercase">shipped</p>'],
    ["generated content", "<style>.m::before{content:'$'}</style><p class=\"m\">12.99</p>"],
    ["preformatted text", '<p style="white-space:pre">a   b</p>'],
    [
      "a list with several options selected",
      "<select multiple><option selected>A</option><option selected>B</option></select>",
    ],
    [
      "a merged table cell",
      '<table><tr><td colspan="2">All</td></tr><tr><td>a</td><td>b</td></tr></table>',
    ],
    [
      "a cell spanning rows",
      '<table><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr></table>',
    ],
  ])("reports a page opaque when it shows %s", async (_name, html) => {
    expect((await textOf(html)).opaque).toBe(true);
  });

  it("is not opaque for a decorative image or an icon-font glyph", async () => {
    const read = await textOf(
      '<style>.i::before{content:\'\\f101\'}</style><p>Paid <img alt="" src="data:,"><i class="i"></i></p>',
    );
    expect(read).toEqual({ text: "Paid", opaque: false });
  });

  it("breaks lines at <br> and between flex items, and nowhere inside a line", async () => {
    const read = await textOf(
      '<p>one<br>two</p><div style="display:flex"><span>Total</span><span>$5</span></div><p>a<b style="display:inline-block">b</b>c</p>',
    );
    expect(read).toEqual({ text: "one\ntwo\nTotal\n$5\nabc", opaque: false });
  });

  it("leaves out what the page does not show", async () => {
    const read = await textOf(
      '<p>seen</p><p style="display:none">a</p><p style="visibility:hidden">b<span style="visibility:visible"> kept</span></p><p style="opacity:0">c</p><details><summary>More</summary><p>d</p></details><script>var e</script>',
    );
    expect(read).toEqual({ text: "seen\nkept\nMore", opaque: false });
  });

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

  it("sends a textarea's current text only, not the text it started with", async () => {
    await page.goto("about:blank");
    await page.evaluate(`(() => {
      document.body.innerHTML = '<p>Note <textarea>Old</textarea></p>';
      document.querySelector('textarea').value = 'New';
    })()`);
    const read = pageTextSchema.parse(await page.evaluate(EXTRACT_TEXT_EXPRESSION));
    expect(read).toEqual({ text: "Note [New]", opaque: false });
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
