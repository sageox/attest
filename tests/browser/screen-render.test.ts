import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createScreenExecutor, screenExecutor } from "../../src/executors/screen.js";
import { decodePngLuminance } from "../../src/publication/screens/png.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";
const SECRET = "tok_live_9f8e7d6c5b4a";

describe.skipIf(!enabled)("rendered email and terminal captures — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];
  let executor: Awaited<ReturnType<typeof createScreenExecutor>>;
  let root: string;
  let server: Server;
  let origin: string;
  const requested: string[] = [];
  const ctx = () => ({ signal: new AbortController().signal });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-screen-render-"));
    server = createServer((req, res) => {
      requested.push(req.url ?? "/");
      res.setHeader("content-type", "text/html");
      // An inline icon, because full Chromium otherwise fetches /favicon.ico
      // for this page after load. That request can arrive after a test clears
      // `requested`, and would look like the email reaching the network.
      res.end(
        '<!doctype html><title>Scenario</title><link rel="icon" href="data:,"><h1>The scenario\'s page</h1>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    origin = `http://127.0.0.1:${address.port}`;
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
    const browser = await createBrowserResource(
      async () => ({
        page: driverHandleFor(stagehand, page),
        filesystem: "shared",
        close: async () => stagehand.close(),
      }),
      { artifactsDir: root },
    );
    executor = await createScreenExecutor(
      {},
      createFixedSessionResources({ browser: browser.resource }, { MAIL_API_TOKEN: SECRET }),
    );
  }, 60_000);

  afterAll(async () => {
    await stagehand?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function image(outcome: { evidence?: { path: string }[] }) {
    const ref = outcome.evidence?.[0];
    if (!ref) throw new Error("the capture wrote no image");
    const decoded = decodePngLuminance(await readFile(join(root, ref.path)));
    if (!decoded) throw new Error("the capture is not a decodable PNG");
    return decoded;
  }

  async function renderEmail(html: string) {
    const outcome = await executor.execute(
      screenExecutor.actions.capture({ surface: "email", subject: "Code", html }),
      ctx(),
    );
    expect(outcome.status, JSON.stringify(outcome.diagnostics)).toBe("completed");
    return image(outcome);
  }

  async function expectDrawnAs(raw: string, reference: string) {
    const [drawn, expected] = [await renderEmail(raw), await renderEmail(reference)];
    expect([drawn.width, drawn.height]).toEqual([expected.width, expected.height]);
    expect(Buffer.from(drawn.luma).equals(Buffer.from(expected.luma))).toBe(true);
  }

  const MONO = 'style="font:20px monospace"';

  it("masksACodeSplitAcrossInlineTags", async () => {
    await expectDrawnAs(`<p ${MONO}>Code 832<b>491</b></p>`, `<p ${MONO}>Code •••<b>•••</b></p>`);
  }, 30_000);

  it("masksACodeDrawnOneDigitPerCell", async () => {
    // Indented like real email markup: cells and the whitespace between them
    // are separate containers, so the code arrives as "8 \n   3 ...".
    const cells = (digits: string[]) =>
      `<table ${MONO}>\n  <tr>\n    ${digits.map((d) => `<td>${d}</td>`).join("\n    ")}\n  </tr>\n</table>`;
    await expectDrawnAs(cells([..."832491"]), cells([..."••••••"]));
  }, 30_000);

  it("masksASecretSplitAcrossInlineTags", async () => {
    await expectDrawnAs(
      `<p ${MONO}>key tok_<i>live_9f8e</i>7d6c5b4a</p>`,
      `<p ${MONO}>key ••••<i>•••••••••</i>••••••••</p>`,
    );
  }, 30_000);

  it.each([
    ["script", "block"],
    ["script", "contents"],
    ["style", "block"],
    ["style", "contents"],
  ])(
    "hidesCssVisible%sTextWithDisplay%s",
    async (tag, display) => {
      // display:contents can paint text without an element box.
      const rules = `<style>[data-sensitive] { display:${display}!important }</style>`;
      const content =
        tag === "script"
          ? `832491 ${SECRET}`
          : `/* 832491 ${SECRET} */ p { color: rgb(120, 0, 0) }`;
      const element = (value: string) =>
        `<${tag} ${tag === "script" ? 'type="text/plain"' : ""} data-sensitive style="display:${value}!important">${content}</${tag}>`;
      await expectDrawnAs(
        `${rules}<body>${element(display)}<p>Message</p></body>`,
        `${rules}<body>${element("none")}<p>Message</p></body>`,
      );
    },
    30_000,
  );

  it.each([
    ["inline-blocks", 'style="display:inline-block"', ""],
    ["flex items", "", 'style="display:flex"'],
  ])(
    "masksASecretSplitAcrossTouching%s",
    async (_name, piece, row) => {
      const email = (head: string, tail: string) =>
        `<div ${MONO} ${row}><span ${piece}>${head}</span><span ${piece}>${tail}</span></div>`;
      await expectDrawnAs(email("tok_live_", "9f8e7d6c5b4a"), email("•".repeat(9), "•".repeat(12)));
    },
    30_000,
  );

  it.each([
    [
      "formatted flex items",
      (head: string, tail: string) =>
        `<div ${MONO} style="display:flex">\n  <span>${head}</span>\n  <span>${tail}</span>\n</div>`,
    ],
    [
      "a zero-size space",
      (head: string, tail: string) =>
        `<p ${MONO}>${head}<span style="font-size:0"> </span>${tail}</p>`,
    ],
  ])(
    "masksASecretSplitByWhitespaceTheLayoutDoesNotDraw: %s",
    async (_name, email) => {
      await expectDrawnAs(email("tok_live_", "9f8e7d6c5b4a"), email("•".repeat(9), "•".repeat(12)));
    },
    30_000,
  );

  it("hidesATitleTheEmailsCssDisplays", async () => {
    const rules = "<style>head, title { display:block }</style>";
    await expectDrawnAs(
      `${rules}<title>Code 832491 ${SECRET}</title><p>Message</p>`,
      `${rules}<title></title><p>Message</p>`,
    );
  }, 30_000);

  it("drawsNoTextTheEmailsCssGenerates", async () => {
    const body = `<p class="c" data-code="832491">Code</p>
      <ul><li>one</li></ul><ul class="s"><li>two</li></ul><ul><li style="list-style-type:'832491 '">three</li></ul>
      <p><q>quoted</q></p><ol class="x"><li>a</li></ol><ol class="r"><li>b</li></ol>`;
    await expectDrawnAs(
      `<style>
        .c::after { content: attr(data-code) !important; }
        li::marker { content: "832491 "; }
        ul.s { list-style-type: "832491 "; }
        q { quotes: "832" "491"; }
        @counter-style x { system: cyclic; symbols: "8"; suffix: "32491 "; }
        ol.x { list-style-type: x; }
        @media screen { ol.r { counter-reset: list-item 832490; } }
      </style>${body}`,
      body,
    );
  }, 30_000);

  it("masksTheAttributesABrowserDraws", async () => {
    await expectDrawnAs(
      '<input value=832491> <input placeholder="83 24 91"> <ol start=8324><li>x</li></ol>',
      '<input value=••••••> <input placeholder="•• •• ••"> <ol start=••••><li>x</li></ol>',
    );
  }, 30_000);

  it.each([
    ' shadowrootmode="closed"',
    '/shadowrootmode="closed"',
    '/SHADOWROOTMODE="open"',
    "/shadowrootmode='closed'",
    "/shadowrootmode=closed",
    "/shadowroot=closed",
  ])(
    "drawsNothingFromADeclarativeShadowRoot: %s",
    async (attributes) => {
      await expectDrawnAs(
        `<div><template${attributes}><p>832491</p></template></div><p>after</p>`,
        "<div></div><p>after</p>",
      );
    },
    30_000,
  );

  it("refusesMarkupWhoseShadowRootCannotBeNeutralized", async () => {
    const outcome = await executor.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Code",
        html: '<!-- --!><div><template/shadowrootmode="closed"><p>832491</p></template></div>',
      }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ captured: false });
    expect(outcome.evidence).toBeUndefined();
  });

  it("rendersAnEmailOfflineWithoutScriptsAndLeavesTheScenarioPageInCharge", async () => {
    await page.goto(`${origin}/scenario`);
    requested.length = 0;
    const outcome = await executor.execute(
      screenExecutor.actions.capture({
        surface: "email",
        key: "sign-in-code",
        subject: "Your code: 832 491",
        html: `<html><head>
          <meta http-equiv="refresh" content="0;url=${origin}/refresh">
          <link rel="stylesheet" href="${origin}/style.css">
          </head><body style="background:#fff">
          <img src="${origin}/logo.png" width="120" height="40">
          <h1>Your code</h1><p style="font-size:40px">832 491</p>
          <script>document.body.style.background = "#000";</script>
          <script src="${origin}/app.js"></script>
          </body></html>`,
      }),
      ctx(),
    );
    expect(outcome.status, JSON.stringify(outcome.diagnostics)).toBe("completed");
    const shot = await image(outcome);
    expect(shot.width).toBe(640);
    expect(outcome.subAction?.page?.viewport).toEqual({ width: 640, height: shot.height });
    // The inline script never ran: the page is still white, not black.
    expect(shot.luma[Math.floor(shot.height - 2) * shot.width + 5]).toBeGreaterThan(240);
    expect(requested).toEqual([]);
    expect(page.url()).toBe(`${origin}/scenario`);
    expect(stagehand.context.activePage()).toBe(page);
    expect(stagehand.context.pages()).toHaveLength(1);
  }, 30_000);

  it("widensTheCaptureForAnEmailBuiltWiderThanItsLayoutWidth", async () => {
    const outcome = await executor.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Weekly digest",
        html: '<table width="760" style="width:760px"><tr><td>Digest</td></tr></table>',
      }),
      ctx(),
    );
    // The table plus the body's default 8 px left margin, not cut at 640.
    expect((await image(outcome)).width).toBe(768);
  }, 30_000);

  it("rendersATerminalAsADarkPanelSizedByItsCells", async () => {
    const outcome = await executor.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme status",
        text: "Signed in\n  team  Team A\n",
        columns: 60,
        rows: 10,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    const shot = await image(outcome);
    expect(outcome.subAction?.page?.viewport).toEqual({ width: 60, height: 10 });
    // 10 rows of 18 px plus 12 px padding top and bottom.
    expect(shot.height).toBe(204);
    expect(shot.width).toBeGreaterThan(60 * 6);
    expect(shot.luma[(shot.height - 2) * shot.width + (shot.width - 2)]).toBeLessThan(40);
    expect(stagehand.context.activePage()).toBe(page);
  }, 30_000);
});
