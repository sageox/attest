/**
 * Chromium accepts a CDP websocket from any Origin only under
 * `--remote-allow-origins=*`, which Stagehand adds by default and Attest
 * drops. Stagehand's own client sends no Origin, so it still connects. This
 * drives the production launch options against a real Chromium.
 */

import { randomBytes } from "node:crypto";
import { request } from "node:http";

import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { stagehandOptionsFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

function opens(url: string, origin?: string): Promise<boolean> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({
      // A fresh connection per probe: a pooled socket closed by the previous
      // refusal would read as a hang-up, not as an answer.
      agent: false,
      host: target.hostname,
      port: target.port,
      path: target.pathname,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        ...(origin === undefined ? {} : { origin }),
      },
    });
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(true);
    });
    req.once("response", (res) => {
      res.resume();
      resolve(false);
    });
    req.once("error", reject);
    req.end();
  });
}

describe.skipIf(!enabled)("the session browser's DevTools socket — real Chromium", () => {
  let stagehand: Stagehand;

  beforeAll(async () => {
    const production = stagehandOptionsFor({ model: "anthropic/claude-test", headless: true });
    stagehand = new Stagehand({
      ...production,
      localBrowserLaunchOptions: {
        ...production.localBrowserLaunchOptions,
        // The guest path is /usr/bin/chromium; locally, Playwright's build.
        executablePath: chromium.executablePath(),
      },
    });
    await stagehand.init();
  }, 60_000);

  afterAll(async () => {
    await stagehand?.close();
  });

  it("refusesAWebPageOriginOnTheDebuggerSocket", async () => {
    expect(await opens(stagehand.connectURL(), "http://page-under-test.example")).toBe(false);
  });

  it("stillAcceptsAClientThatSendsNoOrigin", async () => {
    expect(await opens(stagehand.connectURL())).toBe(true);
  });
});
