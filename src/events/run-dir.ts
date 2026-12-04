/**
 * `runId` is joined into `<runsRoot>/<runId>/` before any schema parses it
 * (the journal writer mkdirs in its constructor), so every path builder gates
 * it here. The contract schemas are read-side parses and do not protect writes.
 */

import { pathSegmentSchema } from "../contracts/json.js";

/** Returns `runId` if it names exactly one directory entry; throws a plain
 *  `Error` otherwise. */
export function assertRunIdSegment(runId: string): string {
  const parsed = pathSegmentSchema.safeParse(runId);
  if (parsed.success) return parsed.data;
  throw new Error(
    `runId ${JSON.stringify(runId)} is not a path segment: a run's journal and report live at <runsRoot>/<runId>/, so this id would write outside the runs root (${parsed.error.issues[0]?.message ?? "invalid path segment"})`,
  );
}
