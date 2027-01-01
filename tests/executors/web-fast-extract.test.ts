import { describe, expect, it } from "vitest";
import { z } from "zod";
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
    const { out, asked } = await run(
      { text, opaque: false },
      { found: true, value: { middleName: "Quinn" } },
    );
    expect(out).toEqual({ kind: "done", data: { middleName: "Quinn" } });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain(text);
    // The model is offered an explicit way to say "not there".
    expect(asked[0]?.schema.safeParse({ found: false, value: null }).success).toBe(true);
  });

  it("reports a value the model says is not on the page as missing, not as a value", async () => {
    const { out } = await run(
      { text: "Profile\nName: Sam", opaque: false },
      { found: false, value: null },
    );
    expect(out).toEqual({ kind: "missing" });
  });

  it.each(["None", "null", " N/A ", "none"])(
    "fails when the model writes %j and the page shows no such text",
    async (word) => {
      const { out } = await run(
        { text: "Profile\nName: Sam\nNonexistent fields are hidden", opaque: false },
        { found: true, value: { middleName: word } },
      );
      expect(out.kind).toBe("failed");
    },
  );

  it("accepts the word when the page really shows it", async () => {
    const { out } = await run(
      { text: "Profile\nMiddle name: None\nPhone: N/A", opaque: false },
      { found: true, value: { middleName: "None" } },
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
      { found: false, value: null },
    );
    expect(atLimit.asked).toHaveLength(1);
    expect(atLimit.asked[0]?.prompt).toContain("x".repeat(EXTRACT_TEXT_LIMIT));

    const over = await run({ text: "x".repeat(EXTRACT_TEXT_LIMIT + 1), opaque: false });
    expect(over.out.kind).toBe("handoff");
    expect(over.asked).toHaveLength(0);
  });

  it("hands over an answer that does not fit the requested shape", async () => {
    const { out } = await run(
      { text: "Profile", opaque: false },
      { found: true, value: { middleName: 7 } },
    );
    expect(out.kind).toBe("handoff");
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
