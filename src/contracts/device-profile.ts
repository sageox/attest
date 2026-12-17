import { z } from "zod";

/**
 * A device the session's browser presents itself as. Built in and closed on
 * purpose: a profile is a bundle of facts that must agree (viewport, input
 * capabilities, user agent), and a free-form user agent or viewport would let
 * a suite assert "phone" while the page sees a desktop.
 */
export const DEVICE_PROFILE_NAMES = ["desktop", "phone"] as const;

export const deviceProfileNameSchema = z.enum(DEVICE_PROFILE_NAMES);

export type DeviceProfileName = z.infer<typeof deviceProfileNameSchema>;

/**
 * The devices a suite runs on. Unique because a repeated name would expand
 * every scenario into two identical instances with colliding outcome identity.
 */
export const deviceRunOnSchema = z
  .array(deviceProfileNameSchema)
  .min(1, "runOn must name at least one device")
  .refine((names) => new Set(names).size === names.length, {
    error: "runOn must not repeat a device",
  });

/**
 * A scenario tag that narrows where its scenarios run. The reason is required
 * so a skipped device is a written decision, never a silent omission.
 */
export const deviceLimitSchema = z.strictObject({
  runOn: deviceRunOnSchema,
  reason: z
    .string()
    .trim()
    .min(1, "a limit needs a reason: say why these scenarios skip the other devices"),
});

export type DeviceLimit = z.infer<typeof deviceLimitSchema>;

export interface DeviceProfile {
  viewport: { width: number; height: number };
  userAgent: string;
  /** Mobile layout: honors `<meta name=viewport>` and reports a mobile screen. */
  mobile: boolean;
  touch: boolean;
  /** The primary input, which decides `pointer` and `hover` media features. */
  pointer: "fine" | "coarse";
}

/**
 * Device scale factor stays 1 for both: evidence screenshots and the report's
 * page viewport are in CSS pixels, so a 3x phone would triple every PNG edge
 * and make the recorded viewport disagree with the image.
 */
export const DEVICE_PROFILES = {
  desktop: {
    viewport: { width: 1440, height: 900 },
    // A Windows Chrome string: the guest's own is Linux and reads "HeadlessChrome".
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    mobile: false,
    touch: false,
    pointer: "fine",
  },
  phone: {
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    mobile: true,
    touch: true,
    pointer: "coarse",
  },
} as const satisfies Record<DeviceProfileName, DeviceProfile>;

/**
 * A persona's own entry wins over the session-wide default; neither means no
 * profile, which leaves the browser exactly as it launches today. `Object.hasOwn`
 * so a persona named `constructor` cannot read an inherited property.
 */
export function resolveDeviceProfileName(
  persona: string | undefined,
  browser: { device?: DeviceProfileName; devices?: Record<string, DeviceProfileName> } | undefined,
): DeviceProfileName | undefined {
  if (browser === undefined) return undefined;
  if (
    persona !== undefined &&
    browser.devices !== undefined &&
    Object.hasOwn(browser.devices, persona)
  ) {
    return browser.devices[persona];
  }
  return browser.device;
}

/**
 * What each built-in view changes while a screenshot is taken (ADR-009 D8). A
 * view is emulation only: nothing here is a profile, so the profile's facts
 * (user agent, input capabilities) stay as they were and only the viewport or
 * a media feature moves.
 *
 *  - `wide`: the viewport a roomy display gives. Desktop gets a 1080p window;
 *    a phone turns landscape, since "wide" on a phone is the other
 *    orientation, not a desktop layout the device could never show.
 *  - `dark`: `prefers-color-scheme: dark` and nothing else. Preferred over
 *    `wide` where either would do, because it moves no layout box and so
 *    fires no resize handler in the app.
 */
export const VIEWS = {
  wide: {
    desktop: { width: 1920, height: 1080, mobile: false },
    phone: {
      width: 844,
      height: 390,
      mobile: true,
      orientation: { type: "landscapePrimary", angle: 90 },
    },
  },
  dark: { media: [{ name: "prefers-color-scheme", value: "dark" }] },
} as const;
