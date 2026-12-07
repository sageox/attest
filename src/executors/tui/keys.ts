/**
 * Named keys as an xterm-compatible terminal sends them. The cursor keys
 * depend on DECCKM (application cursor mode), which full-screen programs turn
 * on: in that mode a real terminal sends `ESC O A` for Up, and a program that
 * asked for it may not recognize `ESC [ A`.
 */

export const NAMED_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Space",
] as const;

type Letter =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z";

export type TuiKey = (typeof NAMED_KEYS)[number] | `Ctrl+${Letter}`;

export const CTRL_KEY = /^Ctrl\+([a-z])$/;

const FIXED: Readonly<Record<string, string>> = {
  Enter: "\r",
  Tab: "\t",
  Escape: "\x1b",
  // DEL, not BS: what xterm and every common terminal send for Backspace.
  Backspace: "\x7f",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  Space: " ",
};

// The final byte of each cursor key; its prefix depends on DECCKM.
const CURSOR: Readonly<Record<string, string>> = {
  Up: "A",
  Down: "B",
  Right: "C",
  Left: "D",
  Home: "H",
  End: "F",
};

/** The bytes one key sends, given whether the program turned on application cursor mode. */
export function keyBytes(key: TuiKey, applicationCursor: boolean): string {
  const fixed = FIXED[key];
  if (fixed !== undefined) return fixed;
  const cursor = CURSOR[key];
  if (cursor !== undefined) return `${applicationCursor ? "\x1bO" : "\x1b["}${cursor}`;
  const ctrl = CTRL_KEY.exec(key);
  if (ctrl?.[1] !== undefined) return String.fromCharCode(ctrl[1].charCodeAt(0) - 0x60);
  // The payload schema admits only the keys above.
  throw new Error(`unknown key ${JSON.stringify(key)}`);
}
