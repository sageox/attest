import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { z } from "zod";
import { type JsonObject, toJsonOnly } from "../contracts/json.js";
import { sessionFilePathSchema } from "../contracts/session-fixture.js";
import { highlightSchema } from "./web-capture.js";
import { extractResultSchema } from "./web-extract-schema.js";

const options = {
  timeoutMs: z.number().int().positive().nullable(),
  label: z.string().nullable(),
};
export const fileSelectionPayloadSchema = z.strictObject({
  selector: z.string().min(1),
  file: sessionFilePathSchema,
  ...options,
});
export const inspectionPayloadSchema = z.strictObject({
  selector: z.string().min(1),
  project: z.string().min(1),
  schema: z.record(z.string(), z.unknown()),
  ...options,
  readDialogs: z.literal(true).optional(),
  readBrowserLog: z.literal(true).optional(),
  highlight: highlightSchema.optional(),
});

export interface FileSelectionPage {
  setInputFiles?(selector: string, file: string, signal: AbortSignal): Promise<void>;
}

export async function selectSessionFile(
  page: FileSelectionPage,
  filesystem: "shared" | undefined,
  payload: unknown,
  signal: AbortSignal,
): Promise<{ selected: true }> {
  const parsed = fileSelectionPayloadSchema.safeParse(payload);
  if (!parsed.success)
    throw new Error("web.setInputFiles requires a selector and normalized session file path");
  if (filesystem !== "shared" || page.setInputFiles === undefined) {
    throw new Error(
      "web.setInputFiles requires a browser with shared session filesystem and file selection capability",
    );
  }
  signal.throwIfAborted();
  const { selector, file } = parsed.data;
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    await access(file, constants.R_OK);
  } catch {
    // Host filesystem diagnostics can disclose paths beyond the declared reference.
    throw new Error("web.setInputFiles session file is missing, unreadable, or not a regular file");
  }
  signal.throwIfAborted();
  // Chromium may read this path only when a later form submits. The fixture
  // provider owns its entire session lifetime; selection must never unlink it.
  await page.setInputFiles(selector, file, signal);
  signal.throwIfAborted();
  return { selected: true };
}

const inspectionResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), json: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(["missing", "ambiguous", "evaluation", "non-json"]),
  }),
]);

/** Executed only in Chromium. Validate BEFORE CDP can erase undefined/NaN or
 * turn DOM nodes into empty objects. This is a data check, not a JS sandbox. */
function jsonProjectionExpression(selector: string, project: string): string {
  return `(async () => {
    let nodes;
    try { nodes = document.querySelectorAll(${JSON.stringify(selector)}); }
    catch { return {ok:false, reason:'evaluation'}; }
    if (nodes.length !== 1) return {ok:false, reason:nodes.length ? 'ambiguous' : 'missing'};
    let value;
    try { value = await (${project})(nodes[0]); }
    catch { return {ok:false, reason:'evaluation'}; }
    const seen = new Set();
    function valid(v) {
      if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
      if (typeof v === 'number') return Number.isFinite(v);
      if (typeof v !== 'object' || seen.has(v)) return false;
      if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return false;
      seen.add(v);
      try {
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) if (!valid(v[i])) return false;
        } else {
          for (const key of Reflect.ownKeys(v)) {
            const d = Object.getOwnPropertyDescriptor(v, key);
            if (typeof key !== 'string' || !d.enumerable || !('value' in d) || !valid(d.value)) return false;
          }
        }
        return true;
      } finally { seen.delete(v); }
    }
    try {
      if (!valid(value)) return {ok:false, reason:'non-json'};
      const json = JSON.stringify(value);
      // One million UTF-16 units admits substantial text while bounding payloads.
      if (typeof json !== 'string' || json.length > 1048576) return {ok:false, reason:'non-json'};
      return {ok:true, json};
    } catch { return {ok:false, reason:'non-json'}; }
  })()`;
}

export async function inspectPage(
  page: { evaluate?(expression: string): Promise<unknown> },
  payload: unknown,
  signal: AbortSignal,
): Promise<{ data: JsonObject }> {
  const parsed = inspectionPayloadSchema.safeParse(payload);
  if (!parsed.success)
    throw new Error("web.inspect requires selector, projection and result schema");
  if (page.evaluate === undefined)
    throw new Error("web.inspect requires browser evaluation capability");
  const { selector, project, schema } = parsed.data;
  let resultSchema: z.ZodType;
  try {
    resultSchema = extractResultSchema(schema);
  } catch {
    throw new Error("web.inspect result schema is unsupported");
  }
  signal.throwIfAborted();
  let response: z.infer<typeof inspectionResponseSchema>;
  try {
    response = inspectionResponseSchema.parse(
      await page.evaluate(jsonProjectionExpression(selector, project)),
    );
  } catch {
    // Page exception descriptions can include DOM text or signed URLs. Preserve
    // the failure category, leaving page diagnostics to the supervised redactor.
    throw new Error("web.inspect browser evaluation failed");
  }
  signal.throwIfAborted();
  if (!response.ok)
    throw new Error(
      `web.inspect ${response.reason}: expected one readable node and a JSON projection`,
    );
  const data = toJsonOnly("web.inspect result", JSON.parse(response.json));
  if (!resultSchema.safeParse(data).success)
    throw new Error("web.inspect result does not match the requested schema");
  return { data: data as JsonObject };
}
