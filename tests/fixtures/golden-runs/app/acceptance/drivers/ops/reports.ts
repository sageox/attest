import type { VerbContext } from "../../../../../../../src/index.js";

// Sleeps past the per-invocation budget the generator sets for this run. It
// still settles quickly enough to drain: a verb that never returned would
// invalidate the session and tear it down.

/** Long enough that the invocation timer (set by the generator, ~20× smaller)
 *  always wins; short enough that the drain hold costs the run nothing. */
const NEVER_ANSWERS_MS = 400;

export const verbs = {
  async fetch(_ctx: VerbContext): Promise<{ rows: number }> {
    await new Promise((resolve) => setTimeout(resolve, NEVER_ANSWERS_MS));
    return { rows: 0 };
  },
};

export const verbsMeta = {
  fetch: { title: "Fetch the nightly report" },
};
