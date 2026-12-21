// D6: what a scenario offered on each device, step by step (ADR-009). Pure and
// isomorphic: the dashboard bundle imports it too.

import { corpusInstanceId } from "../compiler/devices.js";
import { DEVICE_PROFILE_NAMES, type DeviceProfileName } from "../contracts/device-profile.js";
import {
  CHROME_PAGE,
  type ControlIdentity,
  type ControlInventory,
  type DeviceComparison,
  type FieldFacts,
  type OfferedControl,
  type Sent,
} from "../contracts/inventory.js";
import type { GherkinStep, RunScenarioResult } from "../contracts/report.js";
import { type InstanceIds, foldInventory, instanceIds } from "./instance-ids.js";
import { compareCodePoints, controlKey } from "./inventory.js";

const SEP = "\u001f";

/** The wire caps of `deviceComparisonSchema`; whatever they cut is the tail, never the first split. */
const MAX_STEPS = 20;
const MAX_CONTROLS = 32;
const MAX_FIELDS = 16;
const MAX_SENT = 16;

/** The instances of one scenario, one per device (`-d-<device>` ids folded back). */
export interface DeviceGroup {
  /** The corpus instance id the members share. */
  id: string;
  members: RunScenarioResult[];
  /** The members' devices in contract display order, at least two. */
  devices: DeviceProfileName[];
  /** Each member's own per-instance ids, compared as `:id`. */
  ids: InstanceIds;
}

export function displayOrder(devices: Iterable<DeviceProfileName>): DeviceProfileName[] {
  const present = new Set(devices);
  return DEVICE_PROFILE_NAMES.filter((name) => present.has(name));
}

/** Groups in first-appearance order; a scenario that ran on one device forms none. */
export function deviceGroups(scenarios: readonly RunScenarioResult[]): DeviceGroup[] {
  const byId = new Map<string, RunScenarioResult[]>();
  for (const scenario of scenarios) {
    const device = scenario.report.device;
    if (device === undefined) continue;
    const id = corpusInstanceId(scenario.scenarioInstanceId, device);
    const members = byId.get(id);
    if (members === undefined) byId.set(id, [scenario]);
    else members.push(scenario);
  }
  const groups: DeviceGroup[] = [];
  for (const [id, members] of byId) {
    const devices = displayOrder(
      members.flatMap((m) => (m.report.device ? [m.report.device] : [])),
    );
    if (devices.length >= 2) groups.push({ id, members, devices, ids: instanceIds(members) });
  }
  return groups;
}

/** One instance's reading of one step. */
export interface SliceEntry {
  instance: RunScenarioResult;
  step: GherkinStep;
  inventory: ControlInventory;
}

export interface StepSlice {
  ordinal: number;
  stepText: string;
  /**
   * Passed steps with a complete `offered` reading, by the REAL device the browser ran
   * (`inventory.device`), so a persona pinned to one device compares as that
   * device in every instance. A failed step's inventory holds no `offered`, so
   * comparing it would report every control as lacking.
   */
  byDevice: Map<DeviceProfileName, SliceEntry[]>;
  /** Some member had a step here that could not be compared (failed, skipped, no reading). */
  partial: boolean;
}

/** Walks the group's steps by ordinal. Steps beyond the shortest member are still visited. */
export function stepSlices(group: DeviceGroup): StepSlice[] {
  const length = Math.max(...group.members.map((m) => m.report.steps.length));
  const slices: StepSlice[] = [];
  for (let ordinal = 0; ordinal < length; ordinal++) {
    const byDevice = new Map<DeviceProfileName, SliceEntry[]>();
    let eligible = 0;
    let stepText = "";
    for (const instance of group.members) {
      const step = instance.report.steps[ordinal];
      if (step === undefined) continue;
      if (stepText === "") stepText = step.stepText;
      if (step.inventory === undefined || step.status !== "passed") continue;
      // A cut or never-read list would turn its missing controls into false gaps.
      if (step.inventory.truncated?.includes("offered")) continue;
      const inventory = foldInventory(step.inventory, group.ids.get(instance));
      eligible += 1;
      const entries = byDevice.get(inventory.device);
      const entry = { instance, step, inventory };
      if (entries === undefined) byDevice.set(inventory.device, [entry]);
      else entries.push(entry);
    }
    // A non-web step has no inventory anywhere: nothing to compare and nothing lost.
    const anyReading = group.members.some((m) => m.report.steps[ordinal]?.inventory !== undefined);
    slices.push({
      ordinal,
      stepText,
      byDevice,
      partial: anyReading && eligible < group.members.length,
    });
  }
  return slices;
}

function identityOf(control: ControlIdentity): ControlIdentity {
  return {
    page: control.page,
    container: control.container,
    role: control.role,
    name: control.name,
  };
}

/** The union of a device's readings of one step, by identity (first field reading wins). */
function offeredOn(entries: readonly SliceEntry[]): Map<string, OfferedControl> {
  const offered = new Map<string, OfferedControl>();
  for (const { inventory } of entries) {
    for (const control of inventory.offered) {
      const key = controlKey(control);
      if (!offered.has(key)) offered.set(key, control);
    }
  }
  return offered;
}

function sentOn(entries: readonly SliceEntry[]): Map<string, Sent> {
  const sent = new Map<string, Sent>();
  for (const { inventory } of entries) {
    for (const request of inventory.sent) {
      const key = [request.kind, request.method, request.path].join(SEP);
      const seen = sent.get(key);
      sent.set(
        key,
        seen === undefined
          ? request
          : {
              ...seen,
              keys: [...new Set([...seen.keys, ...request.keys])].sort(compareCodePoints),
            },
      );
    }
  }
  return sent;
}

function sameFacts(a: FieldFacts, b: FieldFacts): boolean {
  return (
    a.type === b.type && a.required === b.required && a.inputMode === b.inputMode && a.key === b.key
  );
}

type Difference = {
  control: ControlIdentity;
  on: DeviceProfileName[];
  lacking: DeviceProfileName[];
};

type StepDifferences = NonNullable<DeviceComparison["steps"][number]>;

function differencesAt(slice: StepSlice): StepDifferences | undefined {
  const devices = displayOrder(slice.byDevice.keys());
  const offered = new Map<DeviceProfileName, Map<string, OfferedControl>>();
  const sent = new Map<DeviceProfileName, Map<string, Sent>>();
  for (const device of devices) {
    const entries = slice.byDevice.get(device) ?? [];
    offered.set(device, offeredOn(entries));
    sent.set(device, sentOn(entries));
  }

  const keys = new Set<string>();
  for (const map of offered.values()) for (const key of map.keys()) keys.add(key);
  const controls: Difference[] = [];
  const chrome: Difference[] = [];
  const fields: NonNullable<StepDifferences["fields"]> = [];
  for (const key of [...keys].sort(compareCodePoints)) {
    const on = devices.filter((d) => offered.get(d)?.has(key));
    const sample = offered.get(on[0] as DeviceProfileName)?.get(key) as OfferedControl;
    const control = identityOf(sample);
    if (on.length < devices.length) {
      const lacking = devices.filter((d) => !on.includes(d));
      // Responsive chrome (a hamburger menu) differs by design: it is reported,
      // and never the reason a scenario "splits" (S4). D7 still gates it.
      (control.page === CHROME_PAGE ? chrome : controls).push({ control, on, lacking });
      continue;
    }
    if (control.page === CHROME_PAGE) continue;
    const byDevice: Record<string, FieldFacts> = {};
    for (const device of on) {
      const field = offered.get(device)?.get(key)?.field;
      if (field !== undefined) byDevice[device] = field;
    }
    const facts = Object.values(byDevice);
    const first = facts[0];
    if (first !== undefined && facts.length >= 2 && facts.some((f) => !sameFacts(first, f))) {
      fields.push({ control, byDevice });
    }
  }

  const sentKeys = new Set<string>();
  for (const map of sent.values()) for (const key of map.keys()) sentKeys.add(key);
  const sentDiffs: StepDifferences["sent"] = [];
  for (const key of [...sentKeys].sort(compareCodePoints)) {
    const on = devices.filter((d) => sent.get(d)?.has(key));
    const sample = sent.get(on[0] as DeviceProfileName)?.get(key) as Sent;
    const lacking = devices.filter((d) => !on.includes(d));
    const keysByDevice: Record<string, string[]> = {};
    for (const device of on) keysByDevice[device] = sent.get(device)?.get(key)?.keys ?? [];
    const lists = Object.values(keysByDevice).map((list) => list.join(SEP));
    const keysDiffer = on.length >= 2 && new Set(lists).size > 1;
    if (lacking.length === 0 && !keysDiffer) continue;
    sentDiffs.push({
      sent: { kind: sample.kind, method: sample.method, path: sample.path },
      on,
      lacking,
      ...(keysDiffer ? { keysByDevice } : {}),
    });
  }

  if (
    controls.length === 0 &&
    chrome.length === 0 &&
    fields.length === 0 &&
    sentDiffs.length === 0
  ) {
    return undefined;
  }
  return {
    stepOrdinal: slice.ordinal,
    stepText: slice.stepText,
    controls: controls.slice(0, MAX_CONTROLS),
    ...(chrome.length > 0 ? { chrome: chrome.slice(0, MAX_CONTROLS) } : {}),
    ...(fields.length > 0 ? { fields: fields.slice(0, MAX_FIELDS) } : {}),
    sent: sentDiffs.slice(0, MAX_SENT),
  };
}

/** Whether a step's differences are more than chrome (S4). */
function splits(step: StepDifferences): boolean {
  return step.controls.length > 0 || (step.fields?.length ?? 0) > 0 || step.sent.length > 0;
}

/** The wire cap keeps the head, except the first split's step, which the report links to. */
function capSteps(steps: StepDifferences[], firstSplit: StepDifferences | undefined) {
  if (steps.length <= MAX_STEPS || firstSplit === undefined) return steps.slice(0, MAX_STEPS);
  const head = steps.slice(0, MAX_STEPS);
  if (head.includes(firstSplit)) return head;
  return [...head.slice(0, MAX_STEPS - 1), firstSplit];
}

/**
 * Compares every device group of a run, step by step. Only steps every
 * instance ran and passed are compared, so a failure upstream can never line
 * the steps up wrongly: it marks the comparison `partial` instead. What the
 * driver DID (`used`) is not compared; per-device verbs differ on purpose.
 */
export function compareDevices(scenarios: readonly RunScenarioResult[]): DeviceComparison[] {
  return deviceGroups(scenarios).map((group): DeviceComparison => {
    let compared = 0;
    let partial = false;
    const steps: StepDifferences[] = [];
    for (const slice of stepSlices(group)) {
      if (slice.partial) partial = true;
      if (slice.byDevice.size < 2) continue;
      compared += 1;
      const found = differencesAt(slice);
      if (found !== undefined) steps.push(found);
    }
    const firstSplit = steps.find(splits);
    const first = group.members[0] as RunScenarioResult;
    return {
      group: group.id,
      feature: first.feature,
      scenario: first.report.scenario,
      devices: group.devices,
      verdict: compared === 0 ? "incomparable" : firstSplit !== undefined ? "splits" : "uniform",
      ...(firstSplit !== undefined ? { splitAt: firstSplit.stepOrdinal } : {}),
      ...(partial ? { partial: true as const } : {}),
      steps: capSteps(steps, firstSplit),
    };
  });
}
