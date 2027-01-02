import { z } from "zod";

/** Leads every expression below, so a driver double can route them apart from
 *  the other in-page polls a test scripts. */
export const CAPTURE_EXPRESSION_MARKER = "/*attest:capture*/";

/** Next.js renders its development badge ("N 1 Issue") in this element. */
export const DEFAULT_HIDE_SELECTORS: readonly string[] = ["nextjs-portal"];
/** The ARIA way to say a region is still loading. */
export const DEFAULT_BUSY_SELECTORS: readonly string[] = ['[aria-busy="true"]'];

/** Each selector is matched on every settle poll, so the lists are bounded. */
const MAX_CAPTURE_SELECTORS = 32;
const MAX_SELECTOR_LENGTH = 256;

const selectorListSchema = z
  .array(z.string().trim().min(1).max(MAX_SELECTOR_LENGTH))
  .max(MAX_CAPTURE_SELECTORS);

/**
 * `web` executor `capture` config. A list given here REPLACES its default
 * (config overrides merge objects, never arrays), so a suite that adds a
 * busy selector repeats `[aria-busy="true"]` when it still wants it. A
 * selector the page cannot parse never matches: it is skipped, not an error.
 */
export const webCaptureConfigSchema = z.strictObject({
  /** Hidden (`display: none !important`) for each evidence screenshot only. */
  hideSelectors: selectorListSchema.optional(),
  /** A screenshot waits, bounded, until none of these is on screen. */
  busySelectors: selectorListSchema.optional(),
});

export interface ResolvedCaptureConfig {
  hideSelectors: readonly string[];
  busySelectors: readonly string[];
}

export function resolveCaptureConfig(
  raw: z.infer<typeof webCaptureConfigSchema> | undefined,
): ResolvedCaptureConfig {
  return {
    hideSelectors: raw?.hideSelectors ?? DEFAULT_HIDE_SELECTORS,
    busySelectors: raw?.busySelectors ?? DEFAULT_BUSY_SELECTORS,
  };
}

/**
 * Settle caps, measured from the start of the wait. A capped wait still takes
 * the screenshot: the cap bounds the action, it never fails it.
 *
 * - Load (`document.readyState` and network quiet), 1.5 s: past that the page
 *   is waiting on something slow that more waiting rarely finishes.
 * - Busy selectors, 2 s: the longest, because a skeleton says outright that
 *   the screen is not ready.
 * - Finite animations, 1 s, counted from the end of the load wait, since a
 *   fade-in starts once its content has arrived. An animation whose own run
 *   (start delay excluded) is longer than this cap is not waited for, only
 *   reported (`long-animations`): waiting could never see it end.
 */
export const LOAD_SETTLE_CAP_MS = 1_500;
export const BUSY_SETTLE_CAP_MS = 2_000;
export const ANIMATION_SETTLE_CAP_MS = 1_000;

/**
 * Network is quiet once no request has awaited its response for this long.
 * Shorter than Playwright's 500 ms `networkidle` because this runs before
 * every screenshot; a dependent fetch starts within a render or two of its
 * predecessor's answer, so 250 ms still catches the chain.
 */
export const NETWORK_QUIET_WINDOW_MS = 250;

/**
 * The quiet window after a navigation: Playwright's `networkidle`, which is
 * what a `goto` has always promised. Longer than the per-screenshot window
 * because a freshly loaded app often starts its first fetch from a timer or
 * attaches its handlers a beat after `load`, and a goto runs once per page.
 */
export const NAVIGATION_QUIET_WINDOW_MS = 500;

/**
 * A settle read costs a few milliseconds, and this interval is how far a
 * screenshot can trail the moment its page settled, so it is half the 100 ms
 * cadence the `waitFor` in-page polls use.
 */
export const SETTLE_POLL_INTERVAL_MS = 50;

export interface SettleState {
  ready: boolean;
  /** How many busy selectors have a match on screen. */
  busy: number;
  /**
   * Running animations with a finite iteration count that the wait holds for:
   * one whose run fits the animation cap, any still in its start delay, and
   * any whose timing the page cannot state as a number (an unresolved clock,
   * a scroll-driven timeline).
   */
  animating: number;
  /**
   * Running finite animations past their start delay whose run is longer than
   * the animation cap: not waited for, only reported. Absent reads as 0.
   */
  long?: number;
}

const settleAnswerSchema = z.strictObject({
  ready: z.boolean(),
  busy: z.number().int().nonnegative(),
  animating: z.number().int().nonnegative(),
  long: z.number().int().nonnegative().optional(),
});

/** The parsed answer of {@link settleExpression}, or undefined for anything else. */
export function settleStateFrom(answer: unknown): SettleState | undefined {
  if (typeof answer !== "string") return undefined;
  try {
    const parsed = settleAnswerSchema.safeParse(JSON.parse(answer));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One read of the settle state. A busy marker counts only while on screen (a
 * non-empty box, not hidden). Animations count only while `running` with a
 * finite iteration count: an infinite one never finishes.
 *
 * A finite one whose active duration (divided by the playback rate) exceeds
 * `longAnimationMs` is counted as `long` once its start delay has passed. The
 * test is the active duration, not `endTime`, which includes the delay: a
 * short entrance behind a long delay must still be waited for. A duration the
 * page cannot state as a number (a scroll-driven timeline) is waited for.
 */
export function settleExpression(
  busySelectors: readonly string[],
  longAnimationMs: number = ANIMATION_SETTLE_CAP_MS,
): string {
  return `${CAPTURE_EXPRESSION_MARKER}(function () {
  var BUSY = ${JSON.stringify(busySelectors)};
  function onScreen(el) {
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var s = window.getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  }
  var busy = 0;
  for (var i = 0; i < BUSY.length; i++) {
    var nodes;
    try { nodes = document.querySelectorAll(BUSY[i]); } catch (e) { continue; }
    for (var j = 0; j < nodes.length; j++) {
      if (onScreen(nodes[j])) { busy++; break; }
    }
  }
  var LONG_MS = ${JSON.stringify(longAnimationMs)};
  var animating = 0, long = 0;
  var list = typeof document.getAnimations === "function" ? document.getAnimations() : [];
  for (var k = 0; k < list.length; k++) {
    var a = list[k];
    if (a.playState !== "running") continue;
    var timing = a.effect && typeof a.effect.getTiming === "function" ? a.effect.getTiming() : null;
    if (!timing || timing.iterations === Infinity) continue;
    var computed = typeof a.effect.getComputedTiming === "function" ? a.effect.getComputedTiming() : null;
    var active = computed ? Number(computed.activeDuration) : NaN;
    // Number(null) is 0, which would read an unresolved clock as "past the delay".
    var local = computed && computed.localTime !== null ? Number(computed.localTime) : NaN;
    var delay = Number(timing.delay) || 0;
    var rate = typeof a.playbackRate === "number" && a.playbackRate !== 0 ? Math.abs(a.playbackRate) : 1;
    if (isFinite(active) && isFinite(local) && local >= delay && active / rate > LONG_MS) { long++; continue; }
    animating++;
  }
  return JSON.stringify({ ready: document.readyState === "complete", busy: busy, animating: animating, long: long });
})()`;
}

/**
 * Hides the configured selectors through a constructed stylesheet adopted by
 * the document. Adoption adds no node, so no MutationObserver the app runs
 * sees it and the DOM snapshot channel never records it; the sheet is marked
 * so {@link RESTORE_OVERLAYS_EXPRESSION} removes exactly it. One rule per
 * selector: an unparsable selector costs only its own rule.
 */
export function hideOverlaysExpression(selectors: readonly string[]): string {
  return `${CAPTURE_EXPRESSION_MARKER}(function () {
  var SELECTORS = ${JSON.stringify(selectors)};
  if (typeof CSSStyleSheet !== "function" || !("adoptedStyleSheets" in document)) return "unsupported";
  var sheet = new CSSStyleSheet();
  for (var i = 0; i < SELECTORS.length; i++) {
    try { sheet.insertRule(SELECTORS[i] + " { display: none !important; }", sheet.cssRules.length); } catch (e) {}
  }
  sheet.__attestCaptureHide = true;
  document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);
  return "hidden";
})()`;
}

export const RESTORE_OVERLAYS_EXPRESSION = `${CAPTURE_EXPRESSION_MARKER}(function () {
  if (!("adoptedStyleSheets" in document)) return "restored";
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter(function (sheet) {
    return !sheet.__attestCaptureHide;
  });
  return "restored";
})()`;

/**
 * Most selectors one `inspect` may outline. A frame with more outlines than
 * this points at nothing in particular, and each one is a page query.
 */
export const MAX_HIGHLIGHT_SELECTORS = 8;

/** One `highlight` selector or a list of them, as the inspect payload carries it. */
export const highlightSchema = z.union([
  z.string().trim().min(1).max(MAX_SELECTOR_LENGTH),
  z.array(z.string().trim().min(1).max(MAX_SELECTOR_LENGTH)).min(1).max(MAX_HIGHLIGHT_SELECTORS),
]);

/**
 * Hot magenta: no product palette uses it for chrome, so the frame reads as
 * an annotation on the page rather than part of it, on light and dark pages.
 */
const HIGHLIGHT_COLOR = "#ff00d4";

/**
 * Outlines every element each selector matches, through an adopted stylesheet
 * (see {@link hideOverlaysExpression}), then scrolls the first match to the
 * middle of the viewport. `outline` takes no layout space, so nothing moves.
 * Answers the match count per selector, in order; an unparsable selector
 * counts 0. The scroll is not undone: it is where the screenshot looked.
 *
 * Adoption is the last statement: the host removes the sheet only after an
 * answer or a timeout, so a throw after adoption would leave the outline on
 * the page for every later screenshot.
 */
export function highlightExpression(selectors: readonly string[]): string {
  return `${CAPTURE_EXPRESSION_MARKER}(function () {
  var SELECTORS = ${JSON.stringify(selectors)};
  var styled = typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in document;
  var sheet = styled ? new CSSStyleSheet() : null;
  var matched = [];
  var first = null;
  for (var i = 0; i < SELECTORS.length; i++) {
    var nodes;
    try { nodes = document.querySelectorAll(SELECTORS[i]); } catch (e) { matched.push(0); continue; }
    matched.push(nodes.length);
    if (nodes.length === 0) continue;
    if (first === null) first = nodes[0];
    if (sheet) {
      try { sheet.insertRule(SELECTORS[i] + " { outline: 3px solid ${HIGHLIGHT_COLOR} !important; outline-offset: 2px !important; }", sheet.cssRules.length); } catch (e) {}
    }
  }
  var answer = JSON.stringify({ matched: matched });
  if (first !== null) {
    try { first.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
  }
  if (sheet) {
    sheet.__attestCaptureHighlight = true;
    document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);
  }
  return answer;
})()`;
}

/**
 * Removes the outline sheet. Answers whether it was still on the document:
 * adopted sheets belong to one document, so "absent" means the page replaced
 * its document after the outline, and the counts no longer describe the frame.
 */
export const REMOVE_HIGHLIGHT_EXPRESSION = `${CAPTURE_EXPRESSION_MARKER}(function () {
  if (!("adoptedStyleSheets" in document)) return "absent";
  var before = document.adoptedStyleSheets.length;
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter(function (sheet) {
    return !sheet.__attestCaptureHighlight;
  });
  return document.adoptedStyleSheets.length < before ? "removed" : "absent";
})()`;

const highlightAnswerSchema = z.strictObject({
  matched: z.array(z.number().int().nonnegative()),
});

/** The per-selector match counts, or undefined for an answer of any other shape. */
export function highlightCountsFrom(answer: unknown, expected: number): number[] | undefined {
  if (typeof answer !== "string") return undefined;
  try {
    const parsed = highlightAnswerSchema.safeParse(JSON.parse(answer));
    return parsed.success && parsed.data.matched.length === expected
      ? parsed.data.matched
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The settle conditions a capped wait reports as still pending.
 * `animations`: the wait spent its cap on animations it waits for.
 * `long-animations`: animations too long to wait for were still running at
 * the screenshot (never waited for, so this costs no time).
 */
export type SettleCondition = "ready-state" | "network" | "busy" | "animations" | "long-animations";

/** The diagnostic a screenshot taken before its page settled carries. */
export const WEB_CAPTURE_UNSETTLED = "attest.web.capture-unsettled";

/**
 * Info diagnostic on a `goto` whose wait for the page to go quiet ran out its
 * cap. The navigation still completes; without this the cap was spent in
 * silence and the step only looked slow.
 */
export const WEB_GOTO_UNSETTLED = "attest.web.goto-unsettled";
/** The overlay stylesheet could not be removed after a screenshot. */
export const WEB_CAPTURE_RESTORE_FAILED = "attest.web.capture-restore-failed";
