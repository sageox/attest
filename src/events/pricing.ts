import type { LlmUsage } from "../contracts/runtime-envelope.js";

/**
 * Rates are a checked-in table, not a live fetch, so a report is reproducible.
 * USD per million tokens.
 *
 * Isomorphic: bundled into the dashboard SPA via the reducer, so no `node:*`
 * imports here.
 */
export interface ModelPricing {
  inputPerMillion: number;
  /** Cache-read input tokens. Cache writes are not priced: no producer reports
   *  a write count. */
  cachedInputPerMillion: number;
  /** Reasoning tokens bill at this rate too. */
  outputPerMillion: number;
}

/**
 * Keyed by the exact configured model id (provider-prefixed). Exact match only:
 * a prefix match would price an unknown model at a known model's rate.
 */
export const PRICING: Record<string, ModelPricing> = {
  // Rates checked on 2026-11-16 against each provider's pricing page.
  //
  // Anthropic: cache read is 0.1x input for the models listed here; newer
  // models use other multipliers, so do not derive the cached rate.
  "anthropic/claude-sonnet-5": {
    inputPerMillion: 2,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 10,
  },
  "anthropic/claude-sonnet-4-5": {
    inputPerMillion: 3,
    cachedInputPerMillion: 0.3,
    outputPerMillion: 15,
  },
  "anthropic/claude-haiku-4-5": {
    inputPerMillion: 1,
    cachedInputPerMillion: 0.1,
    outputPerMillion: 5,
  },
  // Retired on 2026-08-05; the rate is its last published one. Kept because
  // cost is derived each time a run's events are folded: without the entry, a
  // rebuilt report of an older run would drop this model's spend from its total.
  "anthropic/claude-opus-4-1": {
    inputPerMillion: 15,
    cachedInputPerMillion: 1.5,
    outputPerMillion: 75,
  },
  "openai/gpt-5": { inputPerMillion: 1.25, cachedInputPerMillion: 0.125, outputPerMillion: 10 },
  "google/gemini-3.1-flash-lite": {
    inputPerMillion: 0.25,
    cachedInputPerMillion: 0.025,
    outputPerMillion: 1.5,
  },
};

/**
 * How `cachedInputTokens` relates to `promptTokens`:
 *  - `sibling` (Anthropic): `promptTokens` excludes cache reads.
 *  - `subset` (OpenAI, Google): `promptTokens` includes cache reads.
 */
const CACHED_TOKEN_SEMANTICS: Record<string, "sibling" | "subset"> = {
  anthropic: "sibling",
  openai: "subset",
  google: "subset",
};

/**
 * Returns `null`, never 0, when the model or its provider's cached-token
 * semantics is unknown, so a missing table entry shows as "unpriced" instead
 * of free.
 */
export function computeCostUsd(usage: LlmUsage): number | null {
  const pricing = PRICING[usage.model];
  if (pricing === undefined) return null;
  const provider = usage.model.slice(0, usage.model.indexOf("/"));
  const semantics = CACHED_TOKEN_SEMANTICS[provider];
  if (semantics === undefined) return null;
  const uncachedInput =
    semantics === "sibling"
      ? usage.promptTokens
      : Math.max(0, usage.promptTokens - usage.cachedInputTokens);
  return (
    (uncachedInput * pricing.inputPerMillion +
      usage.cachedInputTokens * pricing.cachedInputPerMillion +
      (usage.completionTokens + usage.reasoningTokens) * pricing.outputPerMillion) /
    1_000_000
  );
}
