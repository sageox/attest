// D7 baseline file I/O (ADR-009): the recorded, shrink-only list of known
// uncovered controls. The canonical form keeps hand edits one-line diffs.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BaselineEntry,
  type BaselineFile,
  baselineFileSchema,
} from "../contracts/inventory.js";
import { baselineEntryKey, compareBaselineEntries } from "./uncovered.js";

export const BASELINE_FILENAME = "uncovered-controls.baseline.json";

export function baselinePathIn(acceptanceRoot: string): string {
  return join(acceptanceRoot, BASELINE_FILENAME);
}

/** Sorted by device display order then identity, unique. */
export function canonicalBaseline(entries: readonly BaselineEntry[]): BaselineFile {
  const unique = new Map(entries.map((entry) => [baselineEntryKey(entry), entry]));
  return {
    version: 1,
    uncovered: [...unique.values()]
      .map(({ device, page, container, role, name }) => ({ device, page, container, role, name }))
      .sort(compareBaselineEntries),
  };
}

export function serializeBaseline(file: BaselineFile): string {
  return `${JSON.stringify(canonicalBaseline(file.uncovered), null, 2)}\n`;
}

export class BaselineError extends Error {}

/**
 * The parsed baseline, or undefined when no file exists. Strict: an unknown
 * key, an unsorted list or a duplicate is refused, so the file only ever
 * changes by reviewable one-line diffs.
 */
export function readBaseline(path: string): BaselineFile | undefined {
  if (!existsSync(path)) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new BaselineError(`${path} is not valid JSON (${(err as Error).message})`);
  }
  const parsed = baselineFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new BaselineError(
      `${path} is not a baseline file: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  }
  // Re-parsed so both sides carry the schema's key order.
  const canonical = baselineFileSchema.parse(canonicalBaseline(parsed.data.uncovered));
  if (JSON.stringify(canonical) !== JSON.stringify(parsed.data)) {
    throw new BaselineError(
      `${path} is not canonical (unsorted or duplicate entries); \`attest baseline\` rewrites it`,
    );
  }
  return parsed.data;
}

export interface ShrunkBaseline {
  file: BaselineFile;
  /** Gaps the run found that the existing file does not list. They are never added. */
  newGaps: BaselineEntry[];
}

/**
 * What `attest baseline` writes. With no existing file it adopts every gap
 * found. With one it keeps only entries still found (old ∩ current), so the
 * command can shrink a baseline and never grow it.
 */
export function shrinkBaseline(
  existing: BaselineFile | undefined,
  found: readonly BaselineEntry[],
): ShrunkBaseline {
  if (existing === undefined) return { file: canonicalBaseline(found), newGaps: [] };
  const foundKeys = new Set(found.map(baselineEntryKey));
  const oldKeys = new Set(existing.uncovered.map(baselineEntryKey));
  return {
    file: canonicalBaseline(existing.uncovered.filter((e) => foundKeys.has(baselineEntryKey(e)))),
    newGaps: canonicalBaseline(found.filter((e) => !oldKeys.has(baselineEntryKey(e)))).uncovered,
  };
}

export function writeBaseline(path: string, file: BaselineFile): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, serializeBaseline(file));
  renameSync(tmp, path);
}
