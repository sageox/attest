import { createServer } from "node:http";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  driverHandleFor,
  initScenarioPage,
  stagehandOptionsFor,
} from "../../src/backends/shuru/guest/stagehand-launch.js";
import { DEVICE_PROFILES, type DeviceProfileName } from "../../src/contracts/device-profile.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// What the microVM's headless Chromium reports: no input device at all. The
// developer machine running this test has a mouse, so without it a desktop
// profile would pass on the host's own pointer and prove nothing.
const GUEST_LIKE_NO_INPUT =
  "--blink-settings=primaryHoverType=1,availableHoverTypes=1,primaryPointerType=1,availablePointerTypes=1";

const factsSchema = z.strictObject({
  finePointerAndHover: z.boolean(),
  coarsePointer: z.boolean(),
  hoverNone: z.boolean(),
  pointerNone: z.boolean(),
  userAgent: z.string(),
  innerWidth: z.number(),
  innerHeight: z.number(),
  maxTouchPoints: z.number(),
  hasTouchEvents: z.boolean(),
});

const FACTS_EXPRESSION = `({
  finePointerAndHover: matchMedia('(hover: hover) and (pointer: fine)').matches,
  coarsePointer: matchMedia('(pointer: coarse)').matches,
  hoverNone: matchMedia('(hover: none)').matches,
  pointerNone: matchMedia('(pointer: none)').matches,
  userAgent: navigator.userAgent,
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  maxTouchPoints: navigator.maxTouchPoints,
  hasTouchEvents: 'ontouchstart' in window,
})`;

const RESPONSIVE_PAGE =
  '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>device</title><p>hello</p>';
// Without a meta viewport a mobile browser lays the page out at 980 CSS px; a
// desktop one at the window width.
const PLAIN_PAGE = "<!doctype html><title>device</title><p>hello</p>";

describe.skipIf(!enabled)("device profiles: real Stagehand and Chromium", () => {
  let server: ReturnType<typeof createServer>;
  let url: string;
  let headerAgents: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      headerAgents.push(String(req.headers["user-agent"]));
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/plain" ? PLAIN_PAGE : RESPONSIVE_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind");
    url = `http://127.0.0.1:${address.port}/`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** The production options and init order, on this machine's Chromium. */
  async function factsFor(device: DeviceProfileName | undefined, path = "/") {
    const config = {
      model: "openai/gpt-4.1",
      headless: true,
      ...(device !== undefined ? { device } : {}),
    };
    const options = stagehandOptionsFor(config);
    const stagehand = new Stagehand({
      ...options,
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      localBrowserLaunchOptions: {
        ...options.localBrowserLaunchOptions,
        executablePath: chromium.executablePath(),
        args: [GUEST_LIKE_NO_INPUT, ...options.localBrowserLaunchOptions.args],
      },
    });
    try {
      const page = await initScenarioPage(stagehand, config);
      const driver = driverHandleFor(stagehand, page);
      try {
        headerAgents = [];
        await driver.page.goto(new URL(path, url).href);
        return {
          facts: factsSchema.parse(await driver.page.evaluate(FACTS_EXPRESSION)),
          headerAgent: headerAgents.at(-1),
          screenshotWidth: (await page.screenshot()).readUInt32BE(16),
        };
      } finally {
        driver.dispose();
      }
    } finally {
      await stagehand.close();
    }
  }

  it("leavesTheBrowserAsItLaunchesWhenNoProfileIsChosen", { timeout: 60_000 }, async () => {
    const { facts } = await factsFor(undefined);
    expect(facts.pointerNone).toBe(true);
    expect(facts.finePointerAndHover).toBe(false);
    expect({ width: facts.innerWidth, height: facts.innerHeight }).toEqual({
      width: 1288,
      height: 711,
    });
  });

  it("makesDesktopAFinePointerWithHoverAtTheProfileViewport", { timeout: 60_000 }, async () => {
    const { facts, headerAgent } = await factsFor("desktop");
    expect(facts.finePointerAndHover).toBe(true);
    expect(facts.coarsePointer).toBe(false);
    expect(facts.userAgent).toBe(DEVICE_PROFILES.desktop.userAgent);
    expect(headerAgent).toBe(DEVICE_PROFILES.desktop.userAgent);
    expect(facts.userAgent).not.toMatch(/Mac|iPhone|Headless/);
    expect({ width: facts.innerWidth, height: facts.innerHeight }).toEqual(
      DEVICE_PROFILES.desktop.viewport,
    );
    expect(facts.maxTouchPoints).toBe(0);
  });

  it("makesPhoneATouchDeviceWithNoHoverAtTheProfileViewport", { timeout: 60_000 }, async () => {
    const { facts, headerAgent, screenshotWidth } = await factsFor("phone");
    expect(facts.finePointerAndHover).toBe(false);
    expect(facts.coarsePointer).toBe(true);
    expect(facts.hoverNone).toBe(true);
    expect(facts.userAgent).toBe(DEVICE_PROFILES.phone.userAgent);
    expect(headerAgent).toBe(DEVICE_PROFILES.phone.userAgent);
    expect(facts.userAgent).toContain("iPhone");
    expect({ width: facts.innerWidth, height: facts.innerHeight }).toEqual(
      DEVICE_PROFILES.phone.viewport,
    );
    // Evidence screenshots stay in CSS pixels: the report records the viewport.
    expect(screenshotWidth).toBe(DEVICE_PROFILES.phone.viewport.width);
    expect(facts.maxTouchPoints).toBeGreaterThan(0);
    expect(facts.hasTouchEvents).toBe(true);
  });

  it(
    "laysAPageWithNoMetaViewportOutLikeAMobileBrowserOnPhoneOnly",
    { timeout: 60_000 },
    async () => {
      expect((await factsFor("phone", "/plain")).facts.innerWidth).toBe(980);
      expect((await factsFor("desktop", "/plain")).facts.innerWidth).toBe(
        DEVICE_PROFILES.desktop.viewport.width,
      );
    },
  );
});
