import { z } from "zod";

export class WebInteractionError extends Error {}

// 2_147_483_647: Node timers are signed 32-bit; a larger timeout overflows
// into an almost immediate one.
const options = {
  timeoutMs: z.number().int().positive().max(2_147_483_647).nullable(),
  label: z.string().nullable(),
};
const selector = z.string().trim().min(1).max(4096);
// A click waits for the response to the first request with this method and
// exact URL path issued after the press began. The watcher compares against
// `URL.pathname`, so only a path already in that form can match: no query or
// fragment, no dot segments, nothing the parser would escape.
const isCanonicalPath = (path: string): boolean => {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) return false;
  try {
    return new URL(path, "http://canonical.invalid").pathname === path;
  } catch {
    return false;
  }
};
export const awaitResponseSchema = z.strictObject({
  method: z.string().regex(/^[A-Za-z]{1,16}$/),
  urlPath: z.string().max(2048).refine(isCanonicalPath),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
  // Top-level JSON keys; a short list, since each value lands in the run record.
  requestFields: z
    .array(
      z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,128}$/)
        // Refused by name: the value lands in the run record, and nothing downstream
        // masks a credential it has never seen.
        .refine(
          (name) => !/auth|cookie|credential|key|passw|secret|session|signature|token/i.test(name),
        ),
    )
    .min(1)
    .max(16)
    .optional(),
});
export const clickPayloadSchema = z.strictObject({
  selector,
  ...options,
  awaitResponse: awaitResponseSchema.optional(),
});
export const fillPayloadSchema = z.strictObject({
  selector,
  value: z.string(),
  verifyValue: z.boolean().default(true),
  ...options,
});

/** One key's identity in a CDP `Input.dispatchKeyEvent`. `text` is present
 *  exactly for keys that produce a character. */
export type WebKeyEvent = {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
};

// Named by their DOM `KeyboardEvent.key` value. `Enter` carries "\r" because
// that is the character Chromium needs to fire keypress and submit a form.
const NAMED_KEYS: Record<string, WebKeyEvent> = {
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
};

/** The full event for a key `web.press` accepts, or undefined. Uppercase and
 *  modifiers are refused rather than approximated: "J" needs Shift held, and a
 *  press that sends something else would test a different shortcut. */
export function keyEventFor(key: string): WebKeyEvent | undefined {
  if (Object.hasOwn(NAMED_KEYS, key)) return NAMED_KEYS[key];
  if (/^[a-z]$/.test(key))
    return {
      key,
      code: `Key${key.toUpperCase()}`,
      windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
      text: key,
    };
  if (/^[0-9]$/.test(key))
    return { key, code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0), text: key };
  return undefined;
}

const pressPayloadSchema = z.strictObject({
  key: z.string().refine((key) => keyEventFor(key) !== undefined),
  ...options,
});

export const PRESS_REFUSAL =
  'web.press requires one key ("a"-"z", "0"-"9", " ", or a named key such as Enter, Tab, Escape or ArrowDown) and valid options';

export function parsePress(payload: unknown) {
  const parsed = pressPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new Error(PRESS_REFUSAL);
  return parsed.data;
}

export function parseInteraction(kind: "click" | "fill", payload: unknown) {
  const parsed = (kind === "click" ? clickPayloadSchema : fillPayloadSchema).safeParse(payload);
  // Do not surface Zod issues: transported input (particularly fill text) must
  // never be interpolated into an exception or recorded diagnostic.
  if (!parsed.success)
    throw new Error(`web.${kind} requires a CSS selector and valid payload/options`);
  return parsed.data;
}
