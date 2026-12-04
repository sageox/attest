import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseFeature } from "../../src/index.js";
import {
  PUBLICATION_CORPUS_HASH_EXTENSION,
  adaptFrozenRun,
  scenarioKey,
} from "../../src/publication/index.js";
import { validatePublicationDocument } from "./contract-validation.js";

function frozenFeature(source: string, path: string, capability: string) {
  const parsed = parseFeature(source, path);
  return {
    path,
    capability,
    title: parsed.name,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    titleSource: "authored",
    tags: parsed.tags,
    rules: parsed.rules,
    plan: {
      status: "missing",
      path: `compiled/${path.replace(/^features\//, "").replace(/\.feature$/, ".plan.json")}`,
    },
    scenarios: [],
  };
}

function adapt(
  features: unknown[],
  scenarios: unknown[] = [],
  corpusHash: string | null = `sha256:${"a".repeat(64)}`,
) {
  const directory = mkdtempSync(join(tmpdir(), "attest-publication-export-"));
  writeFileSync(
    join(directory, "corpus-snapshot.json"),
    JSON.stringify({
      version: 1,
      runId: "run_export_contract",
      corpusHash,
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: [],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      selection: { features: [], tags: [], scenarios: [] },
      features,
      diagnostics: [],
    }),
  );
  writeFileSync(
    join(directory, "run-report.json"),
    JSON.stringify({
      version: 4,
      runId: "run_export_contract",
      engine: {
        name: "@sageox/attest",
        version: "1.0.0",
        corpusHash,
        corpusRoot: corpusHash === null ? null : "acceptance",
      },
      createdAt: "2026-09-10T00:00:00.000Z",
      durationMs: 0,
      finalizeStatus: "passed",
      scenarios,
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
  );
  try {
    return adaptFrozenRun(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("publication scenario identity", () => {
  it("rejects duplicate terminal scenario instances before they can overwrite facts", () => {
    const source = JSON.parse(
      readFileSync(
        new URL("../fixtures/golden-runs/runs/run_success/run-report.json", import.meta.url),
        "utf8",
      ),
    ) as { scenarios: unknown[] };
    const scenario = source.scenarios[0];
    expect(scenario).toBeDefined();

    expect(() => adapt([], [scenario, scenario])).toThrow("duplicate terminal scenario instance");
  });

  it("matches the cross-language JSON tuple hash byte-for-byte", () => {
    expect(scenarioKey("suite", "a.feature", "Feature", "Rule", "Scenario")).toBe(
      "5bec8dbb73802f937c50a344cf92aafd3296470a5e5e1bf5c4fded57dcf752ea",
    );
    // The receiving server's encoder escapes the two JavaScript line separators even with HTML
    // escaping disabled; this fixture catches a Node-runtime serialization drift.
    expect(scenarioKey("suite", "x\u2028y.feature", "Feature", null, "Scenario")).toBe(
      "3708dff40a14a502a1a601de50f65221036c647834d52f38dbe7bb6949b637cd",
    );
  });

  it("keys scenarios by a stable corpus scope that survives corpus edits", () => {
    // Two commits of the same feature: an L2 or sibling-feature edit changes
    // the compiled manifest hash but must not re-key this scenario's history.
    const feature = {
      ...frozenFeature("Feature: Recorded corpus\n", "features/root.feature", ""),
      scenarios: [
        {
          index: 0,
          name: "Retained",
          kind: "scenario",
          rule: null,
          ruleIndex: null,
          tags: { own: [], merged: [] },
          stepCount: 1,
          status: { kind: "compiled" },
          scenarioInstanceId: "features-root-i0",
          examples: [],
          rows: [],
        },
      ],
    };
    const before = adapt([feature], [], `sha256:${"a".repeat(64)}`);
    const after = adapt([feature], [], `sha256:${"b".repeat(64)}`);
    const definitionKey = (run: typeof before) =>
      (run.corpus.capabilities[0] as { features: Array<{ scenarios: Array<{ key: string }> }> })
        .features[0].scenarios[0].key;
    const outcomeKey = (run: typeof before) =>
      (run.outcomes[0].instance as { scenario_key: string }).scenario_key;

    expect(before.corpus.key).toBe("attest:acceptance/features");
    expect(after.corpus.key).toBe(before.corpus.key);
    expect(definitionKey(before)).toBe(
      scenarioKey(
        "attest:acceptance/features",
        "features/root.feature",
        "Recorded corpus",
        null,
        "Retained",
      ),
    );
    expect(definitionKey(after)).toBe(definitionKey(before));
    expect(outcomeKey(before)).toBe(definitionKey(before));
    expect(outcomeKey(after)).toBe(definitionKey(before));
    // The manifest hash stays in the document as provenance, not identity.
    expect(before.extensions).toEqual({
      [PUBLICATION_CORPUS_HASH_EXTENSION]: `sha256:${"a".repeat(64)}`,
    });
    expect(after.extensions).toEqual({
      [PUBLICATION_CORPUS_HASH_EXTENSION]: `sha256:${"b".repeat(64)}`,
    });
    expect(validatePublicationDocument("run", before)).toBe(true);
    expect(validatePublicationDocument("run", after)).toBe(true);
  });

  it("states an uncompiled corpus as a null manifest hash under the same scope", () => {
    const run = adapt(
      [frozenFeature("Feature: Recorded corpus\n", "features/root.feature", "")],
      [],
      null,
    );
    // No acceptance root recorded: the features directory alone is the path.
    expect(run.corpus.key).toBe("attest:features");
    expect(run.extensions).toEqual({ [PUBLICATION_CORPUS_HASH_EXTENSION]: null });
    expect(validatePublicationDocument("run", run)).toBe(true);
  });

  it("keeps a bare Rule identity distinct from no Rule", () => {
    expect(
      scenarioKey("suite", "features/root.feature", "Recorded corpus", "", "Retained"),
    ).not.toBe(scenarioKey("suite", "features/root.feature", "Recorded corpus", null, "Retained"));
  });

  it("exports parser source locations only where the canonical schema permits them", () => {
    const source = frozenFeature(
      "Feature: Recorded corpus\n\n  Rule: Retained grouping\n",
      "features/root.feature",
      "",
    );
    expect(source.line).toBe(1);
    expect(source.rules[0].line).toBe(3);
    const run = adapt([source]);
    expect(validatePublicationDocument("run", run)).toBe(true);
    const capability = run.corpus.capabilities[0] as {
      features: Array<{ line?: number; rules: Array<{ line?: number }> }>;
    };
    expect(capability.features[0].line).toBeUndefined();
    expect(capability.features[0].rules[0].line).toBeUndefined();
  });

  it("keeps declared keys stable when a fallback feature path collides", () => {
    const declared = frozenFeature(
      "Feature: Declared grouping\n",
      "features/declared.feature",
      "features/root.feature",
    );
    const fallback = frozenFeature("Feature: Ungrouped\n", "features/root.feature", "");
    const synthesizedKeys: string[] = [];
    for (const features of [
      [declared, fallback],
      [fallback, declared],
    ]) {
      const capabilities = adapt(features).corpus.capabilities as Array<{
        key: string;
        source: string;
        features: unknown[];
      }>;
      expect(capabilities.find((item) => item.source === "declared")?.key).toBe(
        "features/root.feature",
      );
      const synthesized = capabilities.find((item) => item.source === "fallback");
      expect(synthesized?.key).not.toBe("features/root.feature");
      expect(synthesized?.features).toHaveLength(1);
      synthesizedKeys.push(synthesized?.key ?? "");
    }
    expect(new Set(synthesizedKeys).size).toBe(1);
  });
});

describe("publication outcome summaries", () => {
  const instanceId = "features-root-i0";
  const feature = {
    ...frozenFeature("Feature: Recorded corpus\n", "features/root.feature", ""),
    scenarios: [
      {
        index: 0,
        name: "Retained",
        kind: "scenario",
        rule: null,
        ruleIndex: null,
        tags: { own: [], merged: [] },
        stepCount: 1,
        status: { kind: "compiled" },
        scenarioInstanceId: instanceId,
        examples: [],
        rows: [],
      },
    ],
  };
  const golden = (
    JSON.parse(
      readFileSync(
        new URL("../fixtures/golden-runs/runs/run_success/run-report.json", import.meta.url),
        "utf8",
      ),
    ) as { scenarios: Array<{ report: Record<string, unknown> }> }
  ).scenarios[0];

  function exportOutcome(report: Record<string, unknown>) {
    const run = adapt(
      [feature],
      [{ ...golden, scenarioInstanceId: instanceId, report: { ...golden.report, ...report } }],
    );
    expect(validatePublicationDocument("run", run)).toBe(true);
    return run.outcomes[0] as { status: string; reason?: string; failure?: { message: string } };
  }

  it("keeps a recovered infrastructure error off a passed outcome", () => {
    // Every step passed; evidence collection then failed, so the session
    // ended `failed` and the scenario carries an error diagnostic.
    const outcome = exportOutcome({
      outcome: "passed",
      sessionStatus: "failed",
      diagnostics: [
        {
          severity: "error",
          code: "attest.session.prepare-failed",
          message: "fetch failed",
          detail: { offender: "sid_example" },
        },
      ],
    });
    expect(outcome.status).toBe("passed");
    expect(outcome.failure).toBeUndefined();
  });

  it("states why a scenario with no verdict is pending, not a failure", () => {
    const outcome = exportOutcome({
      outcome: "unknown",
      sessionStatus: "failed",
      diagnostics: [
        {
          severity: "error",
          code: "attest.runner.session-bootstrap-failed",
          message:
            "Session for persona tina could not be admitted\u2029(SESSION_QUEUE_TIMEOUT): waited 3600000ms",
        },
      ],
    });
    expect(outcome.status).toBe("pending");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toBe(
      "runner outcome: unknown: Session for persona tina could not be admitted (SESSION_QUEUE_TIMEOUT): waited 3600000ms",
    );
  });

  it("fits a multi-line failure to one line within the serialized 4 KiB bound", () => {
    const outcome = exportOutcome({
      outcome: "failed",
      diagnostics: [
        {
          severity: "error",
          code: "attest.runner.scenario-failed",
          message: `expected <div>\u2028\n\tbut saw\u0085${"<&>".repeat(2000)}`,
        },
      ],
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure?.message.startsWith("expected <div> but saw <&>")).toBe(true);
  });

  it("summarizes a failed outcome whose error carries no text", () => {
    const fallback = "runner reported a failed scenario without an error diagnostic";
    // An error that escaped the diagnostic channel, and one that is only
    // whitespace, which is not a contract label.
    for (const diagnostics of [
      [],
      [{ severity: "error", code: "attest.runner.scenario-failed", message: "\n\t\u2028" }],
    ]) {
      expect(exportOutcome({ outcome: "failed", diagnostics }).failure?.message).toBe(fallback);
    }
  });

  it("validates outcomes against the server's status and label rules", () => {
    const passed = adapt(
      [feature],
      [
        {
          ...golden,
          scenarioInstanceId: instanceId,
          report: { ...golden.report, diagnostics: [] },
        },
      ],
    );
    const withOutcome = (outcome: Record<string, unknown>) => ({
      ...passed,
      outcomes: [{ ...passed.outcomes[0], ...outcome }],
    });
    expect(validatePublicationDocument("run", passed)).toBe(true);
    for (const status of ["passed", "pending", "not_run"]) {
      expect(
        validatePublicationDocument(
          "run",
          withOutcome({ status, reason: "recorded", failure: { message: "fetch failed" } }),
        ),
      ).toBe(false);
    }
    expect(
      validatePublicationDocument(
        "run",
        withOutcome({ status: "failed", failure: { message: "expected\u0085text" } }),
      ),
    ).toBe(false);
    // 4,000 characters fit the label length; escaped by the receiving server they serialize past 4 KiB.
    expect(
      validatePublicationDocument(
        "run",
        withOutcome({ status: "failed", failure: { message: "<".repeat(4000) } }),
      ),
    ).toBe(false);
  });
});
