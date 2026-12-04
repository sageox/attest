import { z } from "zod";
import { type JsonObject, toJsonOnly } from "../contracts/json.js";

// Keep this subset explicit: fromJSONSchema silently ignores some JSON Schema
// keywords (e.g. uniqueItems), and defaults would fabricate missing LLM fields.
// Refuse those contracts instead of promising validation we cannot perform.
const metadata = {
  $schema: z
    .enum([
      "https://json-schema.org/draft/2020-12/schema",
      "http://json-schema.org/draft-07/schema#",
    ])
    .optional(),
  title: z.string().optional(),
  description: z.string().optional(),
};
const schemaNode: z.ZodType<JsonObject> = z.lazy(() =>
  z.union([
    z
      .strictObject({
        ...metadata,
        type: z.literal("object"),
        properties: z.record(z.string(), schemaNode),
        required: z.array(z.string()).optional(),
        additionalProperties: z.union([z.boolean(), schemaNode]).optional(),
      })
      .refine(
        (s) => s.required?.every((key) => Object.hasOwn(s.properties, key)) ?? true,
        "required fields must be declared in properties",
      ),
    z.strictObject({
      ...metadata,
      type: z.literal("array"),
      items: schemaNode,
      minItems: z.number().int().nonnegative().optional(),
      maxItems: z.number().int().nonnegative().optional(),
    }),
    z.strictObject({
      ...metadata,
      type: z.literal("string"),
      minLength: z.number().int().nonnegative().optional(),
      maxLength: z.number().int().nonnegative().optional(),
      pattern: z.string().optional(),
    }),
    z.strictObject({
      ...metadata,
      type: z.literal("string"),
      enum: z.array(z.string()).nonempty(),
    }),
    z.strictObject({
      ...metadata,
      type: z.enum(["number", "integer"]),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      exclusiveMinimum: z.number().optional(),
      exclusiveMaximum: z.number().optional(),
      multipleOf: z.number().positive().optional(),
    }),
    z.strictObject({ ...metadata, type: z.enum(["boolean", "null"]) }),
    // Zod >= 4.6 emits `.nullable()` on an unconstrained primitive this way
    // instead of anyOf; constrained nullables still arrive as anyOf.
    z.strictObject({
      ...metadata,
      type: z.union([
        z.tuple([z.enum(["string", "number", "integer", "boolean"]), z.literal("null")]),
        z.tuple([z.literal("null"), z.enum(["string", "number", "integer", "boolean"])]),
      ]),
    }),
    z.strictObject({ ...metadata, anyOf: z.array(schemaNode).min(2) }),
  ]),
);

/** JSON Schema for an object result; nullable fields use anyOf with type:null. */
export function extractResultSchema(input: z.core.JSONSchema.JSONSchema): z.ZodType {
  const schema = schemaNode.parse(toJsonOnly("web.extract schema", input));
  if (schema.type !== "object") throw new Error("web.extract schema must describe an object");
  // This converter is experimental (https://zod.dev/json-schema#zfromjsonschema).
  // Pin Zod in package.json so upgrades cannot silently change result validation.
  return z.fromJSONSchema(schema);
}
