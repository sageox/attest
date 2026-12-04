// A gate may skip only when neither Playwright's own Chromium nor an installed
// Google Chrome exists. A binary that is present but dies at startup is a broken
// browser environment and must fail.

import { type Browser, chromium } from "playwright";

export type { Browser };

/** `undefined` is Playwright's own Chromium build. */
export type LaunchChannel = "chrome" | undefined;

export const CHANNELS: readonly LaunchChannel[] = [undefined, "chrome"];

// Two wordings: Playwright reports its own build and a channel differently
// (`executablePathOrDie` vs `_createChromiumChannel`, Playwright 1.61.1).
// Matched on the rejection rather than pre-checked with `existsSync`: only
// launch resolves the channel actually requested.
export const MISSING_EXECUTABLE_RE =
  /Executable doesn't exist|Chromium distribution '[^']*' is not found/;

// Resolves to a skip reason only when every channel reports its executable
// missing; any other rejection propagates.
export async function launchChromium(
  launch: (channel: LaunchChannel) => Promise<Browser>,
): Promise<{ browser: Browser } | { skip: string }> {
  const missing: string[] = [];
  for (const channel of CHANNELS) {
    try {
      return { browser: await launch(channel) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!MISSING_EXECUTABLE_RE.test(message)) throw err;
      // First line only: the rest is Playwright's install banner.
      missing.push(message.split("\n")[0] ?? message);
    }
  }
  return {
    skip: `no Chromium binary available (run \`pnpm exec playwright install chromium\`): ${missing.join(" | ")}`,
  };
}

export function headlessLauncher(args: string[]): (channel: LaunchChannel) => Promise<Browser> {
  // Stagehand launches full Chromium. Match its new-headless implementation:
  // the separate headless shell ignores the secure-origin flag in Chromium 149.
  // https://playwright.dev/docs/browsers#chromium-new-headless-mode
  return (channel) => chromium.launch({ headless: true, args, channel: channel ?? "chromium" });
}
