/** What a screenshot of a session is called. */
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
