import { describe, expect, it } from "vitest";
import {
  DEVICE_PROFILES,
  DEVICE_PROFILE_NAMES,
  resolveDeviceProfileName,
} from "../../src/contracts/device-profile.js";
import { webConfigSchema } from "../../src/executors/web.js";

describe("device profile selection", () => {
  it("picksNoProfileWhenNothingIsConfigured", () => {
    expect(resolveDeviceProfileName("sam", undefined)).toBeUndefined();
    expect(resolveDeviceProfileName("sam", {})).toBeUndefined();
    expect(resolveDeviceProfileName(undefined, { devices: { sam: "phone" } })).toBeUndefined();
  });

  it("usesTheSessionWideDeviceForEveryPersona", () => {
    expect(resolveDeviceProfileName("sam", { device: "phone" })).toBe("phone");
    expect(resolveDeviceProfileName(undefined, { device: "phone" })).toBe("phone");
  });

  it("letsAPersonasOwnEntryWinOverTheDefault", () => {
    const browser = { device: "desktop", devices: { riley: "phone" } } as const;
    expect(resolveDeviceProfileName("riley", browser)).toBe("phone");
    expect(resolveDeviceProfileName("sam", browser)).toBe("desktop");
  });

  it("readsOnlyAPersonasOwnEntries", () => {
    // `constructor` and `toString` exist on every object; a persona so named
    // must not resolve to an inherited function.
    expect(resolveDeviceProfileName("constructor", { devices: {} })).toBeUndefined();
    expect(resolveDeviceProfileName("toString", { device: "phone", devices: {} })).toBe("phone");
  });

  it("hasOneProfilePerNameAndTheTwoDifferInEveryFactAPageCanSee", () => {
    expect([...DEVICE_PROFILE_NAMES].sort()).toEqual(Object.keys(DEVICE_PROFILES).sort());
    const { desktop, phone } = DEVICE_PROFILES;
    expect(desktop.viewport).toEqual({ width: 1920, height: 960 });
    expect(phone.viewport).toEqual({ width: 390, height: 844 });
    expect(desktop.pointer).toBe("fine");
    expect(phone.pointer).toBe("coarse");
    expect(phone.touch).toBe(true);
    expect(desktop.touch).toBe(false);
    expect(desktop.userAgent).not.toMatch(/Macintosh|Mac OS|iPhone|Linux|Headless/);
    expect(phone.userAgent).toMatch(/iPhone.*Safari/);
  });

  it("makesLaptopAndDesktopLargeDesktopSizesThatDifferOnlyInViewport", () => {
    const { desktop, laptop, "desktop-large": large } = DEVICE_PROFILES;
    expect(laptop.viewport).toEqual({ width: 1440, height: 800 });
    expect(large.viewport).toEqual({ width: 2560, height: 1320 });
    for (const size of [laptop, large]) {
      expect({ ...size, viewport: desktop.viewport }).toEqual(desktop);
    }
    expect(DEVICE_PROFILES.phone.family).toBe("phone");
  });

  it("keepsTheOriginalProfilesFirstSoEarlierReportsAndBaselinesKeepTheirOrder", () => {
    expect(DEVICE_PROFILE_NAMES.slice(0, 2)).toEqual(["desktop", "phone"]);
  });
});

describe("web executor config: browser.device and browser.devices", () => {
  it("acceptsTheBuiltInNamesAndKeepsAnEmptyBrowserBlockValid", () => {
    const parsed = webConfigSchema.parse({
      browser: { device: "desktop", devices: { sam: "phone" } },
    });
    expect(parsed.browser).toEqual({ device: "desktop", devices: { sam: "phone" } });
    expect(webConfigSchema.parse({ browser: { headless: false } }).browser).toEqual({
      headless: false,
    });
  });

  it("refusesAnUnknownProfileNameRatherThanLaunchingTheDefaultBrowser", () => {
    expect(webConfigSchema.safeParse({ browser: { device: "tablet" } }).success).toBe(false);
    expect(webConfigSchema.safeParse({ browser: { devices: { sam: "Phone" } } }).success).toBe(
      false,
    );
    expect(webConfigSchema.safeParse({ browser: { devices: { "": "phone" } } }).success).toBe(
      false,
    );
    // The key set is closed: a raw user agent is not a way around the profiles.
    expect(webConfigSchema.safeParse({ browser: { userAgent: "x" } }).success).toBe(false);
  });
});

describe("web executor config: browser.runOn and browser.limits", () => {
  const limit = { runOn: ["desktop"], reason: "Operators work at a desk" };

  it("acceptsRunOnWithLimitsAndAPersonaPin", () => {
    const parsed = webConfigSchema.parse({
      browser: {
        runOn: ["desktop", "phone"],
        devices: { riley: "phone" },
        limits: { "desktop-only": limit },
      },
    });
    expect(parsed.browser).toEqual({
      runOn: ["desktop", "phone"],
      devices: { riley: "phone" },
      limits: { "desktop-only": limit },
    });
  });

  it("refusesRunOnBesideDeviceBecauseOneNamesEveryDeviceAndTheOtherPinsOne", () => {
    const parsed = webConfigSchema.safeParse({
      browser: { runOn: ["desktop", "phone"], device: "desktop" },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message).join("\n")).toMatch(/runOn.*device/s);
  });

  it("refusesAnEmptyDuplicatedOrUnknownRunOn", () => {
    for (const runOn of [[], ["phone", "phone"], ["tablet"], ["Phone"]]) {
      expect(webConfigSchema.safeParse({ browser: { runOn } }).success).toBe(false);
    }
  });

  it("refusesALimitWithoutAReasonOrWithABadRunOn", () => {
    const bad = [
      { runOn: ["desktop"], reason: "" },
      { runOn: ["desktop"], reason: "   " },
      { runOn: ["desktop"] },
      { runOn: [], reason: "x" },
      { runOn: ["tablet"], reason: "x" },
      { runOn: ["desktop", "desktop"], reason: "x" },
      { runOn: ["desktop"], reason: "x", extra: true },
    ];
    for (const entry of bad) {
      expect(
        webConfigSchema.safeParse({ browser: { runOn: ["desktop"], limits: { t: entry } } })
          .success,
      ).toBe(false);
    }
    expect(
      webConfigSchema.safeParse({
        browser: { runOn: ["desktop"], limits: { "": limit } },
      }).success,
    ).toBe(false);
  });

  it("leavesTheDefaultManifestConfigUnchanged", () => {
    expect(JSON.stringify(webConfigSchema.parse({}))).not.toMatch(/runOn|limits/);
  });
});
