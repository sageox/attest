import { describe, expect, it } from "vitest";

import { extractResultSchema } from "../../src/executors/web-extract-schema.js";

// Both nullable spellings must keep the field's value check after
// z.fromJSONSchema (an experimental converter): Zod >= 4.6 emits a type list
// for unconstrained primitives and anyOf for everything else.
const primitives = [
  { type: "string", ok: "text", wrong: [42, true] },
  { type: "number", ok: 1.5, wrong: ["1.5", false] },
  { type: "integer", ok: 3, wrong: [3.5, "3"] },
  { type: "boolean", ok: false, wrong: ["false", 0] },
] as const;

function objectWith(field: Record<string, unknown>) {
  return extractResultSchema({
    type: "object",
    properties: { field },
    required: ["field"],
    additionalProperties: false,
  } as never);
}

describe("web.extract nullable schema forms", () => {
  for (const { type, ok, wrong } of primitives) {
    const spellings: Array<[string, Record<string, unknown>]> = [
      [`[${type}, null]`, { type: [type, "null"] }],
      [`[null, ${type}]`, { type: ["null", type] }],
      [`anyOf ${type}|null`, { anyOf: [{ type }, { type: "null" }] }],
    ];
    for (const [name, field] of spellings) {
      it(`${name} accepts null and a ${type}, and refuses other types`, () => {
        const schema = objectWith(field);
        expect(schema.safeParse({ field: null }).success).toBe(true);
        expect(schema.safeParse({ field: ok }).success).toBe(true);
        for (const value of wrong) expect(schema.safeParse({ field: value }).success).toBe(false);
        expect(schema.safeParse({}).success).toBe(false);
      });
    }
  }
});
