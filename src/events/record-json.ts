/**
 * Serializes a run record with its outline indented and everything below it on
 * one line per item. Full pretty-printing cost a third of a large
 * `run-report.json` in leading spaces alone; one single line would make the file
 * useless to `grep`, `sed -n`, diffs and agents that read files by line.
 */
export function serializeRecordJson(value: unknown, outlineDepth: number): string {
  return `${write(value, outlineDepth, "")}\n`;
}

function write(value: unknown, depth: number, indent: string): string {
  // `JSON.stringify` stays the only encoder of leaves and keys, so the parsed
  // document is identical to what a plain stringify would give.
  if (depth === 0 || value === null || typeof value !== "object") return JSON.stringify(value);
  const inner = `${indent}  `;
  const isArray = Array.isArray(value);
  const items = isArray
    ? // A hole or undefined is `null` in an array, as JSON.stringify has it.
      value.map((item) => write(item === undefined ? null : item, depth - 1, inner))
    : Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => `${JSON.stringify(key)}: ${write(item, depth - 1, inner)}`);
  const [open, close] = isArray ? "[]" : "{}";
  if (items.length === 0) return `${open}${close}`;
  return `${open}\n${inner}${items.join(`,\n${inner}`)}\n${indent}${close}`;
}
