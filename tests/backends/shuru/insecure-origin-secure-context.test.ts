import { describe, expect, it } from "vitest";

import { chromiumLaunchArgs } from "../../../src/backends/shuru/guest/stagehand-launch.js";
import {
  type Browser,
  type LaunchChannel,
  headlessLauncher,
  launchChromium,
} from "./chromium-gate.js";

// Launched with the guest's own argv, imported rather than copied. A control
// launch of the same origin with no base URL shows that the flag, not the
// routing, flips `isSecureContext`. Playwright refuses an argv
// `--user-data-dir` and supplies its own temp profile, so that one entry is
// dropped. Skips only when no browser binary exists (chromium-gate.ts).

const BROWSER_TIMEOUT_MS = 60_000;

/** Off loopback, plain HTTP, non-default port: the ADR-005 LAN-IP shape. */
const SUT_ORIGIN = "http://sut-gate.invalid:8080";

// The guest argv minus the profile-dir entry Playwright takes as a parameter.
// Asserting the entry was there keeps this from testing a different argv than
// the guest launches with.
function launchArgsFor(baseUrl: string | undefined): string[] {
  const args = chromiumLaunchArgs(baseUrl);
  const profileFlag = args.find((a) => a.startsWith("--user-data-dir="));
  if (baseUrl !== undefined) expect(profileFlag).toBeDefined();
  return args.filter((a) => a !== profileFlag);
}

async function probeSecureContext(browser: Browser, origin: string) {
  const page = await browser.newPage();
  // Fulfilled locally, so a DNS or network fault cannot fail this.
  await page.route(`${origin}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>gate</title>",
    }),
  );
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  return page.evaluate(async () => {
    // Runs in the page; this tsconfig has no DOM lib, so the slice touched is typed
    // here. `subtle` is typed present, the way product code assumes it.
    type SecureContextWindow = {
      isSecureContext: boolean;
      crypto: { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
    };
    const w = globalThis as unknown as SecureContextWindow;
    let digest: number | string;
    try {
      digest = (await w.crypto.subtle.digest("SHA-256", new Uint8Array([1, 2, 3]))).byteLength;
    } catch (err) {
      digest = String(err);
    }
    return { isSecureContext: w.isSecureContext, digest };
  });
}

describe("The shared real-Chromium launch guard (chromium-gate.ts)", () => {
  // Tested here once for every gate that imports it. These are the shapes
  // Playwright 1.61.1 rejects with (2026-09-02).
  const ownBuildMissing = () =>
    new Error(
      [
        "browserType.launch: Executable doesn't exist at /cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell",
        "╔══════════════════════════════════════════════════════╗",
        "║ Looks like Playwright was just installed or updated. ║",
        "╚══════════════════════════════════════════════════════╝",
      ].join("\n"),
    );
  const chromeMissing = () =>
    new Error(
      [
        "browserType.launch: Chromium distribution 'chrome' is not found at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        'Run "npx playwright install chrome"',
      ].join("\n"),
    );
  // Installed but dies at startup: a missing shared library, a sandbox refusal
  // or a corrupt profile.
  const crash = new Error(
    "browserType.launch: Failed to launch: error while loading shared libraries: libnss3.so: cannot open shared object file",
  );
  const browser = { close: async () => {} } as unknown as Browser;

  it("skipsOnlyWhenEveryChannelReportsItsExecutableMissing", async () => {
    const tried: LaunchChannel[] = [];
    const result = await launchChromium(async (channel) => {
      tried.push(channel);
      throw channel === undefined ? ownBuildMissing() : chromeMissing();
    });
    expect(tried).toEqual([undefined, "chrome"]);
    expect(result).toEqual({ skip: expect.stringContaining("playwright install chromium") });
    if (!("skip" in result)) throw new Error("unreachable: narrowed above");
    expect(result.skip).toContain("chromium_headless_shell-1228");
    expect(result.skip).toContain("Chromium distribution 'chrome' is not found");
    // The banner would bury the reason in a vitest warn line.
    expect(result.skip).not.toContain("╔");
  });

  it("fallsBackToAnInstalledChromeWhenPlaywrightsOwnBuildIsMissing", async () => {
    const result = await launchChromium(async (channel) => {
      if (channel === undefined) throw ownBuildMissing();
      return browser;
    });
    expect(result).toEqual({ browser });
  });

  it("propagatesALaunchCrashOnAnyChannelSoABrokenBrowserGoesRedNotSkipped", async () => {
    // Each cell pairs the crash with the other channel missing: a crash-everywhere
    // case cannot tell a correct guard from one that judges only the last
    // channel's error, or one that skips whenever any channel is missing.
    const tried: LaunchChannel[] = [];
    await expect(
      launchChromium(async (channel) => {
        tried.push(channel);
        if (channel === undefined) throw crash;
        throw chromeMissing();
      }),
    ).rejects.toBe(crash);
    // Chrome is never consulted: the fallback is for a missing binary, not one
    // that cannot start.
    expect(tried).toEqual([undefined]);
    await expect(
      launchChromium(async (channel) => {
        if (channel === undefined) throw ownBuildMissing();
        throw crash;
      }),
    ).rejects.toBe(crash);
  });
});

describe("Chromium argv for a shuru guest: a plain-HTTP app is a secure context", () => {
  it(
    "givesThePlainHttpOriginASecureContextWithWorkingWebCryptoInRealChromium",
    async (ctx) => {
      const launched = await launchChromium(headlessLauncher(launchArgsFor(`${SUT_ORIGIN}/`)));
      if ("skip" in launched) {
        // ctx.skip(), never a bare return: a return reports the test as passed. The
        // reason goes to the console because this vitest's `skip()` carries no note.
        console.warn(`SKIP (insecure-origin-secure-context): ${launched.skip}`);
        ctx.skip();
        return;
      }
      try {
        const probe = await probeSecureContext(launched.browser, SUT_ORIGIN);
        expect(probe.isSecureContext).toBe(true);
        // SHA-256 is 32 bytes: the digest ran.
        expect(probe.digest).toBe(32);
      } finally {
        await launched.browser.close();
      }
    },
    BROWSER_TIMEOUT_MS,
  );

  it(
    "controlTheSameOriginWithNoBaseUrlStaysInsecure: the flag carries it, not the routing",
    async (ctx) => {
      const launched = await launchChromium(headlessLauncher(launchArgsFor(undefined)));
      if ("skip" in launched) {
        console.warn(`SKIP (insecure-origin-secure-context): ${launched.skip}`);
        ctx.skip();
        return;
      }
      try {
        const probe = await probeSecureContext(launched.browser, SUT_ORIGIN);
        expect(probe.isSecureContext).toBe(false);
        // A TypeError on an absent API, not a rejection from a present one.
        expect(probe.digest).toMatch(/undefined/);
      } finally {
        await launched.browser.close();
      }
    },
    BROWSER_TIMEOUT_MS,
  );
});
