// Per-instance ids, folded before devices are compared (ADR-009 D6, D7). Pure
// and isomorphic, like compare.ts, which imports it.
//
// A suite that isolates each scenario instance seeds its own data, so the same
// page is `/namespaces/store-6d6700/workflows` on the desktop instance and
// `/namespaces/store-713a5e/workflows` on the laptop one, and a row links to
// each instance's own run id. Capture already templates id-LIKE path segments
// (UUIDs, numbers); a slug with a random suffix does not look like an id, and
// only the other instances prove it is one. Names are captured as shown.

import {
  CHROME_PAGE,
  type ControlIdentity,
  type ControlInventory,
  type OfferedControl,
} from "../contracts/inventory.js";
import type { RunScenarioResult } from "../contracts/report.js";
import { templateSegment } from "../executors/id-segments.js";
import { controlKey } from "./inventory.js";

/** The placeholder capture already writes for id-like segments, so a baseline reads one vocabulary. */
const FOLDED = ":id";
/** A form container is `form <action path>` (S3); its path holds the same ids as the page. */
const FORM = "form ";
/** Stands in for a member's own segments in a path's shape; never appears in a path. */
const OWN = "\u001f";

/** What one instance folds: path segments to `:id`, and control names to their placeholder. */
export interface InstanceFold {
  segments: ReadonlySet<string>;
  names: ReadonlyMap<string, string>;
}

export type InstanceIds = ReadonlyMap<RunScenarioResult, InstanceFold>;

const NONE: InstanceFold = { segments: new Set(), names: new Map() };

function pathsOf(inventory: ControlInventory): string[] {
  const paths: string[] = [];
  for (const control of [...inventory.offered, ...inventory.used]) {
    if (control.page !== CHROME_PAGE) paths.push(control.page);
    if (control.container.startsWith(FORM)) paths.push(control.container.slice(FORM.length));
  }
  for (const request of inventory.sent) paths.push(request.path);
  return paths;
}

/** Each member's paths, per step ordinal. */
function pathsByStep(member: RunScenarioResult): string[][][] {
  return member.report.steps.map((step) =>
    // A page appears once per control on it; one copy is enough to match.
    step.inventory === undefined
      ? []
      : [...new Set(pathsOf(step.inventory))].map((path) => path.split("/")),
  );
}

function segmentsOf(steps: readonly string[][][]): Set<string> {
  const segments = new Set<string>();
  for (const paths of steps) for (const path of paths) for (const s of path) segments.add(s);
  return segments;
}

function namesOf(member: RunScenarioResult): Set<string> {
  const names = new Set<string>();
  for (const step of member.report.steps) {
    for (const control of [...(step.inventory?.offered ?? []), ...(step.inventory?.used ?? [])]) {
      names.add(control.name);
    }
  }
  return names;
}

/** Each set's values that no other set holds. */
function ownOf(sets: readonly Set<string>[]): Set<string>[] {
  return sets.map((mine, i) => {
    const others = new Set<string>();
    sets.forEach((theirs, j) => {
      if (j !== i) for (const value of theirs) others.add(value);
    });
    return new Set([...mine].filter((value) => value !== "" && !others.has(value)));
  });
}

/**
 * What each member folds.
 *
 * Path segments: its own data, meaning segments no other member of the group
 * ever shows, each matched to exactly one counterpart in every other member.
 *
 * Two paths match when they share a step and are equal except where both hold
 * their own member's segments. The one-to-one test is what keeps a real
 * difference visible: a desktop-only `/settings/advanced` with no counterpart
 * stays as it is, and a segment that matches two different counterparts (two
 * records on one page) is never folded, because no single placeholder could
 * stand for both.
 *
 * Control names: a name no other member shows, when it is one of those
 * segments or looks like an id by capture's own rule (a run's UUID as link
 * text). Several rows folding into one identity is reported as ambiguous, so
 * none of them can stand in as coverage for the others (D7).
 *
 * Members that share their data fold nothing, so a suite without per-instance
 * seeding compares exactly as before.
 */
export function instanceIds(members: readonly RunScenarioResult[]): InstanceIds {
  const steps = members.map(pathsByStep);
  const own = ownOf(steps.map(segmentsOf));
  const ownNames = ownOf(members.map(namesOf));

  const shape = (i: number, path: readonly string[]) =>
    path.map((s) => (own[i]?.has(s) ? OWN : s)).join("/");

  // counterparts[i][j]: each own segment of member i -> the own segments of member j it lines up with.
  const counterparts = members.map(() => members.map(() => new Map<string, Set<string>>()));
  for (let i = 0; i < members.length; i++) {
    for (let j = 0; j < members.length; j++) {
      if (i === j) continue;
      const pairs = counterparts[i]?.[j] as Map<string, Set<string>>;
      const length = Math.min(steps[i]?.length ?? 0, steps[j]?.length ?? 0);
      for (let ordinal = 0; ordinal < length; ordinal++) {
        const theirs = new Map<string, string[][]>();
        for (const path of steps[j]?.[ordinal] ?? []) {
          const key = shape(j, path);
          if (!key.includes(OWN)) continue;
          const list = theirs.get(key);
          if (list === undefined) theirs.set(key, [path]);
          else list.push(path);
        }
        for (const path of steps[i]?.[ordinal] ?? []) {
          const key = shape(i, path);
          if (!key.includes(OWN)) continue;
          for (const match of theirs.get(key) ?? []) {
            path.forEach((segment, at) => {
              if (!own[i]?.has(segment)) return;
              const seen = pairs.get(segment);
              const counterpart = match[at] as string;
              if (seen === undefined) pairs.set(segment, new Set([counterpart]));
              else seen.add(counterpart);
            });
          }
        }
      }
    }
  }

  const ids = new Map<RunScenarioResult, InstanceFold>();
  members.forEach((member, i) => {
    const folded = new Set<string>();
    for (const segment of own[i] ?? []) {
      if (segment === FOLDED) continue;
      const oneToOne = members.every((_, j) => {
        if (j === i) return true;
        const matched = counterparts[i]?.[j]?.get(segment);
        if (matched?.size !== 1) return false;
        const [counterpart] = matched;
        return counterparts[j]?.[i]?.get(counterpart as string)?.size === 1;
      });
      if (oneToOne) folded.add(segment);
    }
    const names = new Map<string, string>();
    for (const name of ownNames[i] ?? []) {
      const placeholder = folded.has(name) ? FOLDED : templateSegment(name);
      if (placeholder !== name) names.set(name, placeholder);
    }
    ids.set(member, { segments: folded, names });
  });
  return ids;
}

function foldPath(path: string, ids: ReadonlySet<string>): string {
  return path
    .split("/")
    .map((s) => (ids.has(s) ? FOLDED : s))
    .join("/");
}

function folds(fold: InstanceFold): boolean {
  return fold.segments.size > 0 || fold.names.size > 0;
}

export function foldIdentity<T extends ControlIdentity>(control: T, fold: InstanceFold = NONE): T {
  if (!folds(fold)) return control;
  const { segments, names } = fold;
  return {
    ...control,
    page: control.page === CHROME_PAGE ? control.page : foldPath(control.page, segments),
    container: control.container.startsWith(FORM)
      ? FORM + foldPath(control.container.slice(FORM.length), segments)
      : control.container,
    name: names.get(control.name) ?? control.name,
  };
}

/** Folded offers that now share an identity are one control, counted as many. */
function mergeOffered(offered: readonly OfferedControl[]): OfferedControl[] {
  const merged = new Map<string, OfferedControl>();
  for (const control of offered) {
    const key = controlKey(control);
    const seen = merged.get(key);
    if (seen === undefined) merged.set(key, control);
    else merged.set(key, { ...seen, count: (seen.count ?? 1) + (control.count ?? 1) });
  }
  return [...merged.values()];
}

export function foldInventory(
  inventory: ControlInventory,
  fold: InstanceFold = NONE,
): ControlInventory {
  if (!folds(fold)) return inventory;
  return {
    ...inventory,
    offered: mergeOffered(inventory.offered.map((control) => foldIdentity(control, fold))),
    used: inventory.used.map((use) => foldIdentity(use, fold)),
    sent: inventory.sent.map((request) => ({
      ...request,
      path: foldPath(request.path, fold.segments),
    })),
  };
}
