import { describe, expect, it } from "vitest";

import { serializeRecordJson } from "../../src/events/record-json.js";

describe("serializeRecordJson", () => {
  const record = {
    runId: "run_1",
    gone: undefined,
    empty: [],
    none: {},
    nil: null,
    scenarios: [
      { id: "a", 'quoted "key"': "line\nbreak \u2028", nested: { n: [1, { deep: true }] } },
      { id: "b", holes: [undefined, 1] },
    ],
  };

  it("parsesToExactlyWhatJsonStringifyWouldGive_atEveryDepth", () => {
    for (let depth = 0; depth <= 8; depth++)
      expect(JSON.stringify(JSON.parse(serializeRecordJson(record, depth)))).toBe(
        JSON.stringify(record),
      );
  });

  it("keepsOneItemPerLineBelowTheOutline_soTheFileCanBeReadByLine", () => {
    const lines = serializeRecordJson(record, 2).split("\n");
    const rows = lines.filter((line) => line.startsWith("    {"));
    expect(rows.map((row) => JSON.parse(row.replace(/,$/, "")).id)).toEqual(["a", "b"]);
  });
});
