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
import {
  DEFAULT_BUSY_SELECTORS,
  WEB_CAPTURE_UNSETTLED,
  settleExpression,
  settleStateFrom,
} from "../../src/executors/web-capture.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { decodePngLuminance } from "../../src/publication/screens/png.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// A white page whose top-left quadrant is a black box; a dev badge covers the bottom-right
// quadrant in black and an infinite pulse runs throughout. `#fade` (300 ms) and `#load` (a
// 400 ms skeleton) sit well inside their settle caps (1 s, 2 s), so a loaded machine still
// settles them.
const PAGE = `<!doctype html><title>Team</title>
<style>
  html, body { margin: 0; background: #fff; }
  #box { position: fixed; left: 0; top: 0; width: 50vw; height: 50vh; background: #000; }
  #box.hidden { display: none; }
  .fading { animation: fade 300ms linear both; }
  @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
  .ticking { animation: fade 400ms linear 800ms both; }
  .confetti { position: fixed; left: 50vw; top: 10px; width: 4px; height: 4px; background: #f00; animation: fall 3s linear; }
  @keyframes fall { to { transform: translateY(40vh); } }
  .pulse { position: fixed; left: 50vw; top: 0; width: 4px; height: 4px; animation: pulse 1s infinite; }
  @keyframes pulse { 50% { opacity: 0.3; } }
  nextjs-portal { position: fixed; left: 50vw; top: 50vh; width: 50vw; height: 50vh; background: #000; display: block; }
</style>
<div class="pulse"></div>
<div id="box" class="hidden"></div>
<div id="skeleton" aria-busy="true" style="position:fixed;left:0;top:60vh;width:100px;height:20px;background:#eee" hidden></div>
<button id="fade" style="position:fixed;right:0;top:0">Fade</button>
<button id="load" style="position:fixed;right:0;top:40px">Load</button>
<button id="celebrate" style="position:fixed;right:0;top:80px">Celebrate</button>
<button id="tick" style="position:fixed;right:0;top:120px">Tick</button>
<button id="tick-only" style="position:fixed;right:0;top:160px">Tick only</button>
<nextjs-portal></nextjs-portal>
<script>
  var box = document.getElementById("box");
  var skeleton = document.getElementById("skeleton");
  document.getElementById("fade").onclick = function () {
    box.className = "fading";
  };
  function confetti() {
    var piece = document.createElement("div");
    piece.className = "confetti";
    document.body.appendChild(piece);
  }
  document.getElementById("celebrate").onclick = function () {
    box.className = "";
    confetti();
  };
  document.getElementById("tick-only").onclick = function () {
    box.className = "ticking";
  };
  document.getElementById("tick").onclick = function () {
    box.className = "ticking";
    confetti();
  };
  document.getElementById("load").onclick = function () {
    skeleton.hidden = false;
    setTimeout(function () { skeleton.hidden = true; box.className = ""; }, 400);
  };
</script>`;

// White cards on a white page, so any colored pixel beside one in a screenshot is the
// highlight outline.
const ROOM = `<!doctype html><title>Room</title>
<style>
  html, body { margin: 0; background: #fff; }
  .card { position: absolute; left: 120px; width: 200px; height: 40px; background: #fff; color: #fff; }
  #role { top: 1600px; }
  #agents { top: 1680px; }
</style>
<div style="height: 4000px"></div>
<div id="role" class="card">Admin</div>
<div id="agents" class="card">No agents connected</div>`;

function listen(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/room" ? ROOM : PAGE);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    }),
  );
}

describe.skipIf(!enabled)("settled, overlay-free evidence screenshots — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];
  let executor: Awaited<ReturnType<typeof createWebExecutor>>;
  let root: string;
  let app: { server: Server; origin: string };
  const ctx = () => ({ signal: new AbortController().signal });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-capture-"));
    app = await listen();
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
    app?.server.closeAllConnections();
    if (app) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  // Luminance: 0 black, 255 white.
  async function shotAt(outcome: { evidence?: { kind: string; path: string }[] }) {
    const ref = outcome.evidence?.find((evidence) => evidence.kind === "screenshot");
    if (!ref) throw new Error("the action wrote no screenshot");
    const image = decodePngLuminance(await readFile(join(root, ref.path)));
    if (!image) throw new Error("the screenshot is not a decodable PNG");
    return (fx: number, fy: number) =>
      image.luma[Math.floor(fy * image.height) * image.width + Math.floor(fx * image.width)] ?? -1;
  }

  async function freshPage() {
    await page.goto(`${app.origin}/team`);
    await page.waitForLoadState("load");
  }

  it("waitsForAFadeInToFinishAndNeverForAnInfinitePulse", async () => {
    await freshPage();
    const outcome = await executor.execute(webExecutor.actions.click("#fade"), ctx());
    expect(outcome.status).toBe("completed");
    const at = await shotAt(outcome);
    expect(at(0.25, 0.25)).toBeLessThan(16);
    // The pulse is infinite and never awaited, so nothing was capped.
    expect((outcome.diagnostics ?? []).filter((d) => d.code === WEB_CAPTURE_UNSETTLED)).toEqual([]);
  }, 30_000);

  it("waitsOutABusySkeletonBeforeTheScreenshot", async () => {
    await freshPage();
    const outcome = await executor.execute(webExecutor.actions.click("#load"), ctx());
    expect(outcome.status).toBe("completed");
    const at = await shotAt(outcome);
    expect(at(0.25, 0.25)).toBeLessThan(16);
  }, 30_000);

  // Stops the page's animation clock (CDP `Animation.setPlaybackRate` 0), so every animation the
  // click starts stays at its first frame and the read is deterministic on a slow machine.
  async function settleReadWithClockStopped(selector: string, seekMs?: number) {
    await page.sendCDP("Animation.enable");
    await page.sendCDP("Animation.setPlaybackRate", { playbackRate: 0 });
    try {
      await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      // Two frames let the new CSS animations leave pending and resolve their clocks.
      await page.evaluate(
        "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
      );
      if (seekMs !== undefined)
        await page.evaluate(
          `document.getAnimations().forEach((a) => { a.currentTime = ${seekMs}; })`,
        );
      const state = settleStateFrom(await page.evaluate(settleExpression(DEFAULT_BUSY_SELECTORS)));
      const opacity = Number(
        await page.evaluate<string>("getComputedStyle(document.getElementById('box')).opacity"),
      );
      return { state, opacity };
    } finally {
      await page.sendCDP("Animation.setPlaybackRate", { playbackRate: 1 });
    }
  }

  it("countsAStartedThreeSecondAnimationAsLongNotAsAWait", async () => {
    await freshPage();
    const { state } = await settleReadWithClockStopped("#celebrate");
    expect(state).toEqual({ ready: true, busy: 0, animating: 0, long: 1 });
  }, 30_000);

  it("stillWaitsForAShortEntranceWhileItIsInItsDelay", async () => {
    await freshPage();
    // A 0.4 s fade behind a 0.8 s delay: its endTime (1.2 s) is over the cap, its
    // run is not. Judged by endTime it would be `long` and photographed while
    // still invisible; in its delay it is waited for, so the frame is unchanged.
    const inDelay = await settleReadWithClockStopped("#tick");
    expect(inDelay.opacity).toBe(0);
    expect(inDelay.state).toEqual({ ready: true, busy: 0, animating: 1, long: 1 });
  }, 30_000);

  it("stillWaitsForAShortEntranceOnceItsFadeHasStarted", async () => {
    await freshPage();
    // 1 s in: past the 0.8 s delay, halfway through the 0.4 s fade. An endTime
    // rule would call it long here too and stop the wait mid-fade.
    const midFade = await settleReadWithClockStopped("#tick-only", 1_000);
    expect(midFade.opacity).toBeGreaterThan(0.4);
    expect(midFade.opacity).toBeLessThan(0.6);
    expect(midFade.state).toEqual({ ready: true, busy: 0, animating: 1, long: 0 });
  }, 30_000);

  it("hidesTheDevBadgeInTheScreenshotOnlyAndLeavesThePageAsItWas", async () => {
    await freshPage();
    const sheetsBefore = await page.evaluate<number>("document.adoptedStyleSheets.length");
    const outcome = await executor.execute(webExecutor.actions.click("#fade"), ctx());
    const at = await shotAt(outcome);
    expect(at(0.75, 0.75)).toBeGreaterThan(240);
    expect(await page.evaluate<number>("document.adoptedStyleSheets.length")).toBe(sheetsBefore);
    expect(
      await page.evaluate<string>(
        "getComputedStyle(document.querySelector('nextjs-portal')).display",
      ),
    ).toBe("block");
  }, 30_000);

  describe("highlight on inspect", () => {
    const schema = z.strictObject({ text: z.string() });
    const record = z.array(
      z.strictObject({ selector: z.string().min(1), matched: z.number().int().nonnegative() }),
    );
    const inspect = (highlight?: string | string[]) =>
      webExecutor.actions.inspect("#role", {
        project: "el => ({text: el.textContent})",
        schema: z.toJSONSchema(schema),
        ...(highlight === undefined ? {} : { highlight }),
      });
    const box = z.strictObject({
      left: z.number(),
      top: z.number(),
      height: z.number(),
      viewport: z.number(),
      dpr: z.number(),
    });
    const boxOf = async (selector: string) =>
      box.parse(
        JSON.parse(
          await page.evaluate<string>(
            `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return JSON.stringify({ left: r.left, top: r.top, height: r.height, viewport: innerHeight, dpr: devicePixelRatio }); })()`,
          ),
        ),
      );
    async function pixels(outcome: { evidence?: { kind: string; path: string }[] }, dpr: number) {
      const ref = outcome.evidence?.find((evidence) => evidence.kind === "screenshot");
      if (!ref) throw new Error("the action wrote no screenshot");
      const image = decodePngLuminance(await readFile(join(root, ref.path)));
      if (!image) throw new Error("the screenshot is not a decodable PNG");
      return (x: number, y: number) =>
        image.luma[Math.floor(y * dpr) * image.width + Math.floor(x * dpr)] ?? -1;
    }
    // The outline is 3px wide, 2px off the box: CSS pixels 2 to 5 left of it.
    const outlineAt = (at: (x: number, y: number) => number, b: z.infer<typeof box>) =>
      at(b.left - 4, b.top + b.height / 2);
    const besideAt = (at: (x: number, y: number) => number, b: z.infer<typeof box>) =>
      at(b.left - 20, b.top + b.height / 2);

    async function freshRoom() {
      await page.goto(`${app.origin}/room`);
      await page.waitForLoadState("load");
    }

    it("outlinesTheElementInTheScreenshotScrolledIntoViewAndRemovesItAfter", async () => {
      await freshRoom();
      const sheetsBefore = await page.evaluate<number>("document.adoptedStyleSheets.length");
      const outcome = await executor.execute(inspect("#role"), ctx());
      expect(outcome.status).toBe("completed");
      expect(record.parse(outcome.subAction?.highlight)).toEqual([
        { selector: "#role", matched: 1 },
      ]);
      const role = await boxOf("#role");
      expect(role.top).toBeGreaterThan(0);
      expect(role.top + role.height).toBeLessThan(role.viewport);
      const at = await pixels(outcome, role.dpr);
      expect(outlineAt(at, role)).toBeLessThan(160);
      expect(besideAt(at, role)).toBeGreaterThan(240);
      expect(await page.evaluate<number>("document.adoptedStyleSheets.length")).toBe(sheetsBefore);
      expect(
        await page.evaluate<string>(
          "getComputedStyle(document.querySelector('#role')).outlineStyle",
        ),
      ).toBe("none");
      const next = await executor.execute(inspect(), ctx());
      expect(next.subAction?.highlight).toBeUndefined();
      expect(outlineAt(await pixels(next, role.dpr), role)).toBeGreaterThan(240);
    }, 30_000);

    it("outlinesEveryElementOfASelectorList", async () => {
      await freshRoom();
      const outcome = await executor.execute(inspect(["#role", "#agents"]), ctx());
      expect(outcome.status).toBe("completed");
      expect(record.parse(outcome.subAction?.highlight)).toEqual([
        { selector: "#role", matched: 1 },
        { selector: "#agents", matched: 1 },
      ]);
      const role = await boxOf("#role");
      const agents = await boxOf("#agents");
      expect(agents.top + agents.height).toBeLessThan(agents.viewport);
      const at = await pixels(outcome, role.dpr);
      expect(outlineAt(at, role)).toBeLessThan(160);
      expect(outlineAt(at, agents)).toBeLessThan(160);
    }, 30_000);

    it("leavesNoOutlineOnThePageWhenScrollingToTheMatchThrows", async () => {
      await freshRoom();
      await page.evaluate(
        "Element.prototype.scrollIntoView = function () { throw new Error('scrolling refused'); }",
      );
      const sheetsBefore = await page.evaluate<number>("document.adoptedStyleSheets.length");
      const outcome = await executor.execute(inspect("#role"), ctx());
      expect(outcome.status).toBe("completed");
      expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
      expect(record.parse(outcome.subAction?.highlight)).toEqual([
        { selector: "#role", matched: 1 },
      ]);
      expect(await page.evaluate<number>("document.adoptedStyleSheets.length")).toBe(sheetsBefore);
    }, 30_000);

    it("stillTakesTheScreenshotWhenTheSelectorMatchesNothing", async () => {
      await freshRoom();
      const sheetsBefore = await page.evaluate<number>("document.adoptedStyleSheets.length");
      const outcome = await executor.execute(inspect(["#nobody-here", "##not a selector"]), ctx());
      expect(outcome.status).toBe("completed");
      expect(outcome.evidence?.map((ref) => ref.kind)).toEqual(["screenshot"]);
      expect(record.parse(outcome.subAction?.highlight)).toEqual([
        { selector: "#nobody-here", matched: 0 },
        { selector: "##not a selector", matched: 0 },
      ]);
      expect(await page.evaluate<number>("document.adoptedStyleSheets.length")).toBe(sheetsBefore);
    }, 30_000);
  });
});
