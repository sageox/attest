import { describe, expect, it } from "vitest";

import { chromiumLaunchArgs } from "../../../src/backends/shuru/guest/stagehand-launch.js";
import { headlessLauncher, launchChromium } from "./chromium-gate.js";

// Launches real Chromium with the guest's own argv, imported rather than
// copied. Skips only when no browser binary exists (chromium-gate.ts). The
// image's `/usr/bin/chromium` inside a guest is the real-browser smoke's job.

const BROWSER_TIMEOUT_MS = 60_000;

describe("Chromium argv for a shuru guest: synthetic media devices", () => {
  it("requestsSyntheticMediaDevicesAndAutoGrantsThePermissionPrompt", () => {
    const args = chromiumLaunchArgs(undefined);
    expect(args).toContain("--use-fake-device-for-media-stream");
    expect(args).toContain("--use-fake-ui-for-media-stream");
  });

  it(
    "yieldsAnEnumerableMicrophoneAndALiveAudioTrackInRealChromium",
    async (ctx) => {
      const launched = await launchChromium(headlessLauncher(chromiumLaunchArgs(undefined)));
      if ("skip" in launched) {
        // ctx.skip(), never a bare return: a return reports the test as passed. The
        // reason goes to the console because this vitest's `skip()` carries no note.
        console.warn(`SKIP (fake-media-devices): ${launched.skip}`);
        ctx.skip();
        // Unreachable at runtime (skip throws); it narrows `launched` below.
        return;
      }
      const { browser } = launched;

      try {
        const page = await browser.newPage();
        // Media device APIs need a secure origin, and this gate must not depend on the
        // network, so a synthetic https origin is fulfilled locally.
        await page.route("https://media-gate.invalid/**", (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><title>gate</title>",
          }),
        );
        await page.goto("https://media-gate.invalid/", { waitUntil: "domcontentloaded" });

        const probe = await page.evaluate(async () => {
          // Runs in the page, but this tsconfig has no DOM lib, so the slice of the
          // Media Capture surface the probe touches is typed here.
          type MediaTrack = {
            readyState: string;
            stop(): void;
            getSettings(): { deviceId?: string };
          };
          type MediaNavigator = {
            mediaDevices: {
              getUserMedia(constraints: { audio: boolean }): Promise<{
                getAudioTracks(): MediaTrack[];
                getTracks(): MediaTrack[];
              }>;
              enumerateDevices(): Promise<Array<{ kind: string; deviceId: string; label: string }>>;
            };
          };
          const { mediaDevices } = navigator as unknown as MediaNavigator;
          const stream = await mediaDevices.getUserMedia({ audio: true });
          const devices = await mediaDevices.enumerateDevices();
          const inputs = devices
            .filter((d) => d.kind === "audioinput")
            .map((d) => ({ deviceId: d.deviceId, label: d.label }));
          const track = stream.getAudioTracks()[0];
          const result = {
            inputs,
            liveTrack: track?.readyState === "live",
            trackDeviceId: track?.getSettings().deviceId ?? "",
          };
          for (const t of stream.getTracks()) t.stop();
          return result;
        });

        // Measured 2026-09-02 (Playwright headless shell 148, Chrome 152): without the
        // flags, enumeration still lists one placeholder with a blank label and
        // deviceId. A bare count is not the gate; the label and deviceId assertions are.
        expect(probe.inputs.length).toBeGreaterThan(0);
        // A host run that exposed the developer's real microphone would satisfy the count.
        expect(probe.inputs.some((d) => /fake/i.test(d.label))).toBe(true);
        expect(probe.inputs.some((d) => d.deviceId === "default")).toBe(true);
        // A blank label means the permission grant did not take.
        expect(probe.inputs.every((d) => d.label.length > 0)).toBe(true);
        expect(probe.inputs.every((d) => d.deviceId.length > 0)).toBe(true);
        expect(probe.liveTrack).toBe(true);
        expect(probe.trackDeviceId.length).toBeGreaterThan(0);
      } finally {
        await browser.close();
      }
    },
    BROWSER_TIMEOUT_MS,
  );
});
