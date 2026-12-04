import { describe, expect, it } from "vitest";
import {
  JsonSerializationError,
  parseCorpusSnapshot,
  parseProjectBundleManifest,
  parseRunPlanV1,
  parseRunSpecV2,
  parseRuntimeEnvelope,
  parseSelectionManifest,
  projectBundleManifestSchema,
  runSpecV2Schema,
} from "../../src/contracts/index.js";
import { ContractVersionError, parseRunReport, parseScenarioReport } from "../../src/index.js";

// Editing these tests changes doctrine: each `it` is the canonical statement
// of one contract invariant. Every assertion goes through the public package
// exports only.

// Built via JSON round-trip so every test sees what a reader on the far side
// of the wire sees.

function validRunSpec(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 2,
      source: { kind: "action", id: "register-account" },
      operations: [
        {
          call: { surface: "web", module: "registration", verb: "submit" },
          body: { name: "$NAME", email: "$EMAIL", password: "$PASSWORD" },
          assert: [{ expr: ".data.submitted == true", check: "registration form submitted" }],
        },
      ],
    }),
  );
}

function validManifest(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 1,
      runtimeEntry: "./.attest/generated/runtime-entry.mjs",
      drivers: [
        {
          surface: "web",
          module: "registration",
          specifier: "./tests/acceptance/drivers/web/registration.ts",
        },
      ],
      executors: [
        {
          id: "tui",
          runtime: {
            module: "./tests/acceptance/attest/tui-executor.ts",
            exportName: "createTuiExecutor",
          },
          config: { command: "fixture-cli" },
          evidence: { after: ["terminal-screen"] },
        },
      ],
      acceptanceRoot: "tests/acceptance",
      envAllowlist: ["FIXTURE_API_KEY"],
      networkAllowlist: ["app.example.com"],
    }),
  );
}

describe("doctrine: literal verb addresses", () => {
  it("literalVerbAddressesOnly: call addresses accept only literal ids", () => {
    const spec = parseRunSpecV2(validRunSpec());
    expect(spec.operations[0]?.call).toEqual({
      surface: "web",
      module: "registration",
      verb: "submit",
    });
    // Substitution stays legal in operation data; the invariant bounds routing
    // only.
    expect(spec.operations[0]?.body?.name).toBe("$NAME");
  });

  it("dynamicAddressRejection: every placeholder syntax in surface/module/verb is rejected with the address diagnostic", () => {
    // The three placeholder grammars a RunSpec could carry into a routing slot.
    const placeholders = ["$IMPORT_VERB", "{{verb}}", "${verb}"];
    for (const field of ["surface", "module", "verb"] as const) {
      for (const placeholder of placeholders) {
        const spec = validRunSpec();
        const op = (spec.operations as Record<string, unknown>[])[0] as Record<string, unknown>;
        (op.call as Record<string, string>)[field] = placeholder;

        const result = runSpecV2Schema.safeParse(spec);
        expect(
          result.success,
          `${JSON.stringify(placeholder)} in call.${field} must be rejected`,
        ).toBe(false);
        if (result.success) continue;

        const issue = result.error.issues.find(
          (i) => i.path.join(".") === `operations.0.call.${field}`,
        );
        // Asserts the address diagnostic specifically; a generic rejection is not
        // enough.
        expect(issue, `an address issue must be raised for call.${field}`).toBeDefined();
        expect(issue?.message).toContain("placeholders");
        expect(issue?.message).toContain("rejected");
      }
    }
  });
});

describe("doctrine: JSON-only manifests", () => {
  it("jsonOnlyManifests: ProjectBundleManifest rejects non-JSON content and round-trips losslessly", () => {
    const withFn = validManifest();
    const executor = (withFn.executors as Record<string, unknown>[])[0] as Record<string, unknown>;
    (executor.config as Record<string, unknown>).onReady = () => {};
    let caught: unknown;
    try {
      parseProjectBundleManifest(withFn);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JsonSerializationError);
    expect((caught as JsonSerializationError).violation.reason).toBe("function");
    expect((caught as JsonSerializationError).violation.path).toBe("$.executors[0].config.onReady");

    const input = validManifest();
    const parsed = parseProjectBundleManifest(input);
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(input);
  });
});

describe("doctrine: versioned trust boundaries", () => {
  it("versionedTrustBoundaries: every versioned schema rejects an unsupported version naming the component", () => {
    // The rejection must name that component, never just "schema".
    const cases: Array<{
      component: string;
      supported: number;
      bad: number;
      parse: (input: unknown) => unknown;
      valid: () => Record<string, unknown>;
    }> = [
      { component: "RunSpec", supported: 2, bad: 99, parse: parseRunSpecV2, valid: validRunSpec },
      {
        component: "RunPlan",
        supported: 1,
        bad: 99,
        parse: parseRunPlanV1,
        valid: () => ({
          version: 1,
          planId: "register-account-happy-path",
          scenario: "New visitor registers an account",
          spec: { specVersion: 2, source: { kind: "action", id: "register-account" } },
          steps: [{ call: { surface: "web", module: "registration", verb: "submit" } }],
        }),
      },
      {
        component: "RuntimeEnvelope",
        supported: 1,
        bad: 99,
        parse: parseRuntimeEnvelope,
        valid: () => ({
          version: 1,
          status: "completed",
          data: { submitted: true },
          diagnostics: [],
          timing: { startedAt: "2026-07-21T10:00:00.000Z", durationMs: 12 },
        }),
      },
      {
        component: "ProjectBundleManifest",
        supported: 1,
        bad: 99,
        parse: parseProjectBundleManifest,
        valid: validManifest,
      },
      {
        component: "selectionManifest",
        supported: 1,
        bad: 99,
        parse: parseSelectionManifest,
        valid: () => {
          const hash = `sha256:${"a".repeat(64)}`;
          return {
            version: 1,
            compilerVersion: "0.1.0",
            runSpecVersion: 2,
            matcherPolicy: { ambiguity: "fail" },
            excludedTags: ["@pending"],
            phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
            corpusGlobs: ["features/**/*.feature"],
            inputs: [{ path: "features/registration.feature", hash }],
            personaCorpus: { path: "personas.md", hash },
            driverRegistrySignature: hash,
            appConfigHash: hash,
          };
        },
      },
      {
        component: "ScenarioReport",
        supported: 2,
        bad: 99,
        parse: parseScenarioReport,
        valid: validScenarioReport,
      },
      {
        component: "CorpusSnapshot",
        supported: 1,
        bad: 99,
        parse: parseCorpusSnapshot,
        valid: () => ({
          version: 1,
          runId: "run_doctrine",
          corpusHash: null,
          compiler: {
            compilerVersion: "1",
            artifactSchemaVersion: 1,
            excludedTags: ["@pending"],
            featuresDir: "features",
            compiledRoot: "compiled",
          },
          selection: { features: [], tags: [], scenarios: [] },
          features: [],
          diagnostics: [],
        }),
      },
      {
        component: "RunReport",
        supported: 4,
        bad: 99,
        parse: parseRunReport,
        valid: () => ({
          version: 4,
          runId: "run_doctrine",
          engine: {
            name: "@sageox/attest",
            version: "0.1.0",
            corpusHash: `sha256:${"c".repeat(64)}`,
            corpusRoot: "acceptance",
          },
          createdAt: "2026-08-24T00:00:00.000Z",
          durationMs: 10,
          finalizeStatus: "passed",
          scenarios: [
            {
              scenarioInstanceId: "features-registration-i0",
              feature: "features/registration.feature",
              report: validScenarioReport(),
            },
          ],
          network: { allowHosts: [], enforced: false, unrestricted: false },
          diagnostics: [],
          llmTotals: {
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            cachedInputTokens: 0,
            inferenceTimeMs: 0,
            costUsd: 0,
            verbCallCount: 0,
            meteredCallCount: 0,
            llmCallCount: 0,
          },
        }),
      },
    ];
    // Hoisted so the RunReport row wraps the SAME scenario document, not a
    // second copy that can drift.
    function validScenarioReport(): Record<string, unknown> {
      return {
        version: 2,
        scenario: "New visitor registers an account",
        rule: null,
        outcome: "passed",
        sessionStatus: "completed",
        startedAt: "2026-08-24T00:00:00.000Z",
        durationMs: 10,
        sessions: [{ persona: "visitor", sessionId: "sid_1", baseRelease: null }],
        steps: [
          {
            stepText: "a new visitor registers an account",
            phase: "when",
            persona: "visitor",
            source: { l2File: "business-actions/register.md", kind: "action" },
            status: "passed",
            startedAt: "2026-08-24T00:00:00.000Z",
            durationMs: 10,
            operations: [
              {
                call: { surface: "web", module: "registration", verb: "submit" },
                status: "passed",
                durationMs: 10,
                diagnostics: [],
                evidence: [],
                checks: [{ check: "verb completed", expr: null, outcome: "passed", actual: null }],
              },
            ],
          },
        ],
        pulledEvidence: [],
        diagnostics: [],
        llm: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
          costUsd: 0,
          verbCallCount: 0,
          meteredCallCount: 0,
          llmCallCount: 0,
        },
      };
    }

    for (const { component, supported, bad, parse, valid } of cases) {
      // The valid fixture must parse, so the version mutation alone triggers the
      // rejection.
      expect(() => parse(valid()), `${component} valid fixture must parse`).not.toThrow();

      let caught: unknown;
      try {
        parse({ ...valid(), version: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught, `${component} must reject version ${bad}`).toBeInstanceOf(
        ContractVersionError,
      );
      const { diagnostic } = caught as ContractVersionError;
      expect(diagnostic.component).toBe(component);
      expect(diagnostic.supported).toBe(supported);
      expect(diagnostic.received).toBe(bad);
      expect(diagnostic.message).toContain(component);
    }
  });
});

describe("doctrine: VM never imports the host app", () => {
  it("vmNeverImportsApp: the manifest carries module SPECIFIER STRINGS only — no slot can carry an app import or loader function", () => {
    // The manifest has no field that can hold a function, a loader or the live
    // app object: every module reference is a specifier string and the strict
    // shape rejects extra keys.

    const manifest = parseProjectBundleManifest(validManifest());
    expect(typeof manifest.runtimeEntry).toBe("string");
    for (const driver of manifest.drivers) expect(typeof driver.specifier).toBe("string");
    for (const executor of manifest.executors) {
      expect(typeof executor.runtime.module).toBe("string");
      expect(typeof executor.runtime.exportName).toBe("string");
    }

    const withLoader = validManifest();
    (withLoader.executors as Record<string, unknown>[])[0] = {
      ...((withLoader.executors as Record<string, unknown>[])[0] as Record<string, unknown>),
      runtime: { module: () => "attest.server.ts", exportName: "createTuiExecutor" },
    };
    expect(() => parseProjectBundleManifest(withLoader)).toThrow(JsonSerializationError);

    for (const smuggled of [
      { appModule: "./attest.server.ts" },
      { loadApp: "./attest.server.ts" },
      { app: "./attest.server.ts" },
    ]) {
      const withApp = { ...validManifest(), ...smuggled };
      expect(
        projectBundleManifestSchema.safeParse(withApp).success,
        `${Object.keys(smuggled)[0]} must be rejected by the strict manifest shape`,
      ).toBe(false);
    }
  });
});
