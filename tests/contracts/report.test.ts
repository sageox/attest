import { describe, expect, it } from "vitest";
import {
  JsonSerializationError,
  ZERO_LLM_ROLLUP,
  flattenScenarioOperations,
  runEngineSchema,
  runReportSchema,
  scenarioReportSchema,
} from "../../src/contracts/index.js";
import {
  ContractVersionError,
  RUN_REPORT_VERSION,
  SCENARIO_REPORT_VERSION,
  parseRunReport,
  parseScenarioReport,
} from "../../src/index.js";

function validOperation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    call: { surface: "web", module: "registration", verb: "submit" },
    status: "passed",
    durationMs: 850,
    diagnostics: [],
    evidence: [{ kind: "screenshot", path: "steps/0/after.png", label: "after submit" }],
    checks: [
      {
        check: "registration form submitted",
        expr: ".data.submitted == true",
        outcome: "passed",
        actual: null,
      },
    ],
    ...overrides,
  };
}

function validStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stepText: "a new visitor registers an account",
    phase: "when",
    persona: "visitor",
    source: { l2File: "business-actions/register.md", kind: "action" },
    status: "passed",
    startedAt: "2026-08-24T00:00:00.000Z",
    durationMs: 900,
    operations: [validOperation()],
    ...overrides,
  };
}

function validReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: SCENARIO_REPORT_VERSION,
      scenario: "New visitor registers an account",
      rule: null,
      outcome: "passed",
      sessionStatus: "completed",
      startedAt: "2026-08-24T00:00:00.000Z",
      durationMs: 1000,
      sessions: [{ persona: "visitor", sessionId: "sid_1", baseRelease: "bf19b33dffcf67c8" }],
      steps: [validStep()],
      pulledEvidence: [{ persona: "visitor", path: "steps/0/after.png" }],
      diagnostics: [],
      llm: ZERO_LLM_ROLLUP,
      ...overrides,
    }),
  );
}

function firstStep(report: Record<string, unknown>): Record<string, unknown> {
  const step = (report.steps as Record<string, unknown>[]).at(0);
  if (!step) throw new Error("fixture has no steps");
  return step;
}

function firstOperation(report: Record<string, unknown>): Record<string, unknown> {
  const op = (firstStep(report).operations as Record<string, unknown>[]).at(0);
  if (!op) throw new Error("fixture has no operations");
  return op;
}

describe("ScenarioReport v2 schema", () => {
  it("parses a full grouped report: Gherkin steps wrap operations with evidence + checks", () => {
    const report = parseScenarioReport(validReport());
    expect(report.outcome).toBe("passed");
    expect(report.rule).toBeNull();
    expect(report.sessions[0]).toEqual({
      persona: "visitor",
      sessionId: "sid_1",
      baseRelease: "bf19b33dffcf67c8",
    });
    const step = report.steps[0];
    expect(step?.phase).toBe("when");
    expect(step?.source).toEqual({ l2File: "business-actions/register.md", kind: "action" });
    expect(step?.operations[0]?.status).toBe("passed");
    expect(step?.operations[0]?.evidence[0]).toEqual({
      kind: "screenshot",
      path: "steps/0/after.png",
      label: "after submit",
    });
    expect(step?.operations[0]?.checks[0]?.outcome).toBe("passed");
    expect(report.llm).toEqual(ZERO_LLM_ROLLUP);
  });

  it("flattenScenarioOperationsDerivesTheV1FlatView (R1): concatenation across steps, in order", () => {
    const report = parseScenarioReport(
      validReport({
        steps: [
          validStep({ operations: [validOperation(), validOperation({ status: "failed" })] }),
          validStep({
            stepText: "the account exists",
            phase: "then",
            status: "skipped",
            operations: [validOperation({ status: "skipped", checks: [], evidence: [] })],
          }),
        ],
      }),
    );
    const flat = flattenScenarioOperations(report);
    expect(flat.map((o) => o.status)).toEqual(["passed", "failed", "skipped"]);
  });

  it("keeps caller-asserted outcome independent of session lifecycle (ADR-003)", () => {
    const cleanButFailed = validReport({ outcome: "failed", sessionStatus: "completed" });
    expect(scenarioReportSchema.safeParse(cleanButFailed).success).toBe(true);
    const unknownVerdict = validReport({ outcome: "unknown", sessionStatus: "timeout" });
    expect(scenarioReportSchema.safeParse(unknownVerdict).success).toBe(true);
  });

  it("rejects outcomes outside the caller-asserted verdict set", () => {
    expect(scenarioReportSchema.safeParse(validReport({ outcome: "errored" })).success).toBe(false);
    expect(scenarioReportSchema.safeParse(validReport({ outcome: "completed" })).success).toBe(
      false,
    );
  });

  it("rejects malformed evidence refs and operation statuses", () => {
    const badEvidence = validReport();
    firstOperation(badEvidence).evidence = [{ kind: "Screen Shot!", path: "x.png" }];
    expect(scenarioReportSchema.safeParse(badEvidence).success).toBe(false);

    const badStatus = validReport();
    firstOperation(badStatus).status = "ok";
    expect(scenarioReportSchema.safeParse(badStatus).success).toBe(false);
  });

  it("rejects an evidence ref whose path is absolute or escapes the evidence root", () => {
    for (const bad of ["/etc/passwd", "../../secrets.png", "steps/../../out.png"]) {
      const badPath = validReport();
      firstOperation(badPath).evidence = [{ kind: "screenshot", path: bad }];
      expect(scenarioReportSchema.safeParse(badPath).success).toBe(false);
    }
  });

  it("rejects a passed check carrying an actual (R2: actual rides failures only)", () => {
    const leaky = validReport();
    firstOperation(leaky).checks = [
      {
        check: "registration form submitted",
        expr: ".data.submitted == true",
        outcome: "passed",
        actual: true,
      },
    ];
    expect(scenarioReportSchema.safeParse(leaky).success).toBe(false);
  });

  it("acceptsTheImplicitCompletionCheckShape: expr null with a failure actual", () => {
    const implicit = validReport();
    firstOperation(implicit).status = "failed";
    firstOperation(implicit).checks = [
      { check: "verb completed", expr: null, outcome: "failed", actual: "timeout" },
    ];
    const parsed = parseScenarioReport(implicit);
    expect(parsed.steps[0]?.operations[0]?.checks[0]?.expr).toBeNull();
    expect(parsed.steps[0]?.operations[0]?.checks[0]?.actual).toBe("timeout");
  });

  it("statesLandedEvidenceExplicitly: pulledEvidence is refused when unsafe, empty-never-absent otherwise", () => {
    const parsed = parseScenarioReport(validReport({ pulledEvidence: [] }));
    expect(parsed.pulledEvidence).toEqual([]);
    for (const bad of [
      { persona: "..", path: "web/001.png" },
      { persona: "guest", path: "../../escape.png" },
      { persona: "guest", path: "/etc/passwd" },
    ]) {
      expect(scenarioReportSchema.safeParse(validReport({ pulledEvidence: [bad] })).success).toBe(
        false,
      );
    }
  });

  it("rejectsAnLlmRollupWhoseCallCountsAreNotNested", () => {
    // The dashboard's cache-hit figure is `meteredCallCount - llmCallCount`, so a
    // rollup that inverts the subset relation renders a negative number.
    const nested = { ...ZERO_LLM_ROLLUP, verbCallCount: 5, meteredCallCount: 3, llmCallCount: 2 };
    expect(scenarioReportSchema.safeParse(validReport({ llm: nested })).success).toBe(true);
    expect(scenarioReportSchema.safeParse(validReport({ llm: ZERO_LLM_ROLLUP })).success).toBe(
      true,
    );
    // Equality at every level is a subset too.
    expect(
      scenarioReportSchema.safeParse(
        validReport({
          llm: { ...ZERO_LLM_ROLLUP, verbCallCount: 4, meteredCallCount: 4, llmCallCount: 4 },
        }),
      ).success,
    ).toBe(true);

    for (const bad of [
      // More model calls than the meter watched.
      { ...ZERO_LLM_ROLLUP, verbCallCount: 5, meteredCallCount: 2, llmCallCount: 3 },
      // More metered calls than LLM-capable calls were made at all.
      { ...ZERO_LLM_ROLLUP, verbCallCount: 1, meteredCallCount: 2, llmCallCount: 1 },
    ]) {
      expect(
        scenarioReportSchema.safeParse(validReport({ llm: bad })).success,
        `${JSON.stringify(bad)} breaks the documented subset relation`,
      ).toBe(false);
    }
  });

  it("requiresTheNewIdentityFields: rule/sessions/startedAt/durationMs/llm/pulledEvidence are not optional", () => {
    for (const dropped of [
      "rule",
      "sessions",
      "startedAt",
      "durationMs",
      "llm",
      "pulledEvidence",
    ] as const) {
      const { [dropped]: _gone, ...rest } = validReport();
      expect(
        scenarioReportSchema.safeParse(rest).success,
        `a report without ${dropped} must be rejected`,
      ).toBe(false);
    }
  });

  it("rejects a v1-style flat steps array: grouped GherkinStep[] replaced it (R1)", () => {
    const flat = validReport({ steps: [validOperation()] });
    expect(scenarioReportSchema.safeParse(flat).success).toBe(false);
  });

  it("rejects unknown keys (strict shape)", () => {
    const extra = validReport({ rawSessionLog: "..." });
    expect(scenarioReportSchema.safeParse(extra).success).toBe(false);
  });
});

describe("ScenarioReport cycle guard at the trust boundary", () => {
  it("rejects a cyclic diagnostic detail with a structured error, never a stack overflow", () => {
    const detail: Record<string, unknown> = { attempt: 1 };
    detail.loop = detail;
    const report = validReport();
    report.diagnostics = [
      { severity: "error", code: "attest.runner.step-failed", message: "x", detail },
    ];
    expect(() => parseScenarioReport(report)).toThrow(JsonSerializationError);
    expect(() => parseScenarioReport(report)).toThrow(/circular reference/);
  });
});

describe("ScenarioReport version gate", () => {
  it("rejects an unsupported future version, naming ScenarioReport and both versions", () => {
    try {
      parseScenarioReport(validReport({ version: 4 }));
      expect.unreachable("unsupported versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("ScenarioReport");
      expect(diagnostic.supported).toBe(SCENARIO_REPORT_VERSION);
      expect(diagnostic.received).toBe(4);
    }
  });

  it("refusesAV1ScenarioReportWithAClearVersionError: pre-1.0 readers and writers ship together", () => {
    // A real v1 document: the refusal must be the version gate's message, not
    // a shape error.
    const v1 = {
      version: 1,
      scenario: "New visitor registers an account",
      outcome: "passed",
      sessionStatus: "completed",
      steps: [
        {
          call: { surface: "web", module: "registration", verb: "submit" },
          status: "passed",
          durationMs: 850,
          diagnostics: [],
          evidence: [],
        },
      ],
      diagnostics: [],
    };
    try {
      parseScenarioReport(v1);
      expect.unreachable("a v1 ScenarioReport must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("ScenarioReport");
      expect(diagnostic.supported).toBe(SCENARIO_REPORT_VERSION);
      expect(diagnostic.received).toBe(1);
      expect(diagnostic.message).toContain("version 1");
    }
  });
});

const ENGINE = {
  name: "@sageox/attest",
  version: "0.1.0",
  corpusHash: `sha256:${"b".repeat(64)}`,
  corpusRoot: "acceptance",
};

function validRunReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: RUN_REPORT_VERSION,
      runId: "run_x1",
      engine: ENGINE,
      createdAt: "2026-08-24T00:00:00.000Z",
      durationMs: 1200,
      finalizeStatus: "passed",
      scenarios: [
        {
          scenarioInstanceId: "features-shop-checkout-pays-i0",
          feature: "features/shop/checkout.feature",
          report: validReport(),
        },
      ],
      network: { allowHosts: [], enforced: true, unrestricted: false },
      browser: { mode: "real" },
      diagnostics: [],
      llmTotals: ZERO_LLM_ROLLUP,
      ...overrides,
    }),
  );
}

describe("report identity fields that readers join into a path are SEGMENTS", () => {
  // The leaf `path` is traversal-guarded; these three are the hops above it in
  // `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/<path>`.
  const UNSAFE = ["..", "a/b", "/etc"];

  it("refusesAnUnsafeStepOrSessionPersona", () => {
    for (const persona of UNSAFE) {
      expect(
        scenarioReportSchema.safeParse(validReport({ steps: [validStep({ persona })] })).success,
      ).toBe(false);
      expect(
        scenarioReportSchema.safeParse(
          validReport({ sessions: [{ persona, sessionId: "sid_1", baseRelease: null }] }),
        ).success,
      ).toBe(false);
    }
  });

  it("refusesAnUnsafeScenarioInstanceIdOrRunId", () => {
    for (const bad of UNSAFE) {
      expect(
        runReportSchema.safeParse(
          validRunReport({
            scenarios: [
              {
                scenarioInstanceId: bad,
                feature: "features/shop/checkout.feature",
                report: validReport(),
              },
            ],
          }),
        ).success,
      ).toBe(false);
      expect(runReportSchema.safeParse(validRunReport({ runId: bad })).success).toBe(false);
    }
  });
});

describe("RunReport v4 engine block: provenance is stated, never guessed", () => {
  it("requiresTheEngineBlock: a v4 document without it is refused, not tolerated", () => {
    const { engine: _dropped, ...report } = validRunReport();
    expect(runReportSchema.safeParse(report).success).toBe(false);
    expect(parseRunReport(validRunReport()).engine).toEqual(ENGINE);
  });

  it("engineCorpusNullsAreStatedNeverAbsent: both corpus fields must be present, null allowed", () => {
    // Both null is the legal "no corpus" statement; dropping either key is not.
    expect(
      parseRunReport(validRunReport({ engine: { ...ENGINE, corpusHash: null, corpusRoot: null } }))
        .engine,
    ).toEqual({ ...ENGINE, corpusHash: null, corpusRoot: null });
    // Gate off and never compiled: a root, but no committed manifest to name.
    expect(
      parseRunReport(validRunReport({ engine: { ...ENGINE, corpusHash: null } })).engine.corpusHash,
    ).toBeNull();
    const { corpusHash: _noHash, ...withoutHash } = ENGINE;
    const { corpusRoot: _noRoot, ...withoutRoot } = ENGINE;
    expect(runReportSchema.safeParse(validRunReport({ engine: withoutHash })).success).toBe(false);
    expect(runReportSchema.safeParse(validRunReport({ engine: withoutRoot })).success).toBe(false);
  });

  it("refusesAnAbsoluteOrEscapingCorpusRoot: the root is a project-relative POSIX path", () => {
    for (const corpusRoot of ["/abs", "../x", "file:///x"]) {
      expect(
        runReportSchema.safeParse(validRunReport({ engine: { ...ENGINE, corpusRoot } })).success,
        corpusRoot,
      ).toBe(false);
    }
    expect(
      parseRunReport(validRunReport({ engine: { ...ENGINE, corpusRoot: "tests/acceptance" } }))
        .engine.corpusRoot,
    ).toBe("tests/acceptance");
  });

  it("refusesANonSha256CorpusHash: the hash is the manifest's own content-hash form", () => {
    for (const corpusHash of ["abc", "sha1:deadbeef", `sha256:${"B".repeat(64)}`, ""]) {
      expect(
        runReportSchema.safeParse(validRunReport({ engine: { ...ENGINE, corpusHash } })).success,
        corpusHash,
      ).toBe(false);
    }
  });

  it("refusesAHashWithoutARoot: a corpus identity must name where it was compiled", () => {
    const result = runEngineSchema.safeParse({ ...ENGINE, corpusRoot: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join("."))).toContain("corpusRoot");
  });

  it("refusesANonSemverEngineVersion: `unknown` never becomes a stamped version", () => {
    // The dashboard footer's version read degrades to "unknown"; the
    // provenance stamp must not.
    for (const version of ["unknown", "", "0.1", "v0.1.0"]) {
      expect(runEngineSchema.safeParse({ ...ENGINE, version }).success, version).toBe(false);
    }
    // A pre-release is semver; the golden fixtures pin this token.
    expect(runEngineSchema.safeParse({ ...ENGINE, version: "0.0.0-golden" }).success).toBe(true);
    expect(runEngineSchema.safeParse({ ...ENGINE, version: "1.2.3+build.7" }).success).toBe(true);
  });

  it("refusesUnknownKeysInsideEngine: publisher facts do not belong here", () => {
    expect(
      runReportSchema.safeParse(validRunReport({ engine: { ...ENGINE, commit: "abc" } })).success,
    ).toBe(false);
  });
});

describe("RunReport v3", () => {
  it("parsesAndCarriesTheV2BrowserBlockForwardByteCompatible (9e)", () => {
    expect(parseRunReport(validRunReport()).browser).toEqual({ mode: "real" });
    expect(parseRunReport(validRunReport({ browser: { mode: "simulated" } })).browser).toEqual({
      mode: "simulated",
    });
  });

  it("acceptsAReportWithNoBrowserField: a subprocess-only run claims no mode", () => {
    const { browser: _dropped, ...report } = validRunReport();
    expect(parseRunReport(report).browser).toBeUndefined();
  });

  it("rejectsModesOutsideTheEnumAndUnknownKeysInsideBrowser", () => {
    expect(runReportSchema.safeParse(validRunReport({ browser: { mode: "dry" } })).success).toBe(
      false,
    );
    expect(
      runReportSchema.safeParse(validRunReport({ browser: { mode: "real", version: 140 } }))
        .success,
    ).toBe(false);
  });

  it("requiresLlmTotals: zeros are stated, never absent", () => {
    const { llmTotals: _dropped, ...report } = validRunReport();
    expect(runReportSchema.safeParse(report).success).toBe(false);
    expect(parseRunReport(validRunReport()).llmTotals).toEqual(ZERO_LLM_ROLLUP);
  });

  it("requiresRunLevelDiagnostics: a run-machinery fault has a stated home, empty-never-absent", () => {
    // Required so that "no machinery fault" is a stated fact (ADR-007 journal
    // degradation).
    const { diagnostics: _dropped, ...report } = validRunReport();
    expect(runReportSchema.safeParse(report).success).toBe(false);
    expect(parseRunReport(validRunReport()).diagnostics).toEqual([]);
    const withFault = parseRunReport(
      validRunReport({
        diagnostics: [
          {
            severity: "warning",
            code: "attest.runner.journal-write-failed",
            message: "event journal append failed at seq 7 (step-finished): ENOSPC",
          },
        ],
      }),
    );
    expect(withFault.diagnostics[0]?.code).toBe("attest.runner.journal-write-failed");
  });

  it("preservesTheAllowAllHonestyTriple: an allow-all run is distinguishable from deny-all", () => {
    // Both postures read `allowHosts: []`; `unrestricted` is the only thing
    // telling them apart.
    expect(
      parseRunReport(
        validRunReport({ network: { allowHosts: [], enforced: true, unrestricted: true } }),
      ).network,
    ).toEqual({ allowHosts: [], enforced: true, unrestricted: true });
  });

  it("acceptsTheRestrictedPosture: a declared list under an enforcing backend", () => {
    // Guards against an inverted refinement, which would break every restricted
    // run while the rejection tests stayed green.
    expect(
      parseRunReport(
        validRunReport({
          network: { allowHosts: ["api.example.com"], enforced: true, unrestricted: false },
        }),
      ).network,
    ).toEqual({ allowHosts: ["api.example.com"], enforced: true, unrestricted: false });
  });

  it("rejectsAReportClaimingBothPostures: a restricted list under unrestricted egress", () => {
    expect(
      runReportSchema.safeParse(
        validRunReport({
          network: { allowHosts: ["api.example.com"], enforced: true, unrestricted: true },
        }),
      ).success,
    ).toBe(false);
  });

  it("rejectsANetworkRecordWithoutUnrestricted: the pre-T6 shape does not half-parse", () => {
    expect(
      runReportSchema.safeParse(validRunReport({ network: { allowHosts: [], enforced: true } }))
        .success,
    ).toBe(false);
  });

  it("rejectsAReportWithNoNetworkField: the posture is stamped on every run", () => {
    const { network: _dropped, ...report } = validRunReport();
    expect(runReportSchema.safeParse(report).success).toBe(false);
  });

  it("rejectsUnrestrictedWithoutEnforced: allow-all is a grant, never an accident", () => {
    expect(
      runReportSchema.safeParse(
        validRunReport({ network: { allowHosts: [], enforced: false, unrestricted: true } }),
      ).success,
    ).toBe(false);
  });

  it("rejectsADeclaredListUnderEnforcedFalse: enforced false always pairs with an empty list", () => {
    expect(
      runReportSchema.safeParse(
        validRunReport({
          network: { allowHosts: ["api.example.com"], enforced: false, unrestricted: false },
        }),
      ).success,
    ).toBe(false);
  });

  it("rejectsAV1AV2AndAV3RunReportLoudly (9b): earlier versions get the clear version error, not a crash", () => {
    // Realistic earlier payloads, not just a flipped literal: each must fail at
    // the version gate before strict shape validation buries it in field errors.
    const v1ScenarioReport = {
      version: 1,
      scenario: "Guest pays",
      outcome: "passed",
      sessionStatus: "completed",
      steps: [
        {
          call: { surface: "web", module: "checkout", verb: "pay" },
          status: "passed",
          durationMs: 10,
          diagnostics: [],
          evidence: [],
        },
      ],
      diagnostics: [],
    };
    const v1 = {
      version: 1,
      runId: "run_v1",
      createdAt: "2026-08-01T00:00:00.000Z",
      durationMs: 10,
      finalizeStatus: "passed",
      scenarios: [
        {
          scenarioInstanceId: "features-shop-checkout-pays-i0",
          feature: "features/shop/checkout.feature",
          report: v1ScenarioReport,
        },
      ],
      network: { allowHosts: [], enforced: false },
    };
    const v2 = {
      ...v1,
      version: 2,
      network: { allowHosts: [], enforced: false, unrestricted: false },
      browser: { mode: "simulated" },
    };
    const { engine: _engine, ...v3 } = validRunReport({ version: 3 });
    for (const [payload, expected] of [
      [v1, 1],
      [v2, 2],
      [v3, 3],
    ] as const) {
      try {
        parseRunReport(payload);
        expect.unreachable(`a v${expected} RunReport must be rejected`);
      } catch (err) {
        expect(err).toBeInstanceOf(ContractVersionError);
        const { diagnostic } = err as ContractVersionError;
        expect(diagnostic.component).toBe("RunReport");
        expect(diagnostic.supported).toBe(RUN_REPORT_VERSION);
        expect(diagnostic.received).toBe(expected);
        expect(diagnostic.message).toContain(`version ${RUN_REPORT_VERSION}`);
        expect(diagnostic.message).toContain(`version ${expected}`);
      }
    }
  });
});
