import { describe, expect, it } from "vitest";
import { computeCostUsd } from "../../src/events/pricing.js";
import type { LlmUsage } from "../../src/index.js";

function usage(over: Partial<LlmUsage>): LlmUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    inferenceTimeMs: 0,
    model: "anthropic/claude-sonnet-5",
    ...over,
  };
}

describe("computeCostUsd", () => {
  it("returnsNullNeverZeroForAModelTheTableDoesNotName", () => {
    // null keeps a missing entry observable; 0 would fold into the rollup as free.
    expect(computeCostUsd(usage({ model: "example/off-table", promptTokens: 1000 }))).toBeNull();
  });

  it("billsAnthropicCacheReadsBesideTheFullPromptCount: sibling semantics", () => {
    // Anthropic's promptTokens excludes cache reads, so both bill in full:
    // 100·$2/M + 4000·$0.20/M = $0.001.
    const cost = computeCostUsd(usage({ promptTokens: 100, cachedInputTokens: 4000 }));
    expect(cost).toBeCloseTo(0.001, 12);
  });

  it("subtractsCachedTokensFromThePromptCountForSubsetProviders", () => {
    // OpenAI's prompt count includes the cached tokens: 1000 prompt of which
    // 600 cached → 400·$1.25/M + 600·$0.125/M = $0.000575.
    const cost = computeCostUsd(
      usage({ model: "openai/gpt-5", promptTokens: 1000, cachedInputTokens: 600 }),
    );
    expect(cost).toBeCloseTo(0.000575, 12);
  });

  it("billsReasoningTokensAtTheOutputRate", () => {
    // 10 completion + 5 reasoning, both at sonnet-5's $10/M output rate.
    const cost = computeCostUsd(usage({ completionTokens: 10, reasoningTokens: 5 }));
    expect(cost).toBeCloseTo((15 * 10) / 1_000_000, 15);
  });

  it("pricesAnAllZeroRecordAsZeroNotNull: a cache hit is measured, and free", () => {
    expect(computeCostUsd(usage({}))).toBe(0);
  });
});
