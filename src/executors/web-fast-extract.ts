import { z } from "zod";

/**
 * The opt-in one-request `web.extract` (`act.resolver: "compact"`).
 *
 * Stagehand's `extract` makes two model requests: the extraction, then a
 * question about whether the extraction is complete, whose answer Attest never
 * reads. This path sends the page's visible text once and asks for the
 * caller's own fields, each allowed to be null, so "not on the page" is a null
 * the model sets rather than a word it writes into the value.
 *
 * A page this text cannot represent (frames, shadow roots) or that is over
 * {@link EXTRACT_TEXT_LIMIT} goes to Stagehand's `extract` unchanged. The text
 * is never shortened: an answer cut off the end would read as "not found".
 */

/**
 * Characters of page text sent in one request. About 6,000 tokens of English:
 * past it the request stops being cheaper than Stagehand's, which chunks.
 */
export const EXTRACT_TEXT_LIMIT = 24_000;

export const pageTextSchema = z.strictObject({
  text: z.string(),
  /**
   * True when the text cannot stand for the page: a frame or a shadow root it
   * leaves out, or a table cell whose text contains the cell separator.
   */
  opaque: z.boolean(),
});

/**
 * Self-contained: evaluated in the main frame. Visible text in document order,
 * one line per block, with the current value of each visible field in
 * brackets. A password field's value is never read. Table cells are set apart
 * with "|": run together, "High temperature" beside "warning" read as one
 * cell, and the model filled the next column with a guess. A cell whose own
 * text holds a "|" would read as two cells, so such a page is reported opaque.
 */
export const EXTRACT_TEXT_EXPRESSION = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const BLOCK = /^(TR|LI|P|H1|H2|H3|H4|H5|H6|DIV|ARTICLE|SECTION|BR|DT|DD|OPTION|CAPTION|LEGEND|LABEL)$/;
  const parts = [];
  let opaque = false;
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    if (n.nodeType === 3) {
      const p = n.parentElement;
      if (p && !p.closest('script,style,noscript,template,select') && p.checkVisibility({ checkVisibilityCSS: true }) && norm(n.nodeValue)) parts.push(norm(n.nodeValue));
      continue;
    }
    if (n.shadowRoot || n.tagName === 'IFRAME' || n.tagName === 'FRAME' || n.tagName === 'OBJECT' || n.tagName === 'EMBED') { opaque = true; continue; }
    if (!n.checkVisibility({ checkVisibilityCSS: true })) continue;
    if (n.tagName === 'SELECT') parts.push('[' + norm(n.selectedOptions[0] && n.selectedOptions[0].textContent) + ']');
    else if (n.tagName === 'TEXTAREA' || (n.tagName === 'INPUT' && !/^(password|hidden|file|submit|button|reset|image)$/i.test(n.type))) {
      parts.push(/^(checkbox|radio)$/i.test(n.type) ? (n.checked ? '[checked]' : '[unchecked]') : '[' + norm(n.value) + ']');
    }
    else if (n.tagName === 'TD' || n.tagName === 'TH') {
      if ((n.textContent || '').includes('|')) opaque = true;
      if (n.previousElementSibling) parts.push('|');
    }
    else if (BLOCK.test(n.tagName)) parts.push('\\n');
  }
  return { text: parts.join(' ').replace(/ ?\\n ?/g, '\\n').replace(/\\n+/g, '\\n').trim(), opaque };
})()`;

const EXTRACT_SYSTEM = `You answer a question from the visible text of a web page.
- Fill each field of the answer, copying text exactly as the page shows it.
- Use null for a field the page does not contain. Never guess, and never write a stand-in word of your own to mean "missing".
- When the page itself shows a word such as None or N/A as the value, that word is the answer: copy it.
- A value in [brackets] is what a form field currently holds.
- "|" separates the cells of a table row.`;

export function extractMessages(
  query: string,
  text: string,
): { role: "system" | "user"; content: string }[] {
  return [
    { role: "system", content: EXTRACT_SYSTEM },
    { role: "user", content: `Question: ${query}\nPage text:\n${text}` },
  ];
}

/**
 * What the model is asked for: the caller's fields, each with null added as
 * the way to say "not there". The caller's own shape is kept because a local
 * model asked for a wrapper around it (`{ found, value: <object> | null }`)
 * answered `found: true, value: null`, or never started the object at all.
 * Undefined when the schema is not a plain object, which this path cannot widen.
 */
export function extractReplySchema(schema: z.ZodType): z.ZodType | undefined {
  if (!(schema instanceof z.ZodObject)) return undefined;
  return z.object(
    Object.fromEntries(
      Object.entries(callerFields(schema)).map(([key, field]) => [key, field.nullable()]),
    ),
  );
}

function callerFields(schema: z.ZodType): Record<string, z.ZodType> {
  return schema instanceof z.ZodObject ? (schema.shape as Record<string, z.ZodType>) : {};
}

/** Words a model writes when it means "missing" and was asked for a string. */
const PLACEHOLDER_WORDS = new Set(["null", "none", "n/a", "na", "nil", "undefined"]);

/**
 * The placeholder words in `value` that the page does not show. A page can
 * really say "None", so the word alone proves nothing; the word with no such
 * text on the page is the model filling a gap.
 */
export function unsupportedPlaceholders(value: unknown, pageText: string): string[] {
  const shown = ` ${pageText.toLowerCase().replace(/[^a-z0-9/]+/g, " ")} `;
  const found: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === "string") {
      const word = v.trim().toLowerCase();
      if (PLACEHOLDER_WORDS.has(word) && !shown.includes(` ${word} `)) found.push(v);
    } else if (Array.isArray(v)) {
      for (const item of v) visit(item);
    } else if (typeof v === "object" && v !== null) {
      for (const item of Object.values(v)) visit(item);
    }
  };
  visit(value);
  return found;
}

export interface FastExtractDeps {
  /** Evaluates {@link EXTRACT_TEXT_EXPRESSION} in the main frame. */
  pageText(): Promise<unknown>;
  /** One model request answered in `schema`; the caller accounts for its tokens. */
  ask(messages: ReturnType<typeof extractMessages>, schema: z.ZodType): Promise<unknown>;
}

export type FastExtractOutcome =
  | { kind: "done"; data: unknown }
  /** The model left a field null that the caller's schema requires: not on the page. */
  | { kind: "missing" }
  /** The answer cannot be trusted; the extract must fail, not return it. */
  | { kind: "failed"; message: string }
  /** Not a page this path can read whole, or no usable answer. Stagehand should run it. */
  | { kind: "handoff"; reason: string };

export async function runFastExtract(
  deps: FastExtractDeps,
  input: { query: string; schema: z.ZodType },
): Promise<FastExtractOutcome> {
  const page = pageTextSchema.safeParse(await deps.pageText());
  if (!page.success) return { kind: "handoff", reason: "the page text was not readable" };
  if (page.data.opaque) {
    return {
      kind: "handoff",
      reason: "the page has a frame, a shadow root or a table cell its text cannot represent",
    };
  }
  if (page.data.text.length > EXTRACT_TEXT_LIMIT) {
    return {
      kind: "handoff",
      reason: `the page text is ${page.data.text.length} characters, over the ${EXTRACT_TEXT_LIMIT} sent whole`,
    };
  }
  const replySchema = extractReplySchema(input.schema);
  if (replySchema === undefined) {
    return { kind: "handoff", reason: "the requested schema is not a plain object" };
  }
  let answer: unknown;
  try {
    answer = await deps.ask(extractMessages(input.query, page.data.text), replySchema);
  } catch (error) {
    // An answer cut off by the output cap, or one that is not JSON, surfaces
    // here as a throw from the model client. Stagehand gets the step rather
    // than the step failing on an answer nobody could read.
    return {
      kind: "handoff",
      reason: `the model request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const reply = replySchema.safeParse(answer);
  if (!reply.success) return { kind: "handoff", reason: "the model's answer was not readable" };
  const invented = unsupportedPlaceholders(reply.data, page.data.text);
  if (invented.length > 0) {
    return {
      kind: "failed",
      message: `the model answered "${invented[0]}", which the page does not show: the value is missing, not "${invented[0]}"`,
    };
  }
  // Null or absent means "the page does not hold this field". What that is
  // worth is the caller's call, field by field: a null their schema allows is
  // the answer, an optional field is left out, and a required one makes the
  // whole extract missing. Never a partial object.
  const data: Record<string, unknown> = { ...(reply.data as Record<string, unknown>) };
  for (const [key, field] of Object.entries(callerFields(input.schema))) {
    if (data[key] !== null && data[key] !== undefined) continue;
    if (field.safeParse(null).success) data[key] = null;
    else if (field.safeParse(undefined).success) delete data[key];
    else return { kind: "missing" };
  }
  const whole = input.schema.safeParse(data);
  if (!whole.success) return { kind: "handoff", reason: "the model's answer was not readable" };
  return { kind: "done", data: whole.data };
}
