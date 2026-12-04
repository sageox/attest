import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import {
  CAPTURE_EXPRESSION_MARKER,
  RESTORE_OVERLAYS_EXPRESSION,
  hideOverlaysExpression,
  resolveCaptureConfig,
  settleExpression,
  settleStateFrom,
  webCaptureConfigSchema,
} from "../../src/executors/web-capture.js";
import { resolveWebConfig, webConfigSchema } from "../../src/executors/web.js";

// The in-page expressions are plain ES5 source text the driver evaluates, so
// they run here against a scripted document in a fresh V8 context. The
// opt-in Chromium suite (tests/browser/web-capture.test.ts) checks them
// against real `getAnimations()` and real adopted stylesheets.

interface FakeElement {
  getBoundingClientRect(): { width: number; height: number };
  style: { visibility: string; display: string };
}

function element(
  opts: { width?: number; height?: number; visibility?: string; display?: string } = {},
): FakeElement {
  return {
    getBoundingClientRect: () => ({ width: opts.width ?? 100, height: opts.height ?? 20 }),
    style: { visibility: opts.visibility ?? "visible", display: opts.display ?? "block" },
  };
}

function animation(playState: string, iterations: number) {
  return { playState, effect: { getTiming: () => ({ iterations }) } };
}

/**
 * A running animation with Web Animations timing, as `getTiming()` and
 * `getComputedTiming()` report it (effect time; the rate is the Animation's).
 */
function timed(opts: {
  duration: number;
  delay?: number;
  iterations?: number;
  localTime: unknown;
  playbackRate?: number;
}) {
  const iterations = opts.iterations ?? 1;
  return {
    playState: "running",
    playbackRate: opts.playbackRate ?? 1,
    effect: {
      getTiming: () => ({ iterations, delay: opts.delay ?? 0, duration: opts.duration }),
      getComputedTiming: () => ({
        activeDuration: opts.duration * iterations,
        localTime: opts.localTime,
      }),
    },
  };
}

function settle(page: {
  readyState?: string;
  matches?: Record<string, FakeElement[]>;
  animations?: unknown[];
  busySelectors?: readonly string[];
  longAnimationMs?: number;
}) {
  const document = {
    readyState: page.readyState ?? "complete",
    querySelectorAll(selector: string) {
      if (selector.includes("[[")) throw new SyntaxError(`'${selector}' is not a valid selector`);
      return page.matches?.[selector] ?? [];
    },
    getAnimations: () => page.animations ?? [],
  };
  const window = { getComputedStyle: (el: FakeElement) => el.style };
  const expression = settleExpression(
    page.busySelectors ?? ['[aria-busy="true"]', ".animate-pulse"],
    page.longAnimationMs,
  );
  expect(expression.startsWith(CAPTURE_EXPRESSION_MARKER)).toBe(true);
  return settleStateFrom(runInNewContext(expression, { document, window }));
}

describe("capture settle expression", () => {
  it("countsOnlyRunningAnimationsWithAFiniteIterationCount", () => {
    const state = settle({
      animations: [
        animation("running", 1), // a fade-in: waited for
        animation("running", 2.5), // finite, if odd
        animation("running", Number.POSITIVE_INFINITY), // skeleton pulse: never waited for
        animation("finished", 1),
        animation("paused", 1),
        { playState: "running", effect: null }, // no effect, no timing to judge
      ],
    });
    expect(state).toEqual({ ready: true, busy: 0, animating: 2, long: 0 });
  });

  it("reportsAPageWithOnlyInfiniteAnimationsAsSettled", () => {
    expect(settle({ animations: [animation("running", Number.POSITIVE_INFINITY)] })).toEqual({
      ready: true,
      busy: 0,
      animating: 0,
      long: 0,
    });
  });

  it("reportsAFiniteAnimationLongerThanTheCapWithoutWaitingForIt", () => {
    // A 3 s celebration, 1.2 s into its run: waiting could never see it end.
    expect(settle({ animations: [timed({ duration: 3_000, localTime: 1_200 })] })).toEqual({
      ready: true,
      busy: 0,
      animating: 0,
      long: 1,
    });
  });

  it("stillWaitsForAFiniteAnimationThatFitsTheCap", () => {
    expect(settle({ animations: [timed({ duration: 800, localTime: 100 })] })).toEqual({
      ready: true,
      busy: 0,
      animating: 1,
      long: 0,
    });
  });

  it("judgesTheRunByActiveDurationSoAShortEntranceBehindALongDelayIsWaitedFor", () => {
    // A success tick: 0.4 s of drawing after a 0.75 s delay. Its endTime (1.15 s)
    // is over the cap, but what it shows fits inside it, before and after the delay.
    const tick = { duration: 400, delay: 750 };
    expect(settle({ animations: [timed({ ...tick, localTime: 200 })] })).toMatchObject({
      animating: 1,
      long: 0,
    });
    expect(settle({ animations: [timed({ ...tick, localTime: 900 })] })).toMatchObject({
      animating: 1,
      long: 0,
    });
  });

  it("waitsOutTheStartDelayOfALongAnimationBeforeReportingIt", () => {
    // Still invisible in its delay: the wait holds until it starts, then lets it go.
    const bob = { duration: 2_400, iterations: 3, delay: 1_300 };
    expect(settle({ animations: [timed({ ...bob, localTime: 500 })] })).toMatchObject({
      animating: 1,
      long: 0,
    });
    expect(settle({ animations: [timed({ ...bob, localTime: 1_400 })] })).toMatchObject({
      animating: 0,
      long: 1,
    });
  });

  it("measuresTheRunInWallTimeAtThePlaybackRate", () => {
    // 1.5 s of effect time played at double speed ends in 750 ms.
    expect(
      settle({ animations: [timed({ duration: 1_500, localTime: 100, playbackRate: 2 })] }),
    ).toMatchObject({ animating: 1, long: 0 });
    expect(
      settle({ animations: [timed({ duration: 1_500, localTime: 100, playbackRate: 1 })] }),
    ).toMatchObject({ animating: 0, long: 1 });
  });

  it("keepsWaitingWhenThePageCannotStateTheRunAsANumber", () => {
    // A scroll-driven timeline reports its times as percentages, not milliseconds.
    const percent = { duration: 3_000, localTime: { unit: "percent", value: 40 } };
    expect(settle({ animations: [timed(percent)] })).toMatchObject({ animating: 1, long: 0 });
  });

  it("skipsInfiniteAnimationsWhateverTheirLength", () => {
    expect(
      settle({
        animations: [
          timed({ duration: 8_500, localTime: 2_000, iterations: Number.POSITIVE_INFINITY }),
        ],
      }),
    ).toMatchObject({ animating: 0, long: 0 });
  });

  it("waitsForAnAnimationWhoseClockIsNotYetResolved", () => {
    expect(settle({ animations: [timed({ duration: 3_000, localTime: null })] })).toMatchObject({
      animating: 1,
      long: 0,
    });
  });

  it("judgesAReversedAnimationByTheSpeedNotTheDirection", () => {
    // Played backwards its clock counts down from the end; it is still past its delay.
    const reversed = { duration: 1_500, localTime: 1_200 };
    expect(settle({ animations: [timed({ ...reversed, playbackRate: -1 })] })).toMatchObject({
      animating: 0,
      long: 1,
    });
    expect(settle({ animations: [timed({ ...reversed, playbackRate: -2 })] })).toMatchObject({
      animating: 1,
      long: 0,
    });
  });

  it("takesTheLongAnimationThresholdFromTheCaller", () => {
    const animations = [timed({ duration: 800, localTime: 100 })];
    expect(settle({ animations, longAnimationMs: 500 })).toMatchObject({ animating: 0, long: 1 });
  });

  it("countsEachBusySelectorWithAMatchOnScreenOnce", () => {
    const state = settle({
      matches: {
        '[aria-busy="true"]': [element(), element()],
        ".animate-pulse": [element({ display: "none" }), element({ width: 0 }), element()],
      },
    });
    expect(state?.busy).toBe(2);
  });

  it("ignoresBusyMarkersThatAreHiddenOrHaveNoBox", () => {
    const state = settle({
      matches: {
        '[aria-busy="true"]': [element({ visibility: "hidden" })],
        ".animate-pulse": [element({ height: 0 }), element({ display: "none" })],
      },
    });
    expect(state?.busy).toBe(0);
  });

  it("skipsASelectorThePageCannotParseInsteadOfFailingTheRead", () => {
    const state = settle({
      busySelectors: ["[[broken", ".animate-pulse"],
      matches: { ".animate-pulse": [element()] },
    });
    expect(state).toEqual({ ready: true, busy: 1, animating: 0, long: 0 });
  });

  it("reportsTheDocumentAsNotReadyUntilItsLoadCompletes", () => {
    expect(settle({ readyState: "interactive" })?.ready).toBe(false);
    expect(settle({ readyState: "complete" })?.ready).toBe(true);
  });

  it("parsesOnlyItsOwnAnswerShape", () => {
    expect(settleStateFrom('{"ready":true,"busy":0,"animating":0}')).toEqual({
      ready: true,
      busy: 0,
      animating: 0,
    });
    // Another poll's answer (a URL, a facts blob, a boolean) is not a settle state.
    expect(settleStateFrom("https://app.example/teams/1")).toBeUndefined();
    expect(settleStateFrom(true)).toBeUndefined();
    expect(settleStateFrom('{"ready":true,"busy":0}')).toBeUndefined();
    expect(settleStateFrom('{"ready":true,"busy":-1,"animating":0}')).toBeUndefined();
    expect(settleStateFrom('{"ready":true,"busy":0,"animating":0,"long":2}')?.long).toBe(2);
    expect(settleStateFrom('{"ready":true,"busy":0,"animating":0,"long":-1}')).toBeUndefined();
  });
});

class FakeSheet {
  cssRules: string[] = [];
  insertRule(rule: string, index: number) {
    // One rule per call, like CSSOM: a selector smuggling a second rule throws.
    if ((rule.match(/\{/g) ?? []).length !== 1 || rule.startsWith("[["))
      throw new SyntaxError(rule);
    this.cssRules.splice(index, 0, rule);
    return index;
  }
}

describe("capture overlay expressions", () => {
  function page() {
    const appSheet = new FakeSheet();
    const document = { adoptedStyleSheets: [appSheet] as FakeSheet[] };
    return { document, appSheet, context: { document, CSSStyleSheet: FakeSheet } };
  }

  it("adoptsOneMarkedSheetWithADisplayNoneRulePerParsableSelector", () => {
    const { document, appSheet, context } = page();
    const answer = runInNewContext(
      hideOverlaysExpression(["nextjs-portal", "[[broken", "a { color: red } b", "#toast"]),
      context,
    );
    expect(answer).toBe("hidden");
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(document.adoptedStyleSheets[0]).toBe(appSheet);
    expect(document.adoptedStyleSheets[1]?.cssRules).toEqual([
      "nextjs-portal { display: none !important; }",
      "#toast { display: none !important; }",
    ]);
  });

  it("restoreRemovesExactlyTheCaptureSheetAndLeavesTheAppsOwn", () => {
    const { document, appSheet, context } = page();
    runInNewContext(hideOverlaysExpression(["nextjs-portal"]), context);
    // The app adopts a sheet of its own while the screenshot is being taken.
    const later = new FakeSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, later];
    expect(runInNewContext(RESTORE_OVERLAYS_EXPRESSION, context)).toBe("restored");
    expect(document.adoptedStyleSheets).toEqual([appSheet, later]);
  });

  it("answersUnsupportedWhereThePageCannotAdoptSheets", () => {
    expect(runInNewContext(hideOverlaysExpression(["nextjs-portal"]), { document: {} })).toBe(
      "unsupported",
    );
  });
});

describe("web executor capture config", () => {
  it("defaultsToHidingTheNextjsBadgeAndWaitingOnAriaBusy", () => {
    expect(resolveWebConfig({}).capture).toEqual({
      hideSelectors: ["nextjs-portal"],
      busySelectors: ['[aria-busy="true"]'],
    });
  });

  it("replacesEachDefaultListWholeWhenConfigured", () => {
    expect(
      resolveWebConfig({ capture: { busySelectors: ['[aria-busy="true"]', ".animate-pulse"] } })
        .capture,
    ).toEqual({
      hideSelectors: ["nextjs-portal"],
      busySelectors: ['[aria-busy="true"]', ".animate-pulse"],
    });
    expect(resolveCaptureConfig({ hideSelectors: [] }).hideSelectors).toEqual([]);
  });

  it("keepsTheManifestDefaultConfigUnchanged", () => {
    // `capture` resolves its defaults at session boot, so projects that never
    // set it keep a byte-identical default config in their bundle manifest.
    expect("capture" in webConfigSchema.parse({})).toBe(false);
  });

  it("refusesAnEmptyAnOversizedOrAnUnknownCaptureSetting", () => {
    expect(webCaptureConfigSchema.safeParse({ busySelectors: [""] }).success).toBe(false);
    expect(webCaptureConfigSchema.safeParse({ busySelectors: ["x".repeat(257)] }).success).toBe(
      false,
    );
    expect(
      webCaptureConfigSchema.safeParse({ hideSelectors: Array.from({ length: 33 }, () => "a") })
        .success,
    ).toBe(false);
    expect(webCaptureConfigSchema.safeParse({ settleMs: 5 }).success).toBe(false);
    expect(() => resolveWebConfig({ capture: { busySelectors: [42] } })).toThrow(
      /web executor config is invalid/,
    );
  });
});
