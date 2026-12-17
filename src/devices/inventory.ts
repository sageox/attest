// Pure helpers over control inventories (ADR-009 D5-D9). Isomorphic: no node:*
// import, because the dashboard bundle reads these too.

import type { DeviceProfileName } from "../contracts/device-profile.js";
import {
  type ControlCapture,
  type ControlIdentity,
  type ControlInventory,
  type ControlUse,
  INVENTORY_LIMITS,
  type OfferedControl,
  type Sent,
} from "../contracts/inventory.js";

const SEP = "\u001f";

/**
 * The identity two controls must share to be "the same control". The page and
 * the container are part of it so a `Save` used on `/settings` never covers a
 * `Save` on `/profile` (D7). Exact and case-sensitive. The unit separator
 * cannot appear in any part: the collector collapses whitespace and control
 * characters in names.
 */
export function controlKey(control: ControlIdentity): string {
  return [control.page, control.container, control.role, control.name].join(SEP);
}

/** Code-point order, never locale order: baseline and merge output must be deterministic. */
export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The evidence folder under a session's root: the seat when it differs from the persona. */
export function evidenceDirOf(ref: { persona: string; seat?: string | undefined }): string {
  return ref.seat ?? ref.persona;
}

/**
 * The device a step ran on: its seat's device when the journal named one (D9),
 * else the real device of its inventory. Undefined for a step with neither.
 */
export function stepDeviceOf(step: {
  device?: DeviceProfileName | undefined;
  inventory?: { device: DeviceProfileName } | undefined;
}): DeviceProfileName | undefined {
  return step.device ?? step.inventory?.device;
}

function sortedUnion(keys: Iterable<string>): string[] {
  return [...new Set(keys)].sort(compareCodePoints);
}

/**
 * Merges the captures of one step's actions into the step's inventory.
 *
 * - `offered`: union by identity, `count` the max seen, `field` the first seen
 *   (a control whose facts change mid-step keeps its first reading), sorted.
 * - `used`: in order, deduped by (identity, via). `ambiguous` is OR-ed: a use
 *   that was ambiguous in any action never counts as coverage.
 * - `sent`: union by (kind, method, path), keys unioned and sorted.
 * - `truncated`: the captures' own, plus whatever the step caps cut here, plus
 *   `offered` when no action read the list at all (incomplete, not empty).
 *
 * Undefined when no capture was supplied, which keeps the event absent.
 * Captures with no `offered` (a failed or aborted action) still contribute
 * `used` and `sent`.
 */
export function mergeInventory(
  persona: string,
  captures: readonly ControlCapture[],
): ControlInventory | undefined {
  const first = captures[0];
  if (first === undefined) return undefined;

  const truncated = new Set<"offered" | "used" | "sent">();
  const offered = new Map<string, OfferedControl>();
  const used = new Map<string, ControlUse>();
  const sent = new Map<string, Sent>();

  let anyRead = false;
  for (const capture of captures) {
    if (capture.offered !== undefined) anyRead = true;
    for (const part of capture.truncated ?? []) truncated.add(part);
    for (const control of capture.offered ?? []) {
      const key = controlKey(control);
      const seen = offered.get(key);
      if (seen === undefined) {
        offered.set(key, control);
      } else if (control.count !== undefined && control.count > (seen.count ?? 1)) {
        offered.set(key, { ...seen, count: control.count });
      }
    }
    for (const use of capture.used) {
      const key = `${controlKey(use)}${SEP}${use.via}`;
      const seen = used.get(key);
      if (seen === undefined) used.set(key, use);
      else if (use.ambiguous === true && seen.ambiguous !== true) {
        used.set(key, { ...seen, ambiguous: true });
      }
    }
    for (const request of capture.sent) {
      const key = [request.kind, request.method, request.path].join(SEP);
      const seen = sent.get(key);
      sent.set(
        key,
        seen === undefined
          ? { ...request, keys: sortedUnion(request.keys) }
          : { ...seen, keys: sortedUnion([...seen.keys, ...request.keys]) },
      );
    }
  }

  // No action read the list (waitForURL, a failure): `[]` would look like a page
  // that offers nothing, so say the reading is incomplete, as a cut one is.
  if (!anyRead) truncated.add("offered");

  const caps = INVENTORY_LIMITS.step;
  let offeredList = [...offered.entries()]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([, control]) => control);
  let usedList = [...used.values()];
  let sentList = [...sent.values()].sort((a, b) =>
    compareCodePoints([a.kind, a.method, a.path].join(SEP), [b.kind, b.method, b.path].join(SEP)),
  );
  if (offeredList.length > caps.offered) {
    offeredList = offeredList.slice(0, caps.offered);
    truncated.add("offered");
  }
  if (usedList.length > caps.used) {
    usedList = usedList.slice(0, caps.used);
    truncated.add("used");
  }
  if (sentList.length > caps.sent) {
    sentList = sentList.slice(0, caps.sent);
    truncated.add("sent");
  }
  // A union of keys can pass the per-request cap even when no capture did.
  sentList = sentList.map((request) => {
    if (request.keys.length <= INVENTORY_LIMITS.keys) return request;
    truncated.add("sent");
    return { ...request, keys: request.keys.slice(0, INVENTORY_LIMITS.keys) };
  });

  const order = ["offered", "used", "sent"] as const;
  const truncatedList = order.filter((part) => truncated.has(part));
  return {
    device: first.device,
    persona,
    offered: offeredList,
    used: usedList,
    sent: sentList,
    ...(truncatedList.length > 0 ? { truncated: truncatedList } : {}),
  };
}
