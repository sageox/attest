// The framework import is type-only so the transpiled bundle module loads on
// stock Node in the guest.
import type { VerbContext } from "../../../../../../../src/index.js";

// The page's own facts, read from inside the guest browser. Booleans for the
// user agent so a plan asserts on a field rather than substring-matching text.
const PROJECT = `body => {
  const win = body.ownerDocument.defaultView;
  const ua = win.navigator.userAgent;
  return {
    fineHover: win.matchMedia('(hover: hover) and (pointer: fine)').matches,
    coarse: win.matchMedia('(pointer: coarse)').matches,
    iphoneSafari: /iPhone.*Safari/.test(ua),
    windowsChrome: /Windows NT.*Chrome/.test(ua) && !/Headless/.test(ua),
    width: win.innerWidth,
    height: win.innerHeight,
    touch: win.navigator.maxTouchPoints > 0,
  };
}`;

export const verbs = {
  async open(ctx: VerbContext, body?: { url?: string }): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "goto",
      payload: { path: typeof body?.url === "string" ? body.url : "", timeoutMs: null },
    });
    return outcome.raw;
  },

  async deviceFacts(ctx: VerbContext): Promise<unknown> {
    const outcome = await ctx.dispatch({
      executor: "web",
      kind: "inspect",
      payload: {
        selector: "body",
        project: PROJECT,
        schema: {
          type: "object",
          properties: {
            fineHover: { type: "boolean" },
            coarse: { type: "boolean" },
            iphoneSafari: { type: "boolean" },
            windowsChrome: { type: "boolean" },
            width: { type: "number" },
            height: { type: "number" },
            touch: { type: "boolean" },
          },
          required: [
            "fineHover",
            "coarse",
            "iphoneSafari",
            "windowsChrome",
            "width",
            "height",
            "touch",
          ],
          additionalProperties: false,
        },
        timeoutMs: null,
        label: "Read the device facts the page sees",
      },
    });
    return outcome.raw;
  },
};
