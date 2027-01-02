import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractResultSchema } from "../../src/executors/web-extract-schema.js";
import {
  EXTRACT_TEXT_EXPRESSION,
  EXTRACT_TEXT_LIMIT,
  type FastExtractDeps,
  runFastExtract,
  unsupportedPlaceholders,
} from "../../src/executors/web-fast-extract.js";

const schema = z.object({ middleName: z.string() });

function harness(page: unknown, reply?: unknown) {
  const asked: { prompt: string; schema: z.ZodType }[] = [];
  const deps: FastExtractDeps = {
    pageText: async () => page,
    ask: async (messages, replySchema) => {
      asked.push({ prompt: messages.map((m) => m.content).join("\n"), schema: replySchema });
      return reply;
    },
  };
  return { deps, asked };
}
const run = (page: unknown, reply?: unknown) => {
  const h = harness(page, reply);
  return runFastExtract(h.deps, { query: "What is the middle name?", schema }).then((out) => ({
    out,
    asked: h.asked,
  }));
};

describe("runFastExtract", () => {
  it("answers from one request that carries the whole page text", async () => {
    const text = "Profile\nMiddle name: Quinn";
    const { out, asked } = await run({ text, opaque: false }, { middleName: "Quinn" });
    expect(out).toEqual({ kind: "done", data: { middleName: "Quinn" } });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain(text);
    // The model is offered an explicit way to say "not there", in the caller's own field.
    expect(asked[0]?.schema.safeParse({ middleName: null }).success).toBe(true);
    expect(asked[0]?.schema.safeParse({ found: true, value: null }).success).toBe(false);
  });

  it("reports a null in a field the caller requires as missing, not as a value", async () => {
    const { out } = await run({ text: "Profile\nName: Sam", opaque: false }, { middleName: null });
    expect(out).toEqual({ kind: "missing" });
  });

  it("returns a null the caller's schema allows as the answer", async () => {
    const h = harness({ text: "Profile\nName: Sam", opaque: false }, { name: "Sam", fax: null });
    const out = await runFastExtract(h.deps, {
      query: "Name and fax?",
      schema: z.object({ name: z.string(), fax: z.string().nullable() }),
    });
    expect(out).toEqual({ kind: "done", data: { name: "Sam", fax: null } });
  });

  it("hands over when the model request throws, as it does on an unfinished answer", async () => {
    const out = await runFastExtract(
      {
        pageText: async () => ({ text: "Profile", opaque: false }),
        ask: async () => {
          throw new Error("No object generated: could not parse the response.");
        },
      },
      { query: "What is the middle name?", schema },
    );
    expect(out.kind).toBe("handoff");
  });

  it("hands over a schema that is not a plain object without asking the model", async () => {
    const h = harness({ text: "Profile", opaque: false }, ["a"]);
    const out = await runFastExtract(h.deps, { query: "Tags?", schema: z.array(z.string()) });
    expect(out.kind).toBe("handoff");
    expect(h.asked).toHaveLength(0);
  });

  it("hands over an answer in the old wrapper shape, whatever it claims", async () => {
    const { out } = await run(
      { text: "Profile\nMiddle name: Quinn", opaque: false },
      { found: true, value: null },
    );
    expect(out.kind).toBe("handoff");
  });

  it.each(["None", "null", " N/A ", "none"])(
    "fails when the model writes %j and the page shows no such text",
    async (word) => {
      const { out } = await run(
        { text: "Profile\nName: Sam\nNonexistent fields are hidden", opaque: false },
        { middleName: word },
      );
      expect(out.kind).toBe("failed");
    },
  );

  it("accepts the word when the page really shows it", async () => {
    const { out } = await run(
      { text: "Profile\nMiddle name: None\nPhone: N/A", opaque: false },
      { middleName: "None" },
    );
    expect(out).toEqual({ kind: "done", data: { middleName: "None" } });
  });

  it("hands a page with a frame or shadow root to Stagehand without asking the model", async () => {
    const { out, asked } = await run({ text: "Account", opaque: true });
    expect(out.kind).toBe("handoff");
    expect(asked).toHaveLength(0);
  });

  it("hands over text past the limit whole instead of cutting it", async () => {
    const atLimit = await run(
      { text: "x".repeat(EXTRACT_TEXT_LIMIT), opaque: false },
      { middleName: null },
    );
    expect(atLimit.asked).toHaveLength(1);
    expect(atLimit.asked[0]?.prompt).toContain("x".repeat(EXTRACT_TEXT_LIMIT));

    const over = await run({ text: "x".repeat(EXTRACT_TEXT_LIMIT + 1), opaque: false });
    expect(over.out.kind).toBe("handoff");
    expect(over.asked).toHaveLength(0);
  });

  it("hands over an answer that does not fit the requested shape", async () => {
    const { out } = await run({ text: "Profile", opaque: false }, { middleName: 7 });
    expect(out.kind).toBe("handoff");
  });
});

describe("schema shapes", () => {
  const page = { text: "Account\nName: Sam\nSeats: 4\nPlan: team", opaque: false };
  const account = z.object({
    name: z.string(),
    seats: z.number(),
    active: z.boolean(),
    plan: z.enum(["free", "team"]),
    address: z.object({ city: z.string() }),
    invoices: z.array(z.object({ id: z.string(), paid: z.boolean() })),
    nickname: z.string().optional(),
    fax: z.string().nullable(),
  });
  const full = {
    name: "Sam",
    seats: 4,
    active: true,
    plan: "team",
    address: { city: "Lyon" },
    invoices: [{ id: "A-1", paid: false }],
    nickname: "S",
    fax: "555",
  };
  const ask = async (schema: z.ZodType, reply: unknown) => {
    const h = harness(page, reply);
    const out = await runFastExtract(h.deps, { query: "The account", schema });
    return { out, sent: h.asked[0]?.schema };
  };

  it("sends the caller's own fields, each also allowed to be null, and no wrapper", async () => {
    const { out, sent } = await ask(account, full);
    expect(out).toEqual({ kind: "done", data: full });
    const properties = z
      .object({ properties: z.record(z.string(), z.unknown()) })
      .parse(z.toJSONSchema(sent as z.ZodType)).properties;
    expect(Object.keys(properties).sort()).toEqual(Object.keys(full).sort());
    const allNull = Object.fromEntries(Object.keys(full).map((key) => [key, null]));
    expect(sent?.safeParse(allNull).success).toBe(true);
    // Only the top level is widened: a nested field keeps the caller's type.
    expect(sent?.safeParse({ ...full, address: { city: null } }).success).toBe(false);
    expect(sent?.safeParse({ ...full, plan: "gold" }).success).toBe(false);
  });

  it("keeps a null the caller allows and leaves an optional field out", async () => {
    const { out } = await ask(account, { ...full, fax: null, nickname: null });
    const { nickname: _nickname, ...rest } = full;
    expect(out).toEqual({ kind: "done", data: { ...rest, fax: null } });
  });

  it("treats an optional field the model left out like one it set to null", async () => {
    const { nickname: _nickname, ...rest } = full;
    const { out } = await ask(account, rest);
    expect(out).toEqual({ kind: "done", data: rest });
  });

  it.each(["name", "seats", "active", "plan", "address", "invoices"])(
    "is missing as a whole when required %s is null, never a partial object",
    async (key) => {
      const { out } = await ask(account, { ...full, [key]: null });
      expect(out).toEqual({ kind: "missing" });
    },
  );

  it("maps fields the same way for a schema built from the step's JSON Schema", async () => {
    const schema = extractResultSchema({
      type: "object",
      properties: {
        name: { type: "string" },
        seats: { type: "number" },
        note: { type: "string" },
        fax: { type: ["string", "null"] },
      },
      required: ["name", "seats", "fax"],
    });
    const present = await ask(schema, { name: "Sam", seats: 4, note: null, fax: null });
    expect(present.out).toEqual({ kind: "done", data: { name: "Sam", seats: 4, fax: null } });
    const partial = await ask(schema, { name: "Sam", seats: null, note: "x", fax: "555" });
    expect(partial.out).toEqual({ kind: "missing" });
  });
});

describe("unsupportedPlaceholders", () => {
  it("looks inside lists and objects, and matches whole words only", () => {
    const page = "Tags: alpha\nNonessential: yes";
    expect(unsupportedPlaceholders({ tags: ["alpha", "none"], note: { a: "N/A" } }, page)).toEqual([
      "none",
      "N/A",
    ]);
    expect(unsupportedPlaceholders(["none"], "Allergies: none.")).toEqual([]);
    expect(unsupportedPlaceholders("Nonessential", page)).toEqual([]);
    expect(unsupportedPlaceholders({ count: 0, flag: false, gap: null }, page)).toEqual([]);
  });
});

describe("EXTRACT_TEXT_EXPRESSION", () => {
  it("never reads a password field and never cuts the text", () => {
    expect(EXTRACT_TEXT_EXPRESSION).toMatch(/password\|hidden/);
    expect(EXTRACT_TEXT_EXPRESSION).not.toMatch(/\.slice\(|\.substring\(/);
  });
});
