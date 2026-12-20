import { z } from "zod";

/**
 * A device the session's browser presents itself as. Built in and closed on
 * purpose: a profile is a bundle of facts that must agree (viewport, input
 * capabilities, user agent), and a free-form user agent or viewport would let
 * a suite assert "phone" while the page sees a desktop.
 */
// Order is the order reports and baselines list devices in: append, so files
// written before a profile existed keep their order.
export const DEVICE_PROFILE_NAMES = ["desktop", "phone", "laptop", "desktop-large"] as const;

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
  /**
   * The profile whose per-device verb path this one runs when a verb has no
   * key of its own. Only within one input class: a laptop is a smaller desktop,
   * so desktop's path is right until its layout says otherwise, and then the
   * step fails rather than passes. Never across classes: a desktop path that
   * passes on a phone would hide that the phone has none of its own.
   */
  family: DeviceProfileName;
}

// One desktop agent for every desktop size: they differ in layout, not in the
// browser, and a Mac agent would add a platform difference nothing asked for.
const DESKTOP_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/**
 * Device scale factor stays 1 for both: evidence screenshots and the report's
 * page viewport are in CSS pixels, so a 3x phone would triple every PNG edge
 * and make the recorded viewport disagree with the image.
 */
export const DEVICE_PROFILES = {
  desktop: {
    // A viewport, not a screen or a design frame (ADR-010): a maximized
    // browser on 1080p, the leading desktop screen since late 2020. Browser
    // chrome and the OS bar take the other 120 px. 1440 is the width designers
    // draw at to leave room for laptops and scaling: a good second size, not
    // what most visitors see.
    viewport: { width: 1920, height: 960 },
    // A Windows Chrome string: the guest's own is Linux and reads "HeadlessChrome".
    userAgent: DESKTOP_AGENT,
    mobile: false,
    touch: false,
    pointer: "fine",
    family: "desktop",
  },
  phone: {
    // Unlike desktop, the whole screen: Safari's own bars would leave less.
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    mobile: true,
    touch: true,
    pointer: "coarse",
    family: "phone",
  },
  laptop: {
    // A 1440x900 laptop screen less browser chrome. 1440 is also the width
    // designers draw at, so this is the layout a design file shows: the second
    // size to check, after the one most visitors have.
    viewport: { width: 1440, height: 800 },
    userAgent: DESKTOP_AGENT,
    mobile: false,
    touch: false,
    pointer: "fine",
    family: "desktop",
  },
  "desktop-large": {
    // A maximized browser on a 1440p monitor, the common step up from 1080p,
    // less the same 120 px of browser chrome and OS bar as `desktop`.
    viewport: { width: 2560, height: 1320 },
    userAgent: DESKTOP_AGENT,
    mobile: false,
    touch: false,
    pointer: "fine",
    family: "desktop",
  },
} as const satisfies Record<DeviceProfileName, DeviceProfile>;

/**
 * What an undeclared browser presents as. Without it the guest's Chromium is a
 * 1288x711 window with no pointer or hover, a shape no visitor has, so hover
 * menus never open and wide layouts collapse. It sets only what the browser
 * presents: `ctx.device` and the run's records stay undeclared.
 */
export const DEFAULT_DEVICE_PROFILE: DeviceProfileName = "desktop";

/**
 * The profile a persona declares: its own entry wins over the session-wide
 * default; neither means none declared, and the browser presents as
 * {@link DEFAULT_DEVICE_PROFILE}. `Object.hasOwn` so a persona named
 * `constructor` cannot read an inherited property.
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
 *  - `wide`: the next display up, less the same 120 px of browser chrome and
 *    OS bar the profiles take. A laptop gets `desktop`'s 1080p window,
 *    `desktop` gets a 1440p one, and `desktop-large` an ultrawide 3440x1440;
 *    a phone turns landscape, since "wide" on a phone is the other
 *    orientation, not a desktop layout the device could never show.
 *  - `dark`: `prefers-color-scheme: dark` and nothing else. Preferred over
 *    `wide` where either would do, because it moves no layout box and so
 *    fires no resize handler in the app.
 */
export const VIEWS = {
  wide: {
    desktop: { width: 2560, height: 1320, mobile: false },
    laptop: { width: 1920, height: 960, mobile: false },
    "desktop-large": { width: 3440, height: 1320, mobile: false },
    phone: {
      width: 844,
      height: 390,
      mobile: true,
      orientation: { type: "landscapePrimary", angle: 90 },
    },
  },
  dark: { media: [{ name: "prefers-color-scheme", value: "dark" }] },
} as const;
