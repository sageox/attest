import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { WEB_CAPTURE_UNSETTLED, WEB_GOTO_UNSETTLED } from "../../src/executors/web-capture.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { decodePngLuminance } from "../../src/publication/screens/png.js";
import { createBrowserResource } from "../../src/runtime/resources.js";
import { type WaitFixtures, startWaitFixtures } from "../helpers/web-wait-fixtures.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// What a step may wait for and what it must not: content that is on its way (a fetch, a
// skeleton, a fade-in) holds the screenshot; activity that never ends (polling, a stream, a
// dev server's socket) does not. Every page stamps when its pixels were final and how often
// its click handler ran, so nothing here is judged by timing alone.
describe.skipIf(!enabled)("what a web step waits for — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];
  let executor: Awaited<ReturnType<typeof createWebExecutor>>;
  let root: string;
  let fixtures: WaitFixtures;
  const ctx = () => ({ signal: new AbortController().signal });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-wait-"));
    fixtures = await startWaitFixtures();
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
    fixtures?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  interface Outcome {
    status: string;
    evidence?: { kind: string; path: string }[];
    diagnostics?: { code: string; detail?: unknown }[];
  }

  // Luminance at a fraction of the viewport: 0 black, 255 white.
  async function lumaAt(outcome: Outcome, fx: number, fy: number): Promise<number> {
    const ref = outcome.evidence?.find((evidence) => evidence.kind === "screenshot");
    if (!ref) throw new Error("the action wrote no screenshot");
    const image = decodePngLuminance(await readFile(join(root, ref.path)));
    if (!image) throw new Error("the screenshot is not a decodable PNG");
    return (
      image.luma[Math.floor(fy * image.height) * image.width + Math.floor(fx * image.width)] ?? -1
    );
  }
  const loadContent = (outcome: Outcome) => lumaAt(outcome, 0.25, 0.25);
  const clickContent = (outcome: Outcome) => lumaAt(outcome, 0.75, 0.25);

  const pending = (outcome: Outcome): string[] =>
    (outcome.diagnostics ?? [])
      .filter((d) => d.code === WEB_CAPTURE_UNSETTLED)
      .flatMap((d) => z.object({ capped: z.array(z.string()) }).parse(d.detail).capped);

  const stamps = z.strictObject({ clicks: z.number().int(), final: z.number().nullable() });
  async function pageStamps() {
    return stamps.parse(
      JSON.parse(
        await page.evaluate<string>(
          "JSON.stringify({clicks:window.__clicks||0,final:window.__clickFinalAt||null})",
        ),
      ),
    );
  }

  const open = (name: string) =>
    executor.execute(webExecutor.actions.goto(fixtures.url(name)), ctx());
  const press = () => executor.execute(webExecutor.actions.click("#b"), ctx());

  it.each(["spa-fetch", "spa-chain", "spa-fade", "spa-skeleton", "mount-gap-150", "mount-gap-400"])(
    "aGotoScreenshotShowsContentThatArrivedAfterLoad (%s)",
    async (name) => {
      const outcome = await open(name);
      expect(outcome.status).toBe("completed");
      expect(await loadContent(outcome)).toBeLessThan(16);
      expect(pending(outcome)).toEqual([]);
      expect((outcome.diagnostics ?? []).filter((d) => d.code === WEB_GOTO_UNSETTLED)).toEqual([]);
    },
    30_000,
  );

  it.each(["click-fetch", "click-skeleton", "click-fade"])(
    "aClickScreenshotShowsWhatTheClickEventuallyDrew (%s)",
    async (name) => {
      expect((await open(name)).status).toBe("completed");
      const outcome = await press();
      expect(outcome.status).toBe("completed");
      expect(await clickContent(outcome)).toBeLessThan(16);
      expect((await pageStamps()).clicks).toBe(1);
      expect(pending(outcome)).toEqual([]);
    },
    30_000,
  );

  // A page that is done but never quiet. Before, each of these spent a full cap per step:
  // Chromium never signals `networkIdle` for them, and a poll kept the quiet clock at zero.
  it.each(["bg-poll200", "bg-pollslow", "bg-ws", "bg-sse", "bg-animinf", "bg-animlong"])(
    "activityThatNeverEndsIsNotWaitedFor (%s)",
    async (name) => {
      const opened = await open(name);
      expect(opened.status).toBe("completed");
      expect(await loadContent(opened)).toBeLessThan(16);
      expect(pending(opened).filter((c) => c !== "long-animations")).toEqual([]);
      const clicked = await press();
      expect(clicked.status).toBe("completed");
      expect(await clickContent(clicked)).toBeLessThan(16);
      expect((await pageStamps()).clicks).toBe(1);
      expect(pending(clicked).filter((c) => c !== "long-animations")).toEqual([]);
    },
    30_000,
  );

  it.each(["spa-graphql", "spa-slow-fetch"])(
    "aGotoWaitsForEveryDistinctCallAndForAGenuinelySlowOne (%s)",
    async (name) => {
      // spa-graphql: five different POSTs to one URL, the fifth slow; only the body tells
      // it from a poll. spa-slow-fetch: one 3 s fetch, inside the 5 s a goto allows.
      const outcome = await open(name);
      expect(outcome.status).toBe("completed");
      expect(await loadContent(outcome)).toBeLessThan(16);
      expect(pending(outcome)).toEqual([]);
      expect((outcome.diagnostics ?? []).filter((d) => d.code === WEB_GOTO_UNSETTLED)).toEqual([]);
    },
    30_000,
  );

  it("aClickWaitsForTheFifthDistinctCallToOneUrl", async () => {
    expect((await open("click-graphql")).status).toBe("completed");
    const outcome = await press();
    expect(outcome.status).toBe("completed");
    expect(await clickContent(outcome)).toBeLessThan(16);
    expect(pending(outcome)).toEqual([]);
  }, 30_000);

  it("aRequestHeldOpenSinceLoadCapsTheGotoOnceSaysSoAndNeverHoldsALaterStep", async () => {
    // A long poll is an ordinary fetch that is never answered: the goto cannot tell it from
    // slow content, so it waits out the navigation cap and reports it. The click that follows
    // began after the request did, so it does not wait for it again.
    const opened = await open("bg-hmr");
    expect(opened.status).toBe("completed");
    expect(pending(opened)).toEqual(["network"]);
    const clicked = await press();
    expect(clicked.status).toBe("completed");
    expect(await clickContent(clicked)).toBeLessThan(16);
    expect(pending(clicked)).toEqual([]);
  }, 30_000);

  it.each(["btn-late", "btn-disabled", "btn-handler-script", "btn-handler-timer"])(
    "aButtonThatIsNotReadyWhenThePageIsStillGetsExactlyOneClick (%s)",
    async (name) => {
      expect((await open(name)).status).toBe("completed");
      const outcome = await press();
      expect(outcome.status).toBe("completed");
      expect((await pageStamps()).clicks).toBe(1);
      expect(await clickContent(outcome)).toBeLessThan(16);
    },
    30_000,
  );
});
