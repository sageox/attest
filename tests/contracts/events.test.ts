// An event's identity fields are path segments (ADR-007): evidence resolves at
// `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/<path>`. These
// cases hold the read side to the rule the producer enforces on write.

import { describe, expect, it } from "vitest";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  evidencePulledEventSchema,
  parseRunEvent,
  pulledEvidenceRefSchema,
  runEngineSchema,
  runStartedEventSchema,
} from "../../src/contracts/index.js";

const TS = "2026-08-24T00:00:00.000Z";

function sessionReady(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 2,
    ts: TS,
    kind: "session-ready",
    scenarioInstanceId: "features-shop-cart-keeps-i0",
    persona: "guest",
    sessionId: "sid_1",
    baseRelease: null,
    ...overrides,
  };
}

function evidencePulled(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 9,
    ts: TS,
    kind: "evidence-pulled",
    scenarioInstanceId: "features-shop-cart-keeps-i0",
    refs: [{ persona: "guest", path: "web/001-goto.png" }],
    ...overrides,
  };
}

const UNSAFE_SEGMENTS = ["..", ".", "a/b", "a\\b", "/etc", "", "file:///etc/passwd"];

describe("run event identity fields are path SEGMENTS, parsed as strictly as the writer guards them", () => {
  it("acceptsTheOrdinaryShapes: the anchor for the rejection cells below", () => {
    expect(parseRunEvent(sessionReady()).kind).toBe("session-ready");
    expect(parseRunEvent(evidencePulled()).kind).toBe("evidence-pulled");
    // Segment-shaped does not mean slug-shaped: a persona with a space or a dot
    // is one directory entry and stays legal.
    expect(parseRunEvent(sessionReady({ persona: "ops alice" })).kind).toBe("session-ready");
    expect(parseRunEvent(sessionReady({ persona: "ops.alice" })).kind).toBe("session-ready");
  });

  it("refusesAnUnsafePersonaOnSessionReady", () => {
    for (const persona of UNSAFE_SEGMENTS) {
      expect(() => parseRunEvent(sessionReady({ persona }))).toThrow();
    }
  });

  it("refusesAnUnsafeScenarioInstanceId: it is the evidence directory of the whole scenario", () => {
    for (const scenarioInstanceId of UNSAFE_SEGMENTS) {
      expect(() => parseRunEvent(sessionReady({ scenarioInstanceId }))).toThrow();
    }
  });

  it("refusesAnUnsafePersonaInsideAnEvidencePulledRef", () => {
    // `path` is already traversal-proof, so `persona` is the remaining hop:
    // `<runDir>/scenarios/<id>/../web/x.png` resolves outside the session sandbox.
    for (const persona of UNSAFE_SEGMENTS) {
      expect(() =>
        parseRunEvent(evidencePulled({ refs: [{ persona, path: "web/001-goto.png" }] })),
      ).toThrow();
    }
  });

  it("refusesAnUnsafeRunId: the run directory is a segment too", () => {
    for (const runId of UNSAFE_SEGMENTS) {
      expect(() =>
        parseRunEvent({
          seq: 1,
          ts: TS,
          kind: "run-started",
          runId,
          features: [],
          network: { allowHosts: [], enforced: true, unrestricted: false },
        }),
      ).toThrow();
    }
  });

  it("keepsRejectingATraversalRefPath: the leaf stays relative-path guarded", () => {
    expect(() =>
      parseRunEvent(evidencePulled({ refs: [{ persona: "guest", path: "../../escape.png" }] })),
    ).toThrow();
  });

  it("acceptsExactlyWhatTheReportsPulledEvidenceAccepts: one ref shape, not two", () => {
    // The reducer copies these refs verbatim into `ScenarioReport.pulledEvidence`,
    // so a ref the event admits and the report rejects fails the producer's own
    // report parse at the end of the run.
    for (const ref of [
      { persona: "guest", path: "web/001-goto.png" },
      { persona: "gu est", path: "web/001-goto.png" },
      { persona: "guest", path: "../../escape.png" },
      { persona: "guest", path: "/absolute.png" },
      { persona: "guest", path: "web/001-goto.png", extra: 1 },
      { persona: "guest" },
      { path: "web/001-goto.png" },
    ]) {
      expect(
        pulledEvidenceRefSchema.safeParse(ref).success,
        `${JSON.stringify(ref)}: the event and the report must agree`,
      ).toBe(evidencePulledEventSchema.safeParse(evidencePulled({ refs: [ref] })).success);
    }
  });
});

describe("run-started carries the report's engine block, optional on the event only (RunReport v4)", () => {
  const started = {
    seq: 1,
    ts: TS,
    kind: "run-started",
    runId: "run_engine",
    features: ["features/shop.feature"],
    network: { allowHosts: [], enforced: true, unrestricted: false },
  };
  const engine = {
    name: "@sageox/attest",
    version: "0.1.0",
    corpusHash: `sha256:${"a".repeat(64)}`,
    corpusRoot: "acceptance",
  };

  it("acceptsARunStartedWithoutAnEngineBlock: a pre-v4 journal still parses for the live view", () => {
    // Events carry no version gate, so a journal whose `run-started` has no engine
    // block keeps folding only if the field is optional here.
    expect(parseRunEvent(started)).not.toHaveProperty("engine");
    expect(parseRunEvent({ ...started, engine })).toHaveProperty("engine", engine);
  });

  it("acceptsExactlyWhatTheReportsEngineAccepts: one engine shape, not two", () => {
    // The reducer copies the event's block verbatim into the report, so the two
    // schemas must agree, as with pulled evidence above.
    for (const candidate of [
      engine,
      { ...engine, corpusHash: null, corpusRoot: null },
      { ...engine, corpusHash: null },
      { ...engine, corpusRoot: null },
      { ...engine, corpusRoot: "/abs" },
      { ...engine, corpusHash: "sha1:abc" },
      { ...engine, version: "unknown" },
      { ...engine, commit: "abc" },
      { name: "@sageox/attest", version: "0.1.0" },
    ]) {
      expect(
        runEngineSchema.safeParse(candidate).success,
        `${JSON.stringify(candidate)}: the event and the report must agree`,
      ).toBe(runStartedEventSchema.safeParse({ ...started, engine: candidate }).success);
    }
  });
});

// Without the findForbiddenKey pre-check, z.strictObject/z.record silently drop
// an own `__proto__` and the parse succeeds. Without the findJsonCycle pre-check,
// the lazy recursive JSON schema overflows the stack with a RangeError.
describe("parseRunEvent prototype-pollution and cycle guards (the journal/SSE trust boundary)", () => {
  it("rejectsAnOwnProtoKeyAtTheEventTopLevel", () => {
    // JSON.parse makes `__proto__` an enumerable own key.
    const polluted = JSON.parse(
      `{"seq":2,"ts":"${TS}","kind":"session-ready","scenarioInstanceId":"features-shop-cart-keeps-i0","persona":"guest","sessionId":"sid_1","baseRelease":null,"__proto__":{"polluted":true}}`,
    );
    expect(() => parseRunEvent(polluted)).toThrow(ForbiddenKeyError);
  });

  it("rejectsANestedOwnProtoKeyInsideGenericJsonSubtrees", () => {
    // A diagnostic's `detail` is a bare z.record, where strictObject would not
    // flag the key as unknown.
    const nested = JSON.parse(
      `{"seq":5,"ts":"${TS}","kind":"scenario-finished","scenarioInstanceId":"features-shop-cart-keeps-i0","outcome":"failed","sessionStatus":"failed","diagnostics":[{"severity":"error","code":"attest.runner.step-failed","message":"x","detail":{"__proto__":{"x":1},"a":2}}]}`,
    );
    expect(() => parseRunEvent(nested)).toThrow(ForbiddenKeyError);
  });

  it("rejectsACyclicEventWithAStructuredErrorNeverAStackOverflow", () => {
    // Journal bytes cannot encode a cycle; only an in-process producer can
    // hand one to the parse.
    const detail: Record<string, unknown> = { attempt: 1 };
    detail.loop = detail;
    const event = {
      seq: 5,
      ts: TS,
      kind: "scenario-finished",
      scenarioInstanceId: "features-shop-cart-keeps-i0",
      outcome: "failed",
      sessionStatus: "failed",
      diagnostics: [{ severity: "error", code: "attest.runner.step-failed", message: "x", detail }],
    };
    expect(() => parseRunEvent(event)).toThrow(JsonSerializationError);
    expect(() => parseRunEvent(event)).toThrow(/circular reference/);
  });

  it("rejectsACycleMaskedByAPrecedingNonCycleViolation", () => {
    // Depth-first, the Date comes before the cycle: a first-violation-only
    // guard reports the Date and skips the cycle.
    const cyclic: Record<string, unknown> = { a: new Date(0) };
    cyclic.b = cyclic;
    const event = {
      seq: 5,
      ts: TS,
      kind: "scenario-finished",
      scenarioInstanceId: "features-shop-cart-keeps-i0",
      outcome: "failed",
      sessionStatus: "failed",
      diagnostics: [
        { severity: "error", code: "attest.runner.step-failed", message: "x", detail: cyclic },
      ],
    };
    let caught: unknown;
    try {
      parseRunEvent(event);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(JsonSerializationError);
    expect((caught as JsonSerializationError).violation.reason).toBe("circular reference");
  });
});
