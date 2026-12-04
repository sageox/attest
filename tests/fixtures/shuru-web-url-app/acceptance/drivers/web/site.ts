import type { VerbContext, WebWaitForURLAction } from "@sageox/attest";

function fixtureUrl(ctx: VerbContext, path: string): string {
  if (!ctx.session.baseUrl) throw new Error("The URL fixture requires --base-url");
  return new URL(path, ctx.session.baseUrl).href;
}

const destination = "/destination?ticket=synthetic-query-token#credential=synthetic-fragment-token";
// Matches the fixture's generous browser budget; navigation is released by an
// explicit barrier, so host load does not need to fit a narrow timing window.
const navigationTimeoutMs = 20_000;

function exactWait(ctx: VerbContext, path: string, timeoutMs: number): WebWaitForURLAction {
  return {
    executor: "web",
    kind: "waitForURL",
    payload: { url: fixtureUrl(ctx, path), pattern: null, timeoutMs, label: null },
  };
}

export const verbs = {
  async open(ctx: VerbContext, body?: { path?: string }): Promise<unknown> {
    const result = await ctx.dispatch({
      executor: "web",
      kind: "goto",
      payload: { path: fixtureUrl(ctx, body?.path ?? "/start"), timeoutMs: null, label: null },
    });
    return result.raw;
  },

  async waitForDestination(ctx: VerbContext): Promise<unknown> {
    // Start the native observation before releasing the fixture's navigation
    // barrier; no timer guesses how long Chromium or the microVM needs.
    const pending = ctx.dispatch(exactWait(ctx, destination, navigationTimeoutMs));
    const release = await fetch(fixtureUrl(ctx, "/release"), { method: "POST" });
    if (!release.ok) throw new Error("The fixture navigation barrier could not be released");
    const outcome = await pending;
    if (classifyURLWait(outcome) !== "matched") throw new Error("URL navigation stopped");
    return outcome.raw;
  },

  async waitForPattern(ctx: VerbContext): Promise<unknown> {
    const fullUrl = fixtureUrl(ctx, destination);
    const action: WebWaitForURLAction = {
      executor: "web",
      kind: "waitForURL",
      payload: {
        url: null,
        // Origin and the entire destination are anchored; a wrong team/path or
        // an unrelated origin must not pass this public transported example.
        pattern: { source: `^${fullUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, flags: "" },
        timeoutMs: navigationTimeoutMs,
        label: "Observe the destination again",
      },
    };
    const outcome = await ctx.dispatch(action);
    if (classifyURLWait(outcome) !== "matched") throw new Error("URL pattern wait stopped");
    return outcome.raw;
  },

  async waitForAbsentDestination(ctx: VerbContext): Promise<unknown> {
    // This is an expected negative result, not a timing assertion: the page
    // never navigates, and 500ms keeps a real deadline proof inexpensive.
    const outcome = await ctx.dispatch(exactWait(ctx, "/absent", 500));
    if (classifyURLWait(outcome) !== "unmatched") throw new Error("URL nonmatch was not ordinary");
    return outcome.raw;
  },
};

const unmatched = "attest.web.url-unmatched";
const aborted = "attest.web.aborted";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Portable driver validation: only an explicit, consistent terminal result
 * can authorize another action. Display URLs may contain redaction markers. */
export function classifyURLWait(value: unknown): "matched" | "unmatched" | "stop" {
  if (!record(value) || !record(value.raw) || !Array.isArray(value.diagnostics)) return "stop";
  const raw = value.raw;
  if (
    Object.keys(raw).sort().join(",") !== "satisfied,url,waitedMs" ||
    typeof raw.satisfied !== "boolean" ||
    typeof raw.url !== "string" ||
    raw.url.length === 0 ||
    typeof raw.waitedMs !== "number" ||
    !Number.isFinite(raw.waitedMs) ||
    raw.waitedMs < 0
  )
    return "stop";
  const errors: string[] = [];
  for (const diagnostic of value.diagnostics) {
    if (
      !record(diagnostic) ||
      typeof diagnostic.code !== "string" ||
      !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(diagnostic.code) ||
      typeof diagnostic.message !== "string" ||
      diagnostic.message.length === 0 ||
      typeof diagnostic.severity !== "string" ||
      !["info", "warning", "error"].includes(diagnostic.severity)
    )
      return "stop";
    // A terminal code with the wrong severity is inconsistent, even if the
    // remaining fields claim success. No diagnostic prose is interpreted.
    if (
      (diagnostic.code === unmatched || diagnostic.code === aborted) &&
      diagnostic.severity !== "error"
    )
      return "stop";
    if (diagnostic.severity === "error") errors.push(diagnostic.code);
  }
  if (value.status === "completed" && raw.satisfied && errors.length === 0) return "matched";
  if (
    value.status === "timeout" &&
    !raw.satisfied &&
    errors.length === 1 &&
    errors[0] === unmatched
  )
    return "unmatched";
  return "stop";
}
