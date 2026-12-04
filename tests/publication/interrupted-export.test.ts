import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { parseCorpusSnapshot } from "../../src/contracts/index.js";
import {
  FoldError,
  JournalReadError,
  RunEventEmitter,
  buildRunReport,
  foldRunEvents,
} from "../../src/events/index.js";
import { ContractVersionError, exportFrozenRun } from "../../src/index.js";
import { parseRunAdmission } from "../../src/publication/admission.js";
import { validatePublicationDocument } from "./contract-validation.js";

const RUN_ID = "run_interrupted_export";
const CORPUS_HASH = `sha256:${"d".repeat(64)}`;
const STARTED_AT = "2026-10-27T00:00:00.000Z";
const FEATURE = "features/recovery.feature";
const ENGINE = {
  name: "@sageox/attest",
  version: "0.0.9",
  corpusRoot: "acceptance",
  corpusHash: CORPUS_HASH,
};
const directories: string[] = [];

function directory() {
  const path = mkdtempSync(join(tmpdir(), "attest-interrupted-export-"));
  directories.push(path);
  return path;
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { force: true, recursive: true });
});

type State = "passed" | "failed" | "unfinished" | "unstarted";
function fixture(states: State[] = ["passed", "failed", "unfinished", "unstarted"]) {
  const runDir = directory();
  const outDir = join(directory(), "export");
  let tick = 0;
  const emitter = new RunEventEmitter({
    clock: { now: () => Date.parse(STARTED_AT) + tick++ * 1000 },
  });
  emitter.emit({
    kind: "run-started",
    runId: RUN_ID,
    features: [FEATURE],
    network: { allowHosts: [], enforced: false, unrestricted: false },
    engine: ENGINE,
  });
  for (const [index, state] of states.entries()) {
    if (state === "unstarted") continue;
    const scenarioInstanceId = `recovery-i${index}`;
    emitter.emit({
      kind: "scenario-started",
      scenarioInstanceId,
      feature: FEATURE,
      scenario: `Case ${index + 1}`,
      rule: null,
      personas: ["guest"],
    });
    emitter.emit({
      kind: "step-started",
      scenarioInstanceId,
      stepText: "the guest checks the result",
      phase: "then",
      persona: "guest",
      source: { l2File: "business-actions/result.md", kind: "verification" },
    });
    if (state === "unfinished") {
      emitter.emit({
        kind: "evidence-pulled",
        scenarioInstanceId,
        refs: [{ persona: "guest", path: "captured.txt" }],
      });
      const evidenceDir = join(runDir, "scenarios", scenarioInstanceId, "guest");
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(join(evidenceDir, "captured.txt"), "Observed before interruption\n");
    } else {
      emitter.emit({ kind: "step-finished", scenarioInstanceId, status: state, durationMs: 1000 });
      emitter.emit({
        kind: "scenario-finished",
        scenarioInstanceId,
        outcome: state,
        sessionStatus: state === "passed" ? "completed" : "failed",
        diagnostics:
          state === "failed"
            ? [
                {
                  code: "fixture.failed",
                  severity: "error",
                  message: "The recorded assertion failed",
                },
              ]
            : [],
      });
    }
  }
  const snapshot = parseCorpusSnapshot({
    version: 1,
    runId: RUN_ID,
    corpusHash: CORPUS_HASH,
    compiler: {
      compilerVersion: "1",
      artifactSchemaVersion: 1,
      excludedTags: [],
      featuresDir: "features",
      compiledRoot: "compiled",
    },
    selection: { features: [FEATURE], tags: [], scenarios: [] },
    features: [
      {
        path: FEATURE,
        capability: "recovery",
        title: "Recovery",
        titleSource: "authored",
        tags: [],
        rules: [],
        plan: { status: "present", path: "compiled/recovery.plan.json" },
        scenarios: states.map((_, index) => ({
          index,
          name: `Case ${index + 1}`,
          kind: "scenario",
          rule: null,
          ruleIndex: null,
          tags: { own: [], merged: [] },
          stepCount: 1,
          status: { kind: "compiled" },
          scenarioInstanceId: `recovery-i${index}`,
          examples: [],
          rows: [],
        })),
      },
    ],
    diagnostics: [],
  });
  const admission = parseRunAdmission({
    version: 1,
    runId: RUN_ID,
    producer: { name: ENGINE.name, version: ENGINE.version },
    git: { branch: "fixture/recovery", commitSha: "a".repeat(40), dirty: false },
    startedAt: STARTED_AT,
    corpusKey: "attest:example/repo:acceptance/features",
  });
  writeFileSync(join(runDir, "corpus-snapshot.json"), JSON.stringify(snapshot));
  writeFileSync(join(runDir, "run-admission.json"), JSON.stringify(admission));
  const writeJournal = () =>
    writeFileSync(
      join(runDir, "events.jsonl"),
      `${emitter.events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    );
  writeJournal();
  return { runDir, outDir, emitter, snapshot, admission, writeJournal };
}

describe("interrupted frozen export", () => {
  it("freezes caller provenance in the existing extension map before writing run.json", async () => {
    const f = fixture();
    const extensions = {
      george_cohort: "A",
      george_partition_sha256: "b".repeat(64),
      ["k".repeat(128)]: "é".repeat(512),
    };
    const result = await exportFrozenRun({
      runDir: f.runDir,
      outDir: f.outDir,
      allowIncomplete: true,
      extensions,
    });
    const wire: unknown = JSON.parse(readFileSync(result.runPath, "utf8"));
    expect(validatePublicationDocument("run", wire)).toBe(true);
    expect(wire).toEqual(result.run);
    expect(result.run.extensions).toEqual({ ...extensions, "attest.corpus_hash": CORPUS_HASH });
  });

  it.each([
    [
      "core metadata",
      { "attest.corpus_hash": "replacement" },
      "reserved publication extension key",
    ],
    [
      "first-parent history",
      { "attest.git.first_parent": "forged" },
      "reserved publication extension key",
    ],
    ["own __proto__", JSON.parse('{"__proto__":"value"}'), "reserved publication extension key"],
    ["prototype", { prototype: "value" }, "reserved publication extension key"],
    ["constructor", { constructor: "value" }, "reserved publication extension key"],
    ["nested value", { nested: { cohort: "A" } }, ZodError],
    ["ASCII value bytes", { long: "x".repeat(1025) }, ZodError],
    ["UTF-8 value bytes", { unicode: "é".repeat(513) }, ZodError],
    ["empty key", { "": "empty key" }, ZodError],
    ["control key", { "bad\u0085key": "control key" }, ZodError],
    ["key bytes", { ["k".repeat(129)]: "long key" }, ZodError],
    [
      "total bytes",
      Object.fromEntries(
        Array.from({ length: 16 }, (_, index) => [`key${index}`, "x".repeat(1024)]),
      ),
      "16 KiB serialized limit",
    ],
    [
      "server-side HTML escaping",
      Object.fromEntries(
        Array.from({ length: 3 }, (_, index) => [`key${index}`, "<".repeat(1024)]),
      ),
      "16 KiB serialized limit",
    ],
    [
      "property count",
      Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`key${index}`, "value"])),
      "at most 30 caller extension keys",
    ],
  ] as const)(
    "refuses invalid caller extensions: %s before staging",
    async (_name, extensions, error) => {
      const f = fixture();
      await expect(
        exportFrozenRun({
          runDir: f.runDir,
          outDir: f.outDir,
          allowIncomplete: true,
          extensions: extensions as Record<string, string>,
        }),
      ).rejects.toThrow(error);
      expect(existsSync(f.outDir)).toBe(false);
    },
  );

  it("recovers an unnamed Rule without changing its frozen identity", async () => {
    const f = fixture();
    const snapshot = parseCorpusSnapshot({
      ...f.snapshot,
      features: f.snapshot.features.map((feature) => ({
        ...feature,
        rules: [{ index: 0, name: "", tags: [] }],
        scenarios: feature.scenarios.map((scenario) => ({ ...scenario, rule: "", ruleIndex: 0 })),
      })),
    });
    writeFileSync(join(f.runDir, "corpus-snapshot.json"), JSON.stringify(snapshot));
    const result = await exportFrozenRun({
      runDir: f.runDir,
      outDir: f.outDir,
      allowIncomplete: true,
    });
    expect(validatePublicationDocument("run", result.run)).toBe(true);
    expect(result.run.outcomes.map((outcome) => outcome.status)).toEqual([
      "passed",
      "failed",
      "pending",
      "not_run",
    ]);
    expect(result.run.corpus.capabilities).toMatchObject([
      { features: [{ rules: [{ title: "" }] }] },
    ]);
  });

  it("preserves four real outcome classes, provenance, evidence and the source journal", async () => {
    const f = fixture();
    const before = readFileSync(join(f.runDir, "events.jsonl"));
    const result = await exportFrozenRun({
      runDir: f.runDir,
      outDir: f.outDir,
      allowIncomplete: true,
    });
    const wire: unknown = JSON.parse(readFileSync(result.runPath, "utf8"));
    expect(validatePublicationDocument("run", wire)).toBe(true);
    expect(wire).toEqual(result.run);
    expect(result.incomplete).toBe(true);
    expect(result.run.outcomes.map((outcome) => outcome.status)).toEqual([
      "passed",
      "failed",
      "pending",
      "not_run",
    ]);
    expect(result.run.outcomes[2]?.reason).toBe(
      "runner outcome: unknown: interrupted before scenario-finished",
    );
    expect(result.run.outcomes[2]).not.toHaveProperty("failure");
    expect(result.run.outcomes[2]).not.toHaveProperty("duration_ms");
    expect(result.run.outcomes[1]?.failure).toEqual({ message: "The recorded assertion failed" });
    expect(result.run.source.git).toEqual({
      branch: f.admission.git.branch,
      commit_sha: f.admission.git.commitSha,
      dirty: false,
    });
    expect(result.run.extensions).toEqual({ "attest.corpus_hash": CORPUS_HASH });
    expect(result.run.timing).toEqual({
      started_at: STARTED_AT,
      finished_at: f.emitter.events.at(-1)?.ts,
      duration_ms: (f.emitter.events.length - 1) * 1000,
    });
    expect(readFileSync(join(f.runDir, "events.jsonl"))).toEqual(before);
    expect(existsSync(join(f.runDir, "run-report.json"))).toBe(false);
    for (const name of [
      "events.jsonl",
      "run-report.json",
      "corpus-snapshot.json",
      "run-admission.json",
    ])
      expect(existsSync(join(f.outDir, name))).toBe(false);
    expect(readFileSync(join(f.outDir, "scenarios/recovery-i2/guest/captured.txt"), "utf8")).toBe(
      "Observed before interruption\n",
    );
    const html = readFileSync(join(f.outDir, "report/index.html"), "utf8");
    expect(html).toContain("Partial");
    for (const outcome of result.run.outcomes.slice(0, 3))
      expect(existsSync(join(f.outDir, outcome.evidence_entrypoint as string))).toBe(true);
    const again = await exportFrozenRun({
      runDir: f.runDir,
      outDir: join(directory(), "export"),
      allowIncomplete: true,
    });
    expect(again.run).toEqual(result.run);
  });

  it("retains the journal producer when an older run has no admission file", async () => {
    const f = fixture();
    rmSync(join(f.runDir, "run-admission.json"));
    const result = await exportFrozenRun({
      runDir: f.runDir,
      outDir: f.outDir,
      allowIncomplete: true,
    });
    expect(validatePublicationDocument("run", result.run)).toBe(true);
    expect(result.run.producer).toEqual({ name: ENGINE.name, version: ENGINE.version });
    expect(result.run.source.git).toEqual({ branch: null, commit_sha: null, dirty: null });
    expect(result.run.corpus.key).toBe("attest:acceptance/features");
  });

  it("keeps the default strict and does not create output without a terminal report", async () => {
    const f = fixture();
    await expect(exportFrozenRun({ runDir: f.runDir, outDir: f.outDir })).rejects.toThrow(
      "run-report.json",
    );
    expect(existsSync(f.outDir)).toBe(false);
  });

  it("refuses an all-passed journal without inventing an unknown scenario", async () => {
    const f = fixture(["passed"]);
    await expect(
      exportFrozenRun({ runDir: f.runDir, outDir: f.outDir, allowIncomplete: true }),
    ).rejects.toThrow("all-passed run without a terminal report");
    expect(existsSync(f.outDir)).toBe(false);
    expect(
      f.emitter.events
        .filter((event) => event.kind === "scenario-finished")
        .map((event) => event.outcome),
    ).toEqual(["passed"]);
  });

  it("never replaces a corrupt terminal report with the journal", async () => {
    const f = fixture();
    writeFileSync(join(f.runDir, "run-report.json"), "{}");
    await expect(
      exportFrozenRun({ runDir: f.runDir, outDir: f.outDir, allowIncomplete: true }),
    ).rejects.toThrow(ContractVersionError);
    expect(existsSync(f.outDir)).toBe(false);
  });

  it.each([
    "run",
    "corpus",
    "instance",
    "admission",
    "sequence",
    "corrupt-line",
    "engine",
  ] as const)("rejects inconsistent %s facts before staging", async (fault) => {
    const f = fixture();
    const events = [...f.emitter.events];
    if (fault === "run")
      writeFileSync(
        join(f.runDir, "corpus-snapshot.json"),
        JSON.stringify({ ...f.snapshot, runId: "run_other" }),
      );
    if (fault === "corpus")
      writeFileSync(
        join(f.runDir, "corpus-snapshot.json"),
        JSON.stringify({ ...f.snapshot, corpusHash: `sha256:${"e".repeat(64)}` }),
      );
    if (fault === "admission")
      writeFileSync(
        join(f.runDir, "run-admission.json"),
        JSON.stringify({ ...f.admission, runId: "run_other" }),
      );
    if (fault === "instance")
      writeFileSync(
        join(f.runDir, "events.jsonl"),
        `${events
          .map((event) =>
            JSON.stringify(
              event.kind === "scenario-started" ? { ...event, scenario: "Foreign case" } : event,
            ),
          )
          .join("\n")}\n`,
      );
    if (fault === "sequence")
      writeFileSync(
        join(f.runDir, "events.jsonl"),
        `${events
          .slice(1)
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      );
    if (fault === "corrupt-line") writeFileSync(join(f.runDir, "events.jsonl"), "{bad}\n");
    if (fault === "engine")
      writeFileSync(
        join(f.runDir, "events.jsonl"),
        `${events
          .map((event) => {
            if (event.kind !== "run-started") return JSON.stringify(event);
            const { engine: _engine, ...withoutEngine } = event;
            return JSON.stringify(withoutEngine);
          })
          .join("\n")}\n`,
      );
    const expectedError = {
      run: "frozen snapshot and journal name different runs",
      corpus: "frozen snapshot and journal name different corpora",
      instance: "journal scenario does not match frozen corpus",
      admission: "run admission names a different run",
      sequence: FoldError,
      "corrupt-line": JournalReadError,
      engine: "requires a run-started event with engine provenance",
    }[fault];
    await expect(
      exportFrozenRun({ runDir: f.runDir, outDir: f.outDir, allowIncomplete: true }),
    ).rejects.toThrow(expectedError);
    expect(existsSync(f.outDir)).toBe(false);
  });

  it("tolerates a torn final record while retaining its partial-report warning", async () => {
    const f = fixture();
    writeFileSync(
      join(f.runDir, "events.jsonl"),
      `${readFileSync(join(f.runDir, "events.jsonl"), "utf8")}{"kind":`,
    );
    const result = await exportFrozenRun({
      runDir: f.runDir,
      outDir: f.outDir,
      allowIncomplete: true,
    });
    expect(validatePublicationDocument("run", result.run)).toBe(true);
    expect(result.incomplete).toBe(true);
    expect(readFileSync(join(f.outDir, "report/index.html"), "utf8")).toContain("torn record");
  });

  it("uses the real terminal report unchanged when recovery is allowed", async () => {
    const f = fixture(["passed"]);
    f.emitter.emit({ kind: "run-finished", finalizeStatus: "passed", durationMs: 4000 });
    const report = buildRunReport(foldRunEvents(f.emitter.events));
    writeFileSync(join(f.runDir, "run-report.json"), JSON.stringify(report));
    const normal = await exportFrozenRun({ runDir: f.runDir, outDir: f.outDir });
    const recovery = await exportFrozenRun({
      runDir: f.runDir,
      outDir: join(directory(), "export"),
      allowIncomplete: true,
    });
    expect(validatePublicationDocument("run", normal.run)).toBe(true);
    expect(normal.incomplete).toBe(false);
    expect(recovery).toMatchObject({ run: normal.run, incomplete: false });
  });
});
