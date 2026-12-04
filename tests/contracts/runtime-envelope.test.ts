import { describe, expect, it } from "vitest";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  diagnosticSchema,
  parseRuntimeEnvelope,
  runtimeEnvelopeSchema,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

function validEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 1,
      status: "completed",
      data: { submitted: true },
      diagnostics: [],
      timing: { startedAt: "2026-07-21T10:00:00.000Z", durationMs: 1234 },
      ...overrides,
    }),
  );
}

describe("RuntimeEnvelope schema", () => {
  it("parses a completed envelope and keeps data as generic JSON", () => {
    const envelope = parseRuntimeEnvelope(validEnvelope());
    expect(envelope.status).toBe("completed");
    expect(envelope.data).toEqual({ submitted: true });
    expect(envelope.timing.durationMs).toBe(1234);
  });

  for (const status of ["completed", "failed", "timeout"] as const) {
    it(`accepts status "${status}"`, () => {
      expect(runtimeEnvelopeSchema.safeParse(validEnvelope({ status })).success).toBe(true);
    });
  }

  it("accepts arbitrary JSON data shapes without interpreting them", () => {
    // An HTTP 404 body is a normal completed envelope: assertions, not the
    // transport, decide pass/fail.
    const notFound = validEnvelope({ data: { httpStatus: 404, error: "not found" } });
    expect(runtimeEnvelopeSchema.safeParse(notFound).success).toBe(true);
    const scalar = validEnvelope({ data: "plain string result" });
    expect(runtimeEnvelopeSchema.safeParse(scalar).success).toBe(true);
    const empty = validEnvelope({ data: null });
    expect(runtimeEnvelopeSchema.safeParse(empty).success).toBe(true);
  });

  it("rejects statuses outside the contract (executor-level 'ok' is not transport status)", () => {
    expect(runtimeEnvelopeSchema.safeParse(validEnvelope({ status: "ok" })).success).toBe(false);
    expect(runtimeEnvelopeSchema.safeParse(validEnvelope({ status: "passed" })).success).toBe(
      false,
    );
  });

  it("rejects malformed timing", () => {
    const badStart = validEnvelope({ timing: { startedAt: "yesterday", durationMs: 1 } });
    expect(runtimeEnvelopeSchema.safeParse(badStart).success).toBe(false);
    const negative = validEnvelope({
      timing: { startedAt: "2026-07-21T10:00:00.000Z", durationMs: -1 },
    });
    expect(runtimeEnvelopeSchema.safeParse(negative).success).toBe(false);
  });

  it("rejects structured diagnostics that miss the contract shape", () => {
    const bad = validEnvelope({ diagnostics: [{ severity: "fatal", message: "boom" }] });
    expect(runtimeEnvelopeSchema.safeParse(bad).success).toBe(false);
    const good = validEnvelope({
      diagnostics: [
        { severity: "error", code: "attest.dispatch.unknown-executor", message: "no such id" },
      ],
    });
    expect(runtimeEnvelopeSchema.safeParse(good).success).toBe(true);
  });

  it("rejects diagnostic codes that are not grep-able dotted/kebab identifiers", () => {
    const malformed = [
      "Not A Code", // spaces + uppercase
      "ATTEST.Dispatch", // uppercase segments
      ".attest.dispatch", // leading dot
      "-attest", // leading dash
      "attest..dispatch", // empty segment
      "attest.dispatch.", // trailing separator
      "", // empty
    ];
    for (const code of malformed) {
      const bad = validEnvelope({
        diagnostics: [{ severity: "error", code, message: "boom" }],
      });
      expect(
        runtimeEnvelopeSchema.safeParse(bad).success,
        `code ${JSON.stringify(code)} must be rejected`,
      ).toBe(false);
      expect(diagnosticSchema.safeParse({ severity: "error", code, message: "boom" }).success).toBe(
        false,
      );
    }
  });

  it("rejects unknown envelope keys (strict shape)", () => {
    const extra = validEnvelope({ raw: { page: "handle" } });
    expect(runtimeEnvelopeSchema.safeParse(extra).success).toBe(false);
  });
});

describe("RuntimeEnvelope prototype-pollution guard at the trust boundary", () => {
  // jsonValueSchema is z.record-backed and silently drops an own `__proto__` key,
  // so without the sweep the parse succeeds with changed content.
  it("rejects an own __proto__ key inside generic-JSON data instead of dropping it", () => {
    const envelope = validEnvelope({ data: JSON.parse('{"__proto__":{"polluted":true},"ok":1}') });
    expect(() => parseRuntimeEnvelope(envelope)).toThrow(ForbiddenKeyError);
  });

  it("rejects an own __proto__ key inside a diagnostic detail instead of dropping it", () => {
    const envelope = validEnvelope({
      diagnostics: [
        JSON.parse(
          '{"severity":"error","code":"attest.dispatch.boom","message":"x","detail":{"__proto__":{"polluted":true},"a":2}}',
        ),
      ],
    });
    expect(() => parseRuntimeEnvelope(envelope)).toThrow(ForbiddenKeyError);
  });
});

describe("RuntimeEnvelope cycle guard at the trust boundary", () => {
  it("rejects cyclic generic-JSON data with a structured error, never a stack overflow", () => {
    const data: Record<string, unknown> = { ok: 1 };
    data.self = data;
    const envelope = validEnvelope();
    envelope.data = data;
    expect(() => parseRuntimeEnvelope(envelope)).toThrow(JsonSerializationError);
    expect(() => parseRuntimeEnvelope(envelope)).toThrow(/circular reference/);
  });

  it("rejects a cyclic diagnostic detail with a structured error, never a stack overflow", () => {
    const detail: Record<string, unknown> = { attempt: 1 };
    detail.loop = detail;
    const envelope = validEnvelope();
    envelope.diagnostics = [
      { severity: "error", code: "attest.dispatch.boom", message: "x", detail },
    ];
    expect(() => parseRuntimeEnvelope(envelope)).toThrow(JsonSerializationError);
  });
});

describe("RuntimeEnvelope version gate", () => {
  it("rejects an unsupported version, naming RuntimeEnvelope and both versions", () => {
    try {
      parseRuntimeEnvelope(validEnvelope({ version: 2 }));
      expect.unreachable("unsupported versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("RuntimeEnvelope");
      expect(diagnostic.supported).toBe(1);
      expect(diagnostic.received).toBe(2);
    }
  });
});

describe("RuntimeEnvelope LLM usage", () => {
  const USAGE = {
    promptTokens: 1_200,
    completionTokens: 80,
    reasoningTokens: 0,
    cachedInputTokens: 900,
    inferenceTimeMs: 3_412.5,
    model: "anthropic/claude-sonnet-5",
  };

  it("defaultsToAnEmptyBill: an envelope from a producer that reaches no model still parses", () => {
    expect(parseRuntimeEnvelope(validEnvelope()).llm).toEqual([]);
  });

  it("carriesPerCallRecordsInDispatchOrder", () => {
    const envelope = parseRuntimeEnvelope(
      validEnvelope({ llm: [USAGE, { ...USAGE, promptTokens: 3 }] }),
    );
    expect(envelope.llm.map((u) => u.promptTokens)).toEqual([1_200, 3]);
    expect(envelope.llm[0]).toEqual(USAGE);
  });

  it("acceptsCachedInputExceedingPromptTokens: the two are siblings under Anthropic", () => {
    // Providers disagree about containment: Anthropic's `input_tokens` excludes
    // cache reads, while OpenAI's `prompt_tokens` includes them. A `cached <=
    // prompt` refinement would reject a legitimate cache-warm Anthropic call.
    const cacheWarmAnthropic = { ...USAGE, promptTokens: 12, cachedInputTokens: 4_000 };
    expect(parseRuntimeEnvelope(validEnvelope({ llm: [cacheWarmAnthropic] })).llm[0]).toEqual(
      cacheWarmAnthropic,
    );
  });

  it("rejectsFractionalOrNegativeTokenCountsAndAnEmptyModel", () => {
    for (const bad of [
      { ...USAGE, promptTokens: 1.5 },
      { ...USAGE, completionTokens: -1 },
      { ...USAGE, inferenceTimeMs: -0.5 },
      { ...USAGE, model: "" },
    ]) {
      expect(runtimeEnvelopeSchema.safeParse(validEnvelope({ llm: [bad] })).success).toBe(false);
    }
  });

  it("rejectsAnUnknownUsageKey: cost is deliberately NOT on this record", () => {
    // Strict so that a producer inventing `costUsd` fails loudly: Attest cannot
    // compute a price.
    expect(
      runtimeEnvelopeSchema.safeParse(validEnvelope({ llm: [{ ...USAGE, costUsd: 0.02 }] }))
        .success,
    ).toBe(false);
  });
});
