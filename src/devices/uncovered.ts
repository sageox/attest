// D7: the uncovered-control gate (ADR-009). A control one device offers and
// another lacks must be exercised by some step on the device that has it, or
// be recorded in the baseline. Pure and isomorphic.

import type { DeviceProfileName } from "../contracts/device-profile.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import {
  type BaselineEntry,
  type BaselineFile,
  CHROME_PAGE,
  DEVICE_BASELINE_STALE_CODE,
  DEVICE_UNCOVERED_CONTROL_CODE,
  type DeviceGate,
  type RunDevices,
} from "../contracts/inventory.js";
import type { RunScenarioResult } from "../contracts/report.js";
import { compareDevices, deviceGroups, displayOrder, stepSlices } from "./compare.js";
import { foldIdentity } from "./instance-ids.js";
import { compareCodePoints, controlKey } from "./inventory.js";

const SEP = "\u001f";

/** The gate's wire cap (`deviceGateSchema`); the tail is cut, the diagnostics say how many. */
const MAX_LISTED = 500;
/** Diagnostics per run: one line each would bury a CI log, so the rest are counted. */
const MAX_DIAGNOSTICS = 50;

export type UncoveredFinding = DeviceGate["uncovered"][number];

export function baselineEntryKey(entry: BaselineEntry): string {
  return `${entry.device}${SEP}${controlKey(entry)}`;
}

/** Device display order, then page, container, role, name by code point. */
export function compareBaselineEntries(a: BaselineEntry, b: BaselineEntry): number {
  const order = displayOrder([a.device, b.device]);
  if (a.device !== b.device) return order[0] === a.device ? -1 : 1;
  return compareCodePoints(controlKey(a), controlKey(b));
}

/**
 * Every control that differs between devices in some group and that no step on
 * the device offering it uses.
 *
 * - "Used" is any non-ambiguous use on that device anywhere in the run, failed
 *   steps included, keyed by page + container + role + name so a `Save` used on
 *   `/settings` never covers a `Save` on `/profile`.
 * - A differing control whose identity is shared by 2+ controls (`count`) can
 *   never be attributed to one use, so it is always uncovered.
 */
export function findUncovered(scenarios: readonly RunScenarioResult[]): UncoveredFinding[] {
  const used = new Set<string>();
  for (const { report } of scenarios) {
    for (const step of report.steps) {
      for (const use of step.inventory?.used ?? []) {
        if (use.ambiguous === true) continue;
        used.add(`${step.inventory?.device}${SEP}${controlKey(use)}`);
      }
    }
  }

  // What every folded control was before per-instance ids folded, gathered from
  // every group before any finding is judged. A use is matched against these,
  // so it covers a control exactly as it did unfolded: in or out of a device
  // group, whatever order the scenarios ran in.
  const shownAs = new Map<string, Set<string>>();
  const found = new Map<string, UncoveredFinding & { lackingSet: Set<DeviceProfileName> }>();
  for (const group of deviceGroups(scenarios)) {
    for (const slice of stepSlices(group)) {
      for (const [device, entries] of slice.byDevice) {
        for (const entry of entries) {
          const fold = group.ids.get(entry.instance);
          for (const raw of entry.step.inventory?.offered ?? []) {
            const id = `${device}${SEP}${controlKey(foldIdentity(raw, fold))}`;
            const shown = `${device}${SEP}${controlKey(raw)}`;
            const keys = shownAs.get(id);
            if (keys === undefined) shownAs.set(id, new Set([shown]));
            else keys.add(shown);
          }
        }
      }
      const devices = displayOrder(slice.byDevice.keys());
      if (devices.length < 2) continue;
      const offeredBy = new Map<DeviceProfileName, Set<string>>();
      for (const device of devices) {
        const keys = new Set<string>();
        for (const { inventory } of slice.byDevice.get(device) ?? []) {
          for (const control of inventory.offered) keys.add(controlKey(control));
        }
        offeredBy.set(device, keys);
      }
      for (const device of devices) {
        for (const entry of slice.byDevice.get(device) ?? []) {
          for (const control of entry.inventory.offered) {
            const key = controlKey(control);
            const lacking = devices.filter((d) => d !== device && !offeredBy.get(d)?.has(key));
            if (lacking.length === 0) continue;
            const id = `${device}${SEP}${key}`;
            const seen = found.get(id);
            if (seen !== undefined) {
              for (const d of lacking) seen.lackingSet.add(d);
              if ((control.count ?? 1) >= 2) seen.ambiguous = true;
              continue;
            }
            found.set(id, {
              device,
              page: control.page,
              container: control.container,
              role: control.role,
              name: control.name,
              lackingOn: [],
              lackingSet: new Set(lacking),
              ...((control.count ?? 1) >= 2 ? { ambiguous: true as const } : {}),
              baselined: false,
              firstShown: {
                scenarioInstanceId: entry.instance.scenarioInstanceId,
                feature: entry.instance.feature,
                scenario: entry.instance.report.scenario,
                stepOrdinal: slice.ordinal,
                stepText: slice.stepText,
              },
            });
          }
        }
      }
    }
  }

  return [...found.entries()]
    .filter(
      ([id, finding]) =>
        finding.ambiguous === true || ![...(shownAs.get(id) ?? [id])].some((key) => used.has(key)),
    )
    .map(([, { lackingSet, ...finding }]) => ({
      ...finding,
      lackingOn: displayOrder(lackingSet),
    }))
    .sort(compareBaselineEntries);
}

export type NotJudgedReason = NonNullable<DeviceGate["reason"]>;

/**
 * Whether this run speaks for the whole suite. A narrowed run (scope, tag,
 * scenario, rerun, suite), a simulated one, or one with a scenario that did not
 * pass sees only part of the controls, so its gaps are warnings, not a verdict.
 */
export function notJudgedReason(input: {
  filtered: boolean;
  dryRun: boolean;
  browserReal: boolean;
  scenarios: readonly RunScenarioResult[];
}): NotJudgedReason | undefined {
  if (input.filtered) return "filtered";
  if (input.dryRun) return "dry-run";
  if (!input.browserReal) return "simulated";
  if (input.scenarios.some((s) => s.report.outcome !== "passed")) return "scenarios-not-passed";
  return undefined;
}

const sameWords = (words: string[]): string => words.join(" and ");

function describe(entry: BaselineEntry): string {
  const where = entry.page === CHROME_PAGE ? "on every page" : `on ${entry.page}`;
  const container = entry.container === "" ? "" : `${entry.container} `;
  return `${entry.role} "${entry.name}" (${container}${where})`;
}

function uncoveredMessage(finding: UncoveredFinding): string {
  const first = finding.firstShown;
  const shown = `First shown at step ${first.stepOrdinal + 1} of "${first.scenario}".`;
  const head = `${finding.device} shows ${describe(finding)} that ${sameWords(finding.lackingOn)} lacks`;
  return finding.ambiguous === true
    ? `${head}; several controls share this identity, so no use can be attributed to one. ${shown} Remedy: give them distinct names or containers.`
    : `${head}; no ${finding.device} step uses it. ${shown}`;
}

function capped(
  diagnostics: Diagnostic[],
  severity: Diagnostic["severity"],
  code: string,
  noun: string,
) {
  if (diagnostics.length <= MAX_DIAGNOSTICS) return diagnostics;
  const rest = diagnostics.length - MAX_DIAGNOSTICS;
  return [
    ...diagnostics.slice(0, MAX_DIAGNOSTICS),
    { severity, code, message: `and ${rest} more ${noun}; the report lists them all` },
  ];
}

export interface DeviceJudgementResult {
  devices: RunDevices;
  diagnostics: Diagnostic[];
  fail: boolean;
}

/**
 * D6 and D7 for one finished run: the comparisons, and the gate over the
 * baseline. `baseline` is the parsed file (undefined when none exists) and
 * `baselinePath` its acceptance-relative path, or null when absent.
 *
 * A judged run fails on a non-baselined gap and on a stale baseline entry
 * (one the run no longer finds), so a fixed gap must leave the file and can
 * never later hide a regression of the same control. A run that is not judged
 * reports the same gaps as warnings and never fails.
 */
export function judgeDevices(input: {
  scenarios: readonly RunScenarioResult[];
  baseline: BaselineFile | undefined;
  baselinePath: string | null;
  notJudged: NotJudgedReason | undefined;
}): DeviceJudgementResult {
  const comparisons = compareDevices(input.scenarios);
  const judged = input.notJudged === undefined;
  const baselineKeys = new Set((input.baseline?.uncovered ?? []).map(baselineEntryKey));
  const found = findUncovered(input.scenarios).map(
    (finding): UncoveredFinding => ({
      ...finding,
      baselined: baselineKeys.has(baselineEntryKey(finding)),
    }),
  );
  const foundKeys = new Set(found.map(baselineEntryKey));
  const stale = judged
    ? (input.baseline?.uncovered ?? []).filter((entry) => !foundKeys.has(baselineEntryKey(entry)))
    : [];
  const open = found.filter((finding) => !finding.baselined);

  const severity = judged ? "error" : "warning";
  const diagnostics: Diagnostic[] = [
    ...capped(
      open.map((finding) => ({
        severity,
        code: DEVICE_UNCOVERED_CONTROL_CODE,
        message: uncoveredMessage(finding),
      })),
      severity,
      DEVICE_UNCOVERED_CONTROL_CODE,
      "uncovered controls",
    ),
    ...capped(
      stale.map((entry) => ({
        severity: "error" as const,
        code: DEVICE_BASELINE_STALE_CODE,
        message: `the baseline lists ${entry.device} ${describe(entry)}, but this run no longer finds that gap. Remove it from ${input.baselinePath ?? "the baseline"} (attest baseline rewrites the file without it).`,
      })),
      "error",
      DEVICE_BASELINE_STALE_CODE,
      "stale baseline entries",
    ),
  ];

  const gate: DeviceGate = {
    status: !judged ? "not-judged" : open.length > 0 || stale.length > 0 ? "failed" : "passed",
    ...(input.notJudged !== undefined ? { reason: input.notJudged } : {}),
    uncovered: found.slice(0, MAX_LISTED),
    stale: stale.slice(0, MAX_LISTED),
    baseline: input.baselinePath,
  };
  return { devices: { comparisons, gate }, diagnostics, fail: gate.status === "failed" };
}
