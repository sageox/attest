import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GUEST_FAKE_AUDIO_CAPTURE_PATH,
  GUEST_FIXTURES_DIR,
} from "../../../src/backends/shuru/config.js";
import {
  chromiumLaunchArgs,
  resolveFakeAudioCaptureFile,
  stagehandOptionsFor,
} from "../../../src/backends/shuru/guest/stagehand-launch.js";
import { writeSyntheticWav } from "./synthetic-wav.js";

const CAPTURE_FLAG = "--use-file-for-fake-audio-capture";

// Only the one guest path is faked as present: the default-argument test has no
// other way to observe which path the guest's no-argument call looks at. Every
// other path goes to the real `existsSync`.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === "/attest/fixtures/fake-audio-capture.wav" ? true : actual.existsSync(path),
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-fake-audio-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("the fake-microphone WAV on the guest argv", () => {
  it("emitsTheCaptureFlagWithTheGuestPathWhenTheWavIsThere", () => {
    const wav = writeSyntheticWav(tempDir());
    const resolved = resolveFakeAudioCaptureFile(wav.path);
    expect(resolved).toBe(wav.path);
    expect(chromiumLaunchArgs(undefined, resolved)).toEqual([
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `${CAPTURE_FLAG}=${wav.path}`,
    ]);
    // The intercepted branch is the one every real session takes.
    expect(chromiumLaunchArgs("http://192.0.2.10:3000/", resolved)).toContain(
      `${CAPTURE_FLAG}=${wav.path}`,
    );
  });

  it("emitsNoCaptureFlagWhenNoWavWasMounted: absent file, absent flag", () => {
    // Chromium does not refuse the flag for a file it cannot read, so an absent
    // file must mean no flag.
    const missing = join(tempDir(), "missing.wav");
    expect(resolveFakeAudioCaptureFile(missing)).toBeUndefined();
    const args = chromiumLaunchArgs(undefined, resolveFakeAudioCaptureFile(missing));
    expect(args.some((a) => a.startsWith(CAPTURE_FLAG))).toBe(false);
    expect(args).toEqual(chromiumLaunchArgs(undefined));
  });

  it("looksForTheWavExactlyWhereTheHostMountsIt", () => {
    expect(resolveFakeAudioCaptureFile()).toBe(GUEST_FAKE_AUDIO_CAPTURE_PATH);
    expect(posix.dirname(GUEST_FAKE_AUDIO_CAPTURE_PATH)).toBe(GUEST_FIXTURES_DIR);
    expect(GUEST_FAKE_AUDIO_CAPTURE_PATH).toBe("/attest/fixtures/fake-audio-capture.wav");
  });

  it("threadsTheMountedWavThroughTheStagehandOptionsOntoTheSameArgv", () => {
    const wav = writeSyntheticWav(tempDir());
    const config = { model: "anthropic/claude-test", headless: true };
    const withWav = stagehandOptionsFor(config, wav.path).localBrowserLaunchOptions.args;
    expect(withWav).toEqual(chromiumLaunchArgs(undefined, wav.path, "desktop"));
    expect(withWav).toContain(`${CAPTURE_FLAG}=${wav.path}`);
    const withoutWav = stagehandOptionsFor(config).localBrowserLaunchOptions.args;
    expect(withoutWav.some((a) => a.startsWith(CAPTURE_FLAG))).toBe(false);
  });
});
