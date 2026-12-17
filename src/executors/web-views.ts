/**
 * Views (ADR-009 D8): the same screen drawn a second way, `dark` or `wide`,
 * for the reviewer. A view changes emulation for one screenshot and is always
 * undone; it is never part of what the scenario asserts or where it ran.
 */
import { DEVICE_PROFILES, type DeviceProfileName, VIEWS } from "../contracts/device-profile.js";
import type { ViewName } from "../contracts/inventory.js";
import type { SubActionPage } from "../contracts/runtime-envelope.js";

export const WEB_VIEW_CAPTURE_FAILED = "attest.web.view-capture-failed";
export const WEB_VIEW_RESTORE_DRIFT = "attest.web.view-restore-drift";
export const WEB_VIEW_BUDGET = "attest.web.view-budget";

/**
 * Bound on one action's whole view pass. A view costs 300 to 600 ms on a
 * healthy page; this lets two views and a slow page finish, and stops a wedged
 * one from adding the sum of every per-step cap to an action.
 */
export const VIEW_PASS_BUDGET_MS = 5_000;
/** Bound on one emulation call or one restore; matters only on a wedged page. */
export const VIEW_EMULATE_TIMEOUT_MS = 1_500;
/** Bound on waiting for a resized or restyled page to be ready to draw. */
export const VIEW_SETTLE_CAP_MS = 1_500;
/**
 * A resize or media change reflows on the next frame, not synchronously, and
 * the page's own resize handlers run then. This is the least wait that has
 * shown the reflowed layout in a screenshot; it is not a settle for slow apps,
 * which the load-only wait covers.
 */
export const VIEW_REFLOW_MS = 100;

interface CdpCommand {
  method: string;
  params: object;
}

/**
 * The CDP calls that put a profiled session into `view`, or back to its
 * profile (`null`). A restore reapplies what launch set (the profile's viewport,
 * and its mobile flag), so it ends in the same state whichever view preceded it. Touch emulation is never changed by a view.
 */
export function viewCommands(
  view: ViewName | null,
  device: DeviceProfileName,
  scheme?: "light" | "dark",
): CdpCommand[] {
  const profile = DEVICE_PROFILES[device];
  if (view === null) {
    return [
      // Pinned to what the page reported before the first view, when known: a
      // bare clear would hand back the host's own scheme, which on a developer
      // machine in dark mode is not what the session launched with in a guest.
      {
        method: "Emulation.setEmulatedMedia",
        params: {
          media: "",
          features: scheme === undefined ? [] : [{ name: "prefers-color-scheme", value: scheme }],
        },
      },
      // Set, never cleared: Stagehand sizes the page from the profile's viewport
      // at launch, and a clear would leave the browser's own window size.
      {
        method: "Emulation.setDeviceMetricsOverride",
        params: { ...profile.viewport, deviceScaleFactor: 1, mobile: profile.mobile },
      },
    ];
  }
  if (view === "dark") {
    return [
      {
        method: "Emulation.setEmulatedMedia",
        params: { features: VIEWS.dark.media.map((feature) => ({ ...feature })) },
      },
    ];
  }
  const wide = VIEWS.wide[device];
  return [
    {
      method: "Emulation.setDeviceMetricsOverride",
      params: {
        width: wide.width,
        height: wide.height,
        deviceScaleFactor: 1,
        mobile: wide.mobile,
        ...("orientation" in wide ? { screenOrientation: { ...wide.orientation } } : {}),
      },
    },
  ];
}

/** One screen, one view: what the per-session dedup is keyed on. */
export function viewKey(view: ViewName, page: SubActionPage): string {
  return [view, page.route, page.structHash, `${page.viewport.width}x${page.viewport.height}`].join(
    "|",
  );
}

/**
 * Whether restoring left the page as it was. Structure and viewport are what a
 * restore can plausibly change (a resize handler that removes a node; a
 * metrics override that did not return); a title or alert can change on its
 * own, so they are not compared.
 */
export function restoreDrifted(before: SubActionPage, after: SubActionPage): boolean {
  return (
    before.structHash !== after.structHash ||
    before.viewport.width !== after.viewport.width ||
    before.viewport.height !== after.viewport.height
  );
}

/** The page's color scheme right now, read before a view changes it. */
export const COLOR_SCHEME_EXPRESSION = `matchMedia("(prefers-color-scheme: dark)").matches`;

/** `true` once the document has finished loading. Evaluated in the page. */
export const VIEW_READY_EXPRESSION = `document.readyState === "complete"`;
