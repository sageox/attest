/**
 * How one event is written in `events.jsonl`. An operation carries its
 * envelope's diagnostics twice: in `operation.envelope.diagnostics` and, as a
 * prefix, in `operation.diagnostics`. Every REST response body rides in them, so
 * the second copy was 44% of the journal bytes measured over real suites.
 *
 * The line keeps `operation.diagnostics`, the list tools outside this package
 * read, and replaces the envelope's list with its length:
 * `envelope.diagnosticsShared: n`. Reading restores the full event, so every
 * fold sees what the runner emitted. A line without the marker reads as is.
 */

import type { RunEvent } from "./events.js";

const SHARED = "diagnosticsShared";

export function encodeJournalLine(event: RunEvent): string {
  return `${JSON.stringify(slim(event))}\n`;
}

function slim(event: RunEvent): unknown {
  if (event.kind !== "operation-finished") return event;
  const { operation } = event;
  const envelope = operation.envelope;
  // An empty list costs less than its marker.
  if (envelope === undefined || envelope.diagnostics.length === 0) return event;
  const { diagnostics, ...rest } = envelope;
  // Checked, not assumed: if the two lists ever diverge, both are written.
  // Compared as JSON because this module also ships to the browser.
  const shared = diagnostics.every(
    (d, i) => JSON.stringify(d) === JSON.stringify(operation.diagnostics[i]),
  );
  if (!shared) return event;
  return {
    ...event,
    operation: { ...operation, envelope: { ...rest, [SHARED]: diagnostics.length } },
  };
}

type Loose = Record<string, unknown>;

function isObject(value: unknown): value is Loose {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Undoes {@link encodeJournalLine} on one parsed line, before the strict event
 * parse. A marker that does not fit its list is left in place, so that parse
 * refuses the line instead of a wrong list being invented here.
 */
export function restoreJournalEvent(parsed: unknown): unknown {
  if (!isObject(parsed) || !isObject(parsed.operation)) return parsed;
  const { operation } = parsed;
  if (!isObject(operation.envelope) || !Array.isArray(operation.diagnostics)) return parsed;
  const { [SHARED]: count, ...envelope } = operation.envelope;
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > operation.diagnostics.length ||
    "diagnostics" in envelope
  )
    return parsed;
  const diagnostics = operation.diagnostics.slice(0, count);
  return { ...parsed, operation: { ...operation, envelope: { ...envelope, diagnostics } } };
}
