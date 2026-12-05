/** What a screenshot of a session is called, and what it must not show. */
import { basename } from "node:path";

const SUBCOMMAND_WORD = /^[a-z][a-z-]*$/;

/**
 * The screen's name in the report: the program and up to three subcommand
 * words ("deploy plan"). Ids, paths and flags end it, because they change
 * every run, and a screen named after them would be a new page each time.
 * The same rule as Attest's `cli` screens.
 */
export function screenName(command: string, args: readonly string[]): string {
  const words = [basename(command) || command];
  for (const arg of args) {
    if (words.length === 4 || !SUBCOMMAND_WORD.test(arg)) break;
    words.push(arg);
  }
  return words.join(" ");
}

const BULLET = "•";

/**
 * `lines.join("\n")` with every character of `secret` replaced by a bullet,
 * also where the terminal wrapped it from one row onto the next. The session
 * redactor masks only text it sees whole, and a 43-character token on a
 * narrow terminal is often split by a row break.
 */
export function maskAcrossRows(lines: readonly string[], secret: string | null): string {
  const text = lines.join("\n");
  if (!secret) return text;
  // The text without row breaks, and where each of its characters sits in `text`.
  const positions: number[] = [];
  const flat: string[] = [];
  for (let at = 0; at < text.length; at += 1)
    if (text[at] !== "\n") {
      positions.push(at);
      flat.push(text[at] as string);
    }
  const joined = flat.join("");
  const units = text.split("");
  for (let found = joined.indexOf(secret); found >= 0; found = joined.indexOf(secret, found + 1))
    for (let offset = 0; offset < secret.length; offset += 1)
      units[positions[found + offset] as number] = BULLET;
  return units.join("");
}
