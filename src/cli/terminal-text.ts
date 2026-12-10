/**
 * Text the CLI prints carries strings Attest does not control (session output,
 * step reasons, scenario and file names). A terminal acts on control characters,
 * so such a string could write the clipboard (OSC 52), plant a disguised link
 * (OSC 8), or overwrite a failure line so a red run reads green. Each control
 * character is shown as a visible `\xNN` escape instead.
 */

// C0 controls except tab and newline, DEL, and the C1 range (which includes
// the single-byte CSI and OSC introducers).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

// Bidi embeddings, overrides and isolates. They are printable, but they
// reorder the rendered line, so the text a reader sees is not the text printed.
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/g;

// CI log commands: text a CI runner executes when it reads the job's output.
// Neutralized on every run, not only when a CI is detected: a wrapper can hide
// the CI's marker variable while the runner still parses the stream.
//
// GitHub Actions `::name …::`. Only command-shaped `::` is touched, so `::1`
// and `std::vector` stay. Lazy on purpose: a greedy run rescans the rest of the
// line at every `::`, which is quadratic on output full of `::a `.
// Also a bare `::TOKEN::`: it resumes commands after `::stop-commands::TOKEN`,
// and a token can be anything without spaces, colons included.
const WORKFLOW_COMMAND = /::(?=[a-z][a-z-]*(?:[\s,][^\n]*?)?::|[^\s]+?::)/gi;
// Any `::word` opening a line, closed or not, so the rule does not depend on
// one runner's exact grammar.
const LINE_START_COMMAND = /(?<=^\s*)::(?=[a-z])/gim;
// `##name[`, anywhere in a line: Azure Pipelines `##vso[…]`, TeamCity
// `##teamcity[…]`, and GitHub's legacy `##[…]`.
const HASH_COMMAND = /##(?=[\w.-]*\[)/g;

/**
 * {@link terminalSafe} for one serialized JSON document. The `\xNN` escapes
 * the plain-text path prints are not JSON, so a C1 character or a `::error::`
 * inside a string would come out unparseable. Here every such character is
 * written as a JSON `\uXXXX` escape instead: the document parses back to
 * exactly the same values, and {@link terminalSafe} finds nothing left to touch.
 */
export function terminalSafeJson(json: string): string {
  const unicodeEscape = (c: string): string =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  // JSON.stringify already escapes C0; DEL and C1 pass through it raw.
  return json
    .replace(TERMINAL_CONTROL, unicodeEscape)
    .replace(BIDI_CONTROL, unicodeEscape)
    .replace(WORKFLOW_COMMAND, "\\u003a:")
    .replace(LINE_START_COMMAND, "\\u003a:")
    .replace(HASH_COMMAND, "\\u0023#");
}

export function terminalSafe(text: string): string {
  // `\x3a` and `\x23` escape only the first character of the command marker.
  return text
    .replace(TERMINAL_CONTROL, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(BIDI_CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
    .replace(WORKFLOW_COMMAND, "\\x3a:")
    .replace(LINE_START_COMMAND, "\\x3a:")
    .replace(HASH_COMMAND, "\\x23#");
}
