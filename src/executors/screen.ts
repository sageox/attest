/**
 * Built-in `screen` executor: records a screen no browser tab shows (an email,
 * a terminal) as a PNG rendered in a separate, script-free, offline tab of the
 * session's browser.
 *
 * What is drawn is masked first: the session's secrets and credential shapes,
 * and, in an email, every run of four or more digits, because a sign-in code
 * is a credential the session may not know yet. A terminal and every label are
 * masked as text on the host; an email's body is masked in the tab, on the
 * text the browser draws (see {@link EMAIL_COLLECT_EXPRESSION}).
 */
import { createHash } from "node:crypto";
import { z } from "zod";

import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import type { SubActionPage } from "../contracts/runtime-envelope.js";
import type { InteractionExecutorFactory } from "../executor/define-executor.js";
import { defineExecutor } from "../executor/define-executor.js";
import type { SessionResources } from "../executor/resources.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutor,
  RawOf,
} from "../executor/types.js";
import { boundedText } from "../publication/screens/screens-file.js";
import { type Span, evidenceSpans, literalSpans } from "../runtime/redaction.js";
import type { BrowserSessionResource } from "../runtime/resources.js";
import { sessionSecrets } from "../runtime/session-secrets.js";
import { withDeadline } from "./web.js";

/** An email as its recipient saw it. */
export interface EmailScreen {
  surface: "email";
  /**
   * Stable template slug (`sign-in-code`), lowercase `[a-z0-9-]`, 1 to 64
   * characters. Names the screen across runs; without it the subject is
   * slugged, which splits one template whose subject carries data.
   */
  key?: string;
  subject: string;
  html: string;
  /** Sub-action row label; defaults to the masked subject. */
  label?: string;
}

/** A terminal as its user saw it. */
export interface TerminalScreen {
  surface: "tui";
  /** The command line, argv joined, with any secret already redacted by the caller. */
  command: string;
  /** The screen's text. ANSI escapes are stripped; the first `rows` lines render. */
  text: string;
  columns: number;
  rows: number;
  /** Sub-action row label; defaults to the command. */
  label?: string;
  /** What the program reported over OSC 7501, drawn as a chip above the text. */
  status?: TerminalStatus | null;
}

/** The part of an OSC 7501 report a terminal screenshot shows. */
export interface TerminalStatus {
  state: "idle" | "working" | "done" | "blocked" | "error";
  kind?: "permission" | "question" | "auth" | null;
  progress?: number | null;
}

export type RenderedScreen = EmailScreen | TerminalScreen;

/** Past these bounds a capture is not a screen a reader can take in, and it
 *  could stall the browser it shares with the scenario. */
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_COLUMNS = 400;
const MAX_ROWS = 200;
const EMAIL_KEY = /^[a-z0-9-]{1,64}$/;

const boundedString = (maxBytes: number) =>
  z.string().refine((value) => Buffer.byteLength(value) <= maxBytes, {
    message: `must be at most ${maxBytes} bytes`,
  });

export const screenPayloadSchema = z.discriminatedUnion("surface", [
  z.strictObject({
    surface: z.literal("email"),
    key: z.string().regex(EMAIL_KEY).nullable(),
    subject: boundedString(4096),
    html: boundedString(MAX_HTML_BYTES),
    // Not `label`: the dispatch router shows a payload's `label` on the row
    // while the capture is in flight, before the executor can mask it. Digit
    // masking cannot happen earlier either: done before redaction, it cuts a
    // secret that holds digits so the redactor no longer finds it whole.
    rowLabel: z.string().min(1).nullable(),
  }),
  z.strictObject({
    surface: z.literal("tui"),
    command: z
      .string()
      // Judged as drawn: a command of only escapes or controls would place
      // the screen on an empty route, which the envelope refuses outright.
      .refine((value) => terminalText(value).trim() !== "", { message: "must not be blank" })
      .pipe(boundedString(4096)),
    text: boundedString(MAX_TEXT_BYTES),
    columns: z.number().int().min(1).max(MAX_COLUMNS),
    rows: z.number().int().min(1).max(MAX_ROWS),
    rowLabel: z.string().min(1).nullable(),
    // Closed vocabularies only (OSC 7501 rev 0.4): nothing here is free text,
    // so nothing here needs masking.
    status: z
      .strictObject({
        state: z.enum(["idle", "working", "done", "blocked", "error"]),
        kind: z.enum(["permission", "question", "auth"]).nullable().optional(),
        progress: z.number().int().min(0).max(100).nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
]);

export type ScreenPayload = z.infer<typeof screenPayloadSchema>;
export type ScreenCaptureRaw = { captured: boolean };
export type ScreenCaptureAction = InteractionAction<
  "screen",
  "capture",
  ScreenPayload,
  ScreenCaptureRaw
>;
export type ScreenAction = ScreenCaptureAction;

export const screenConfigSchema = z.strictObject({});
export type ScreenConfig = z.infer<typeof screenConfigSchema>;

/**
 * Four or more digits, with optional whitespace or hyphens between them: an
 * email may print a code as "832 491", and one drawn a digit per table cell
 * reads as "8 3 2 4 9 1" once the cells' text is joined. Dates and phone
 * numbers get masked too, which is an accepted loss.
 */
const DIGIT_RUN = /\d(?:[\s-]*\d){3,}/g;

/**
 * Control characters as the bounded fields will hold them: each run is one
 * space. Applied BEFORE redaction, because a secret split by a newline or a
 * tab is invisible to the redactor and is rebuilt when the field is bounded.
 */
function oneLine(text: string): string {
  return text.replace(/\p{Cc}+/gu, " ");
}

/** Every digit of every {@link DIGIT_RUN} becomes a bullet; separators stay. */
export function maskDigitRuns(text: string): string {
  return text.replace(DIGIT_RUN, (run) => run.replace(/\d/g, "•"));
}

const BULLET = "•";

/**
 * Text as a reader may see it: every character the session's evidence
 * redactor would mask (a secret, a credential shape such as an address or a
 * link's query) and every digit of a {@link DIGIT_RUN} becomes a bullet. One
 * bullet per UTF-16 unit, so the length and therefore every offset into the
 * text is kept: the in-tab step writes the result back node by node.
 */
export function maskDrawnText(text: string, secrets: readonly string[]): string {
  const spans = evidenceSpans(text, secrets);
  // Past the redactor's scan budget it masks the whole text; so does this.
  if (spans === null) return text.replace(/\S/g, BULLET);
  const units = text.split("");
  const bullet = (start: number, end: number) => {
    for (let index = start; index < end; index++)
      if (!/\s/.test(units[index] ?? " ")) units[index] = BULLET;
  };
  for (const [start, end] of spans) bullet(start, end);
  for (const run of text.matchAll(DIGIT_RUN))
    for (const digits of run[0].matchAll(/\d+/g)) {
      const start = run.index + digits.index;
      bullet(start, start + digits[0].length);
    }
  return units.join("");
}

/** Index just past the `>` that closes the tag opened at `start`, honoring quoted attributes. */
function tagEnd(html: string, start: number): number {
  let quote: string | undefined;
  for (let index = start + 1; index < html.length; index++) {
    const character = html[index];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index + 1;
    }
  }
  return html.length;
}

const REFRESH = /\shttp-equiv\s*=\s*["']?refresh/i;
const SHADOW_ROOT = /[\s/]shadowroot(?:mode)?\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi;

/**
 * Drops the two pieces of an email's markup the in-tab mask cannot reach: a
 * meta refresh (the one way a document navigates with scripts off) and a
 * declarative shadow root (a closed one hides its text from the mask's walk).
 * This scanner is not an HTML5 tokenizer; capture refuses any shadow root
 * spelling left in its output.
 */
export function neutralizeEmailHtml(html: string): string {
  let out = "";
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) return out + html.slice(index);
    out += html.slice(index, open);
    if (html.startsWith("<!--", open)) {
      // From `<!` + 2, so `<!-->` and `<!--->` end where a browser ends them.
      const close = html.indexOf("-->", open + 2);
      const stop = close === -1 ? html.length : close + 3;
      out += html.slice(open, stop);
      index = stop;
      continue;
    }
    const stop = tagEnd(html, open);
    const tag = html.slice(open, stop);
    index = stop;
    const name = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(tag)?.[1]?.toLowerCase();
    if (name === "meta" && REFRESH.test(tag)) continue;
    out += name === "template" ? tag.replace(SHADOW_ROOT, "") : tag;
    if (name === "script" || name === "style") {
      const close = html.slice(index).search(new RegExp(`</${name}`, "i"));
      const rawEnd = close === -1 ? html.length : index + close;
      out += html.slice(index, rawEnd);
      index = rawEnd;
    }
  }
  return out;
}

/** Leads the in-tab masking expressions, so a renderer double can tell them apart. */
export const EMAIL_MASK_MARKER = "/*attest:email-mask*/";

/**
 * Step one of masking an email where it is drawn, run in the render tab after
 * the document is set and before the screenshot. It first removes every way
 * the page's CSS can draw text a text node does not hold: `content`, `quotes`,
 * the counter properties, `@counter-style` rules and string list markers, from
 * every rule and inline style. Embedded documents are removed. Skipped
 * elements are forced non-rendering, since author CSS can draw even
 * script/style text.
 *
 * Then it reads what is drawn: all text nodes in document order, joined
 * without a separator inside one block container and with one space between
 * containers, so `832<b>491</b>` is one run. The separators' offsets are
 * returned too: boxes that touch draw two containers' text with no gap, so the
 * host also scans the text without them. Then the attributes a browser draws
 * (`alt`, `value`, `placeholder`, `label`, a list's `start`). The nodes stay
 * in the tab for {@link emailApplyExpression}; only the texts go to the host,
 * so no secret is sent into the tab.
 */
export const EMAIL_COLLECT_EXPRESSION = `${EMAIL_MASK_MARKER}(function () {
  if (!document.getElementById("attest-render")) return JSON.stringify({ ok: false });
  var STRIPPED = ["content", "quotes", "counter-reset", "counter-set", "counter-increment"];
  function cleanStyle(style) {
    for (var i = 0; i < STRIPPED.length; i++) style.removeProperty(STRIPPED[i]);
    var marker = style.getPropertyValue("list-style-type").trim();
    if (marker.charAt(0) === '"' || marker.charAt(0) === "'") style.removeProperty("list-style-type");
  }
  function cleanRules(owner) {
    var rules;
    // A sheet whose rules cannot be read (a blocked external stylesheet) is
    // switched off rather than trusted to be empty.
    try { rules = owner.cssRules; } catch (e) { owner.disabled = true; return; }
    for (var i = rules.length - 1; i >= 0; i--) {
      var rule = rules[i];
      if (typeof CSSCounterStyleRule === "function" && rule instanceof CSSCounterStyleRule) {
        owner.deleteRule(i);
        continue;
      }
      if (rule.style) cleanStyle(rule.style);
      if (rule.cssRules) cleanRules(rule);
    }
  }
  for (var s = 0; s < document.styleSheets.length; s++) cleanRules(document.styleSheets[s]);
  var styled = document.querySelectorAll("[style]");
  for (var k = 0; k < styled.length; k++) cleanStyle(styled[k].style);
  var embedded = document.querySelectorAll("iframe, frame, frameset, object, embed, portal, fencedframe");
  for (var f = 0; f < embedded.length; f++) embedded[f].remove();

  var SKIP = { script: 1, style: 1, template: 1, title: 1 };
  var skipped = document.querySelectorAll("script, style, template, title");
  for (var h = 0; h < skipped.length; h++) skipped[h].style.setProperty("display", "none", "important");
  var containers = new Map();
  function containerOf(el) {
    var start = el;
    while (el && el !== document.documentElement) {
      if (containers.has(el)) return containers.get(el);
      var display = getComputedStyle(el).display;
      if (display !== "inline" && display !== "contents") break;
      el = el.parentElement;
    }
    containers.set(start, el);
    return el;
  }
  var walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
  var nodes = [], starts = [], separators = [], text = "", last = null;
  for (var node = walker.nextNode(); node; node = walker.nextNode()) {
    var parent = node.parentElement;
    if (!parent || SKIP[parent.localName]) continue;
    var container = containerOf(parent);
    if (nodes.length > 0 && container !== last) {
      separators.push(text.length);
      text += " ";
    }
    last = container;
    nodes.push(node);
    starts.push(text.length);
    text += node.data;
  }
  function complete() {
    var covered = new Set(nodes);
    var check = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
    for (var node = check.nextNode(); node; node = check.nextNode()) {
      if (covered.has(node)) continue;
      var parent = node.parentElement;
      if (!parent || !SKIP[parent.localName] || getComputedStyle(parent).display !== "none") return false;
    }
    return true;
  }
  if (!complete()) return JSON.stringify({ ok: false });
  var NAMES = ["alt", "value", "placeholder", "label", "start"];
  var attrs = [], texts = [text];
  var owners = document.querySelectorAll("[alt], [value], [placeholder], [label], [start]");
  for (var o = 0; o < owners.length; o++) {
    for (var n = 0; n < NAMES.length; n++) {
      if (!owners[o].hasAttribute(NAMES[n])) continue;
      attrs.push([owners[o], NAMES[n]]);
      texts.push(owners[o].getAttribute(NAMES[n]));
    }
  }
  window.__attestEmailMask = { nodes: nodes, starts: starts, attrs: attrs, complete: complete };
  return JSON.stringify({ ok: true, texts: texts, separators: separators });
})()`;

/**
 * Step two: write the host's masked texts (same lengths, from
 * {@link maskDrawnText}) back into the nodes and attributes step one read.
 * Answers `"masked"` only when every piece matched in length and all text is
 * still covered or non-rendering, so a changed page is refused rather than
 * half-masked.
 */
export function emailApplyExpression(masked: readonly string[]): string {
  return `${EMAIL_MASK_MARKER}(function (masked) {
  var plan = window.__attestEmailMask;
  delete window.__attestEmailMask;
  if (!plan || masked.length !== plan.attrs.length + 1) return "mismatch";
  for (var i = 0; i < plan.nodes.length; i++) {
    var node = plan.nodes[i];
    var next = masked[0].slice(plan.starts[i], plan.starts[i] + node.data.length);
    if (next.length !== node.data.length) return "mismatch";
    if (next !== node.data) node.data = next;
  }
  for (var j = 0; j < plan.attrs.length; j++) {
    var el = plan.attrs[j][0], name = plan.attrs[j][1], value = masked[j + 1];
    if (value.length !== el.getAttribute(name).length) return "mismatch";
    if (value === el.getAttribute(name)) continue;
    el.setAttribute(name, value);
    if (name === "value" && "value" in el) el.value = value;
  }
  return plan.complete() ? "masked" : "incomplete";
})(${JSON.stringify(masked)})`;
}

const collectAnswerSchema = z.union([
  z.strictObject({ ok: z.literal(false) }),
  z.strictObject({
    ok: z.literal(true),
    texts: z.array(z.string()).min(1),
    separators: z.array(z.number().int().nonnegative()),
  }),
]);

/**
 * Mask an email in its render tab, given the tab's evaluate: read what is
 * drawn, mask it on the host, write it back. Throws on any answer it does not
 * expect, which fails the capture closed: an email that could not be masked
 * is never photographed.
 */
export async function maskEmailInTab(
  evaluate: (expression: string) => Promise<unknown>,
  secrets: readonly string[],
): Promise<void> {
  const answer = await evaluate(EMAIL_COLLECT_EXPRESSION);
  let collected: z.infer<typeof collectAnswerSchema> | undefined;
  try {
    collected = collectAnswerSchema.parse(JSON.parse(String(answer)));
  } catch {
    collected = undefined;
  }
  if (collected === undefined || !collected.ok)
    throw new Error("the email's drawn text could not be read for masking");
  const [body, ...attributes] = collected.texts as [string, ...string[]];
  const masked = [
    maskSeparatedText(body, collected.separators, secrets),
    ...attributes.map((text) => maskSeparatedText(text, [], secrets)),
  ];
  if ((await evaluate(emailApplyExpression(masked))) !== "masked")
    throw new Error("the email's drawn text could not be masked");
}

/**
 * {@link maskDrawnText} for the email's body text, whose `separators` are the
 * offsets of the spaces the collector put between containers. Three views are
 * masked and merged: with the spaces, so two blocks' words do not run together
 * into a false credential shape; without them, so a shape split across two
 * touching boxes is seen whole; and, for known secrets only, with no
 * whitespace at all, because whether whitespace is a visible gap is a layout
 * fact the text does not carry. Shape rules stay out of the last view:
 * squashed prose would match them.
 */
export function maskSeparatedText(
  text: string,
  separators: readonly number[],
  secrets: readonly string[],
): string {
  const units = maskDrawnText(text, secrets).split("");
  // `text` without the units `drop` names, and where each kept unit came from.
  const keep = (drop: (index: number) => boolean) => {
    const at: number[] = [];
    let kept = "";
    for (let index = 0; index < text.length; index++) {
      if (drop(index)) continue;
      at.push(index);
      kept += text[index];
    }
    return { at, kept };
  };
  if (separators.length > 0) {
    const dropped = new Set(separators);
    const { at, kept } = keep((index) => dropped.has(index));
    const masked = maskDrawnText(kept, secrets);
    for (let index = 0; index < kept.length; index++)
      if (masked[index] !== kept[index]) units[at[index] as number] = BULLET;
  }
  // Scanned on the original text: digits bulleted above would hide a secret
  // that holds them from the whitespace-free match.
  for (const index of whitespaceSplitSecretUnits(text, secrets)) units[index] = BULLET;
  return units.join("");
}

/**
 * Bullet every non-whitespace character of a known secret that `text` holds
 * split by whitespace: matched with all whitespace removed on both sides, so
 * a token a terminal hard-wrapped at its width, or one split by a tab, a
 * newline or layout whitespace, is found whole. Known secrets only: squashed
 * prose would match the credential-shape rules. Past the scan budget every
 * non-whitespace character is bulleted, as {@link maskDrawnText} does.
 */
export function maskWhitespaceSplitSecrets(text: string, secrets: readonly string[]): string {
  const units = text.split("");
  for (const index of whitespaceSplitSecretUnits(text, secrets)) units[index] = BULLET;
  return units.join("");
}

/** The offsets {@link maskWhitespaceSplitSecrets} bullets in `text`. */
function whitespaceSplitSecretUnits(text: string, secrets: readonly string[]): number[] {
  const at: number[] = [];
  let kept = "";
  for (let index = 0; index < text.length; index++) {
    if (/\s/.test(text[index] as string)) continue;
    at.push(index);
    kept += text[index];
  }
  const spans = literalSpans(
    kept,
    secrets.map((secret) => secret.replace(/\s+/g, "")),
  );
  // A match the text holds whole stays for the redactor, which also sees the
  // credential shape around it (`Bearer <token>`): bulleting part of it here
  // would break the shape rule and publish the rest. Only a match that
  // whitespace really splits is bulleted, and it takes any credential shape it
  // sits in with it.
  const literals = literalSpans(text, secrets) ?? [];
  let lit = 0;
  // Shapes include known secrets in every spelling: one that overlaps the
  // split match (`north star` inside `northstar%20quartz-sunset`) goes with it.
  // Matches arrive in text order, so one forward pointer keeps this linear.
  const shapes = [...(evidenceSpans(text, secrets) ?? [])].sort((x, y) => x[0] - y[0]);
  let next = 0;
  // Offsets below this were already expanded: each is walked once however many
  // split matches share a shape (`Cookie: cop per;cop per;…`).
  let expanded = 0;
  const units: number[] = [];
  for (const [start, end] of spans ?? [[0, kept.length] as const]) {
    const [from, to] = [at[start] as number, (at[end - 1] as number) + 1];
    // A secret written as is stays for the redactor; one whose whitespace the
    // text dropped (`copperviolet` for `copper violet`) is bulleted like a split.
    while (lit < literals.length && (literals[lit] as Span)[1] < to) lit++;
    const occurrence = literals[lit];
    if (spans !== null && occurrence !== undefined && occurrence[0] <= from && to <= occurrence[1])
      continue;
    for (let index = start; index < end; index++) units.push(at[index] as number);
    while (next < shapes.length && (shapes[next] as Span)[1] <= from) next++;
    for (let shape = next; shape < shapes.length && (shapes[shape] as Span)[0] < to; shape++) {
      const [a, b] = shapes[shape] as Span;
      for (let index = Math.max(a, expanded); index < b; index++)
        if (!/\s/.test(text[index] as string)) units.push(index);
      expanded = Math.max(expanded, b);
    }
  }
  return units;
}

/**
 * The email's screen slug from its subject: digit runs become `n` so data in
 * a subject does not split its template, any other run of non-alphanumerics
 * becomes one `-`, trimmed and cut to 64.
 */
export function emailSlug(subject: string): string {
  const slug = subject
    .toLowerCase()
    .replace(/[0-9]+/g, "n")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug === "" ? "message" : slug;
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// Built from strings so the control characters live in data, not in a regex
// literal: CSI (colors, cursor moves), OSC (titles, hyperlinks) ended by BEL
// or ST, and two-byte escapes.
const ANSI = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-_])`,
  "g",
);

/** Terminal text as it reads: escapes gone, `\r\n` as `\n`, other controls but tab dropped. */
export function terminalText(text: string): string {
  return text
    .replace(ANSI, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\p{Cc}/gu, (character) =>
      character === "\n" || character === "\t" ? character : "",
    );
}

/**
 * The tui contract's masked-text layout hash: 16 hex of sha256 over the
 * visible lines, right-trimmed, every digit read as `0`. Counts, ids and
 * timestamps then cannot split one screen into many, while different words
 * still do; `""` for a blank screen, which has no layout to compare.
 */
export function terminalLayoutHash(visibleLines: readonly string[]): string {
  const layout = visibleLines.map((line) => line.trimEnd().replace(/[0-9]/g, "0")).join("\n");
  if (layout.trim() === "") return "";
  return createHash("sha256").update(layout).digest("hex").slice(0, 16);
}

const MAX_ROUTE_BYTES = 512;
const MAX_TITLE_BYTES = 256;
const MAX_LABEL_BYTES = 256;

/**
 * Blocks every subresource and script; inline styles are how emails are laid
 * out, and inline images are kept. No font loads, so no font can draw a digit
 * as something else. The id is the sentinel the in-tab mask checks: a
 * document replaced since it was set is refused, never masked.
 */
const NO_NETWORK_CSP = `<meta id="attest-render" http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface PreparedScreen {
  document: string;
  /** Fixed render width in CSS px; undefined renders at the content's own width. */
  width: number | undefined;
  /**
   * The screen's size in its own unit: a terminal's columns x rows (the tui
   * contract), or undefined for an email, whose viewport is the rendered
   * image's pixel size.
   */
  viewport: SubActionPage["viewport"] | undefined;
  facts: Omit<SubActionPage, "viewport">;
  label: string;
}

/**
 * Email layouts are built for a ~600 px column; 640 leaves the margin a mail
 * client's reading pane gives it.
 */
export const EMAIL_RENDER_WIDTH = 640;

/** One terminal line: the cell height the panel's rows are sized by. */
const TERMINAL_LINE_PX = 18;

/** Mask a screen and build the document the renderer draws. Pure; the redactor is the session's. */
export function prepareScreen(
  screen: ScreenPayload,
  redact: (text: string) => string,
  secrets: readonly string[] = [],
): PreparedScreen {
  if (screen.surface === "email") {
    const subject = redact(oneLine(screen.subject));
    const title = boundedText(maskDigitRuns(subject), MAX_TITLE_BYTES);
    // Unloaded images are hidden rather than drawn as broken-image icons: the
    // tab is offline, and a broken icon reads as a product defect in a
    // storyboard. The body is masked in the tab (maskEmailInTab), where it is drawn.
    const document = `<!doctype html>${NO_NETWORK_CSP}<style>img:not([src^="data:"]){visibility:hidden!important}</style>${neutralizeEmailHtml(screen.html)}`;
    return {
      document,
      width: EMAIL_RENDER_WIDTH,
      viewport: undefined,
      facts: {
        surface: "email",
        route: `/mail/${screen.key ?? emailSlug(subject)}`,
        title,
        alert: false,
        structHash: "",
      },
      // A label is masked like the subject: it reaches the row, the evidence
      // label and `action_label`, and a sign-in code is no secret the session knows.
      label: boundedText(
        maskDigitRuns(redact(oneLine(screen.rowLabel ?? `Email: ${title || "(no subject)"}`))),
        MAX_LABEL_BYTES,
      ),
    };
  }
  // Normalized BEFORE redaction: an escape inside a secret (`rose/\e[31mQuartz`)
  // hides it from the redactor, and stripping the escape afterwards would
  // rebuild it in the very text that is drawn.
  // Known secrets split by whitespace (a token wrapped at the terminal's width,
  // a tab inside it) are bulleted first: the redactor matches literal text.
  const normalized = maskWhitespaceSplitSecrets(terminalText(screen.text), secrets);
  const lines = redact(normalized).split("\n");
  const visible = lines.slice(0, screen.rows);
  const command = boundedText(
    redact(oneLine(maskWhitespaceSplitSecrets(terminalText(screen.command), secrets))),
    MAX_ROUTE_BYTES,
  );
  // The title is the first line the screenshot shows, taken from the text
  // redacted whole (a secret may span lines), then redacted again once its
  // own controls are spaces (a tab may split one inside the line).
  const firstLine = visible.find((line) => line.trim() !== "") ?? "";
  const status = screen.status ? statusChip(screen.status) : "";
  const document = `<!doctype html>${NO_NETWORK_CSP}<style>html,body{margin:0;background:#0d1117}${status ? STATUS_CHIP_CSS : ""}pre{display:block;box-sizing:content-box;margin:0;padding:12px 16px;width:${screen.columns}ch;height:${screen.rows * TERMINAL_LINE_PX}px;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:8;color:#e6edf3;background:#0d1117;font:13px/${TERMINAL_LINE_PX}px ui-monospace,SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono","Liberation Mono",monospace}</style>${status}<pre>${escapeHtml(visible.join("\n"))}</pre>`;
  return {
    document,
    width: undefined,
    viewport: { width: screen.columns, height: screen.rows },
    facts: {
      surface: "tui",
      route: command,
      title: boundedText(redact(oneLine(firstLine)), MAX_TITLE_BYTES),
      alert: false,
      structHash: terminalLayoutHash(visible),
    },
    label: boundedText(redact(oneLine(screen.rowLabel ?? `Terminal: ${command}`)), MAX_LABEL_BYTES),
  };
}

// One color per state, each paired with its word so the state never rests on
// color alone. Hues from the GitHub dark palette the terminal itself uses.
const STATUS_COLORS: Record<TerminalStatus["state"], string> = {
  idle: "#8b949e",
  working: "#58a6ff",
  done: "#3fb950",
  blocked: "#d29922",
  error: "#f85149",
};
const STATUS_CHIP_CSS =
  ".status{display:flex;gap:8px;align-items:center;padding:8px 16px 0;font:12px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.status b{font-weight:600;padding:0 8px;border:1px solid currentColor;border-radius:9px}";

/** The chip drawn above a terminal: "blocked · permission", "working · 40%". */
function statusChip(status: TerminalStatus): string {
  const words = [
    status.state,
    status.kind ?? "",
    status.progress === null || status.progress === undefined ? "" : `${status.progress}%`,
  ].filter(Boolean);
  return `<div class="status" style="color:${STATUS_COLORS[status.state]}"><b>${escapeHtml(words.join(" · "))}</b></div>`;
}

/** Width and height from a PNG's IHDR, or undefined for bytes that are not a PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return undefined;
  if (buffer.toString("latin1", 12, 16) !== "IHDR") return undefined;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * The guest's rendering seam on the session's browser handle: draws a
 * self-contained document in its own offline, script-free tab and returns PNG
 * bytes. With `width` the height fits the content and wider content widens the
 * capture; without it both dimensions fit the content. `prepare` runs after
 * the document is set and before capture; if it throws, nothing is captured.
 */
export interface ScreenRenderer {
  renderHtml?(
    html: string,
    width: number | undefined,
    prepare?: (evaluate: (expression: string) => Promise<unknown>) => Promise<void>,
  ): Promise<Uint8Array>;
}

/** A healthy render is well under a second; the bound keeps a wedged browser
 *  from costing the verb's whole budget. */
const RENDER_TIMEOUT_MS = 10_000;

export const SCREEN_INVALID_CAPTURE = "attest.screen.invalid-capture";
const CAPTURE_PREFIX = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const SCREEN_RENDER_FAILED = "attest.screen.render-failed";

/** What one capture produced, for the caller to turn into its own outcome. */
export interface ScreenCaptureOutcome {
  status: "completed" | "failed" | "timeout";
  captured: boolean;
  label: string;
  evidence?: EvidenceRef[];
  page?: SubActionPage;
  diagnostic?: Diagnostic;
}

/**
 * Draws a screen with the session's browser and writes it to evidence. The
 * screen executor uses it, and so does the cli executor's `screen` option, so
 * a terminal drawn either way is masked and placed the same. `prefix` keeps
 * callers' evidence names apart (`screen/<prefix>-001-tui.png`); omit it for
 * the screen executor's own `screen/001-tui.png`. `options.secrets` masks
 * values only this capture knows (a per-call credential, a child's OSC 7577
 * token) along with the session's. Its `mask` masks terminal text the same way
 * without drawing it, for a caller that must mask before it trims. Throws
 * MissingSessionResourceError when the session has no browser.
 */
export function createScreenCapturer(resources: SessionResources, prefix?: string) {
  // Every capture lands directly in `screen/`: the daemon lists each artifact
  // channel one level deep, so a file under another folder, or a subfolder,
  // is written but never pulled out of the session.
  if (prefix !== undefined && !CAPTURE_PREFIX.test(prefix))
    throw new Error(
      `screen capture prefix ${JSON.stringify(prefix)} must be 1-32 lowercase letters, digits or dashes`,
    );
  const namePrefix = prefix === undefined ? "" : `${prefix}-`;
  const browser = resources.require("browser") as BrowserSessionResource;
  // The same literal set and credential shapes the rest of the session's
  // evidence is masked with: every approved env value plus what the session
  // has learned (private exports, sensitive responses) by the time it renders.
  const envSecrets = Object.values(resources.env).filter((value) => value.length > 0);
  const learned = sessionSecrets(resources);
  const redact = learned.evidenceRedactorWith(envSecrets);
  let seq = 0;
  const done = (
    status: ScreenCaptureOutcome["status"],
    captured: boolean,
    label: string,
    extra: Omit<ScreenCaptureOutcome, "status" | "captured" | "label"> = {},
  ): ScreenCaptureOutcome => ({ status, captured, label, ...extra });
  // A caller's values join the session's in ONE redactor over the original
  // text. Masking them in a pass of their own first would cut a session secret
  // that holds one (`amber` inside `amber-quartz-violet`), and the rest of it
  // would no longer match anything.
  const masking = (options: { secrets?: readonly string[] }) => {
    const own = (options.secrets ?? []).filter((value) => value.length > 0);
    const literals = own.length === 0 ? envSecrets : [...envSecrets, ...own];
    return {
      redact: own.length === 0 ? redact : learned.evidenceRedactorWith(literals),
      literals,
    };
  };
  /**
   * Terminal text as a tui capture masks it: escapes stripped, known secrets
   * split by whitespace bulleted, then the combined redactor.
   */
  const mask = (text: string, options: { secrets?: readonly string[] } = {}): string => {
    const { redact: combined, literals } = masking(options);
    return combined(
      maskWhitespaceSplitSecrets(terminalText(text), [...literals, ...learned.values]),
    );
  };
  const capture = async (
    screen: ScreenPayload,
    signal: AbortSignal,
    options: { secrets?: readonly string[] } = {},
  ): Promise<ScreenCaptureOutcome> => {
    const { redact: combined, literals } = masking(options);
    const prepared = prepareScreen(screen, combined, [...literals, ...learned.values]);
    // Dry-run has no browser to draw with, and no writer means nothing can
    // land: both record the row and no capture, which is the honest answer.
    if (browser.dryRun || browser.evidence === undefined)
      return done("completed", false, prepared.label);
    const evidence = browser.evidence;
    const render = (browser.page as ScreenRenderer).renderHtml;
    if (render === undefined) {
      return done("failed", false, prepared.label, {
        diagnostic: {
          severity: "warning",
          code: SCREEN_RENDER_FAILED,
          message: `this session's browser cannot render ${screen.surface} captures`,
        },
      });
    }
    const ref: EvidenceRef = {
      kind: "screenshot",
      path: `screen/${namePrefix}${String(++seq).padStart(3, "0")}-${screen.surface}.png`,
      label: `capture: ${prepared.label}`,
    };
    // An email's body is masked in the tab, where it is drawn; the capture is
    // refused unless the renderer ran that step to the end.
    let masked = screen.surface !== "email";
    const prepare =
      screen.surface === "email"
        ? async (evaluate: (expression: string) => Promise<unknown>) => {
            await maskEmailInTab(evaluate, [...literals, ...learned.values]);
            masked = true;
          }
        : undefined;
    const draw = () =>
      withDeadline(
        render.call(browser.page, prepared.document, prepared.width, prepare),
        RENDER_TIMEOUT_MS,
        `${screen.surface} render`,
      );
    try {
      // HTML attribute names are literal, not entity-decoded. Refuse ANY
      // remaining spelling before parsing: browser error recovery can find
      // declarations this lightweight sanitizer missed. This deliberately
      // also refuses residual mentions in text or comments; a closed root
      // cannot be checked by the in-tab mask after it has been created.
      if (screen.surface === "email" && /shadowroot/i.test(prepared.document))
        throw new Error("the email may contain an unsupported shadow root");
      // Queued with the web executor's actions: one browser, one operation at a time.
      const png = await (browser.operations ? browser.operations.run(signal, draw) : draw());
      if (!masked) throw new Error("the renderer captured the email without masking it");
      const size = pngSize(png);
      if (size === undefined) throw new Error("the renderer returned bytes that are not a PNG");
      if (signal.aborted) return done("timeout", false, prepared.label);
      if ((await evidence.write(ref.path, png)) !== "written")
        return done("completed", false, prepared.label);
      return done("completed", true, prepared.label, {
        evidence: [ref],
        // A page with no route fails the envelope's own parse, which would
        // fail the whole verb; the screenshot stays, unplaced.
        ...(prepared.facts.route === ""
          ? {}
          : { page: { ...prepared.facts, viewport: prepared.viewport ?? size } }),
      });
    } catch (error) {
      return done(signal.aborted ? "timeout" : "failed", false, prepared.label, {
        diagnostic: {
          severity: "warning",
          code: SCREEN_RENDER_FAILED,
          message: `${screen.surface} capture could not be rendered: ${combined(error instanceof Error ? error.message : String(error))}`,
          detail: { path: ref.path },
        },
      });
    }
  };
  return Object.assign(capture, { mask });
}

export const createScreenExecutor: InteractionExecutorFactory<ScreenConfig, ScreenAction> = (
  config,
  resources,
) => {
  if (!screenConfigSchema.safeParse(config).success)
    throw new Error("screen executor config is invalid: it takes no options");
  const capture = createScreenCapturer(resources);

  const instance: InteractionExecutor<ScreenAction> = {
    id: "screen",
    async execute<A extends ScreenAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      const settle = (
        status: "completed" | "failed" | "timeout",
        captured: boolean,
        label: string,
        extra: { evidence?: EvidenceRef[]; page?: SubActionPage; diagnostic?: Diagnostic } = {},
      ): ExecutorOutcome<RawOf<A>> => ({
        status,
        raw: { captured } as RawOf<A>,
        ...(extra.evidence === undefined ? {} : { evidence: extra.evidence }),
        ...(extra.diagnostic === undefined ? {} : { diagnostics: [extra.diagnostic] }),
        subAction: {
          label,
          ...(extra.diagnostic === undefined || status === "completed"
            ? {}
            : { failureMessage: extra.diagnostic.message }),
          ...(extra.page === undefined ? {} : { page: extra.page }),
        },
      });

      const parsed = screenPayloadSchema.safeParse(action.payload);
      if (!parsed.success) {
        // The payload is never echoed: it is the unmasked screen.
        return settle("failed", false, "screen capture", {
          diagnostic: {
            severity: "error",
            code: SCREEN_INVALID_CAPTURE,
            message:
              "screen capture payload is invalid; check it against the ScreenCaptureAction type (a driver writes the payload by hand; host code can build it with screenExecutor.actions.capture)",
          },
        });
      }
      const outcome = await capture(parsed.data, ctx.signal);
      return settle(outcome.status, outcome.captured, outcome.label, outcome);
    },
  };
  return instance;
};

/**
 * The built-in screen executor type. Register it once
 * (`app.registerExecutor(screenExecutor)`), then a driver records what its
 * step showed:
 *
 * ```ts
 * await ctx.dispatch(screenExecutor.actions.capture({ surface: "email", key: "sign-in-code", subject, html }));
 * await ctx.dispatch(screenExecutor.actions.capture({ surface: "tui", command: "acme status", text, columns: 100, rows: 30 }));
 * ```
 *
 * Input the contract refuses throws when the action is built. Once dispatched,
 * a capture never throws: one that cannot be masked or rendered is a failed
 * sub-action row with a warning.
 */
export const screenExecutor = defineExecutor({
  id: "screen",
  defaults: screenConfigSchema.parse({}),
  configSchema: screenConfigSchema,
  evidence: { after: ["screenshot"] },
  runtime: { module: "@sageox/attest", exportName: "createScreenExecutor" },
  // Drawing is this executor's whole job, so registering it is what starts a
  // render-only browser; `cli`'s `screen: true` draws through the same one.
  browser: "render",
  actions: {
    capture: (screen: RenderedScreen): ScreenCaptureAction => ({
      executor: "screen",
      kind: "capture",
      payload: screenPayloadSchema.parse(
        screen.surface === "email"
          ? {
              surface: "email",
              key: screen.key ?? null,
              subject: screen.subject,
              html: screen.html,
              rowLabel: screen.label ?? null,
            }
          : {
              surface: "tui",
              command: screen.command,
              text: screen.text,
              columns: screen.columns,
              rows: screen.rows,
              rowLabel: screen.label ?? null,
              ...(screen.status ? { status: screen.status } : {}),
            },
      ),
    }),
  },
});
