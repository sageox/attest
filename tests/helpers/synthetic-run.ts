// A synthetic finished run directory. Every screenshot is a hard link to one
// PNG, so the bytes exist once on disk while each link reads as its own capture.

import { linkSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Operation } from "../../src/contracts/index.js";
import { MAX_INLINE_TEXT_BYTES } from "../../src/dashboard/report-build.js";
import {
  RunEventEmitter,
  buildRunReport,
  foldRunEvents,
  serializeRunReport,
} from "../../src/events/index.js";

export const SYNTHETIC_FEATURE = "features/scale.feature";
const CORPUS_HASH = `sha256:${"b".repeat(64)}`;
const T0 = Date.UTC(2026, 8, 30, 9, 0, 0);

/** The size of a large real-world screenshot. */
export const SYNTHETIC_SHOT_BYTES = 1_500_000;

/** The length of one such screenshot as a base64 data URL. */
export const SHOT_DATA_URL_CHARS =
  "data:image/png;base64,".length + Math.ceil(SYNTHETIC_SHOT_BYTES / 3) * 4;

export interface SyntheticRunShape {
  runId: string;
  scenarios: number;
  shotsPerScenario: number;
  failing?: (index: number) => boolean;
  /** Console captures per scenario, all hard links to one log just under the
   *  text inline cap. */
  consoleLogsPerScenario?: number;
  /** Every screenshot operation names the SAME capture (`000`), the way
   *  several operations can each embed one landed file. */
  reuseOneShot?: boolean;
}

export const syntheticInstanceId = (i: number): string => `features-scale-feature--scenario-${i}`;
const shotPath = (n: number): string => `web/${String(n).padStart(3, "0")}-capture.png`;
const consolePath = (n: number): string => `web/${String(n).padStart(3, "0")}-console.log`;

function consoleOperation(scenario: number, n: number): Operation {
  const startedAt = new Date(T0 + scenario * 60_000 + 30_000 + n * 1_000).toISOString();
  return {
    call: { surface: "web", module: "scale", verb: `log${n}` },
    status: "passed",
    durationMs: 10,
    diagnostics: [],
    evidence: [{ kind: "console", path: consolePath(n) }],
    envelope: {
      version: 1,
      status: "completed",
      data: { ok: true },
      diagnostics: [],
      evidence: [],
      llm: [],
      subActions: [],
      timing: { startedAt, durationMs: 10 },
    },
    checks: [],
  };
}

function shotOperation(scenario: number, n: number): Operation {
  const startedAt = new Date(T0 + scenario * 60_000 + n * 1_000).toISOString();
  return {
    call: { surface: "web", module: "scale", verb: `capture${n}` },
    status: "passed",
    durationMs: 10,
    diagnostics: [],
    evidence: [{ kind: "screenshot", path: shotPath(n) }],
    envelope: {
      version: 1,
      status: "completed",
      data: { ok: true },
      diagnostics: [],
      evidence: [],
      llm: [],
      subActions: [],
      timing: { startedAt, durationMs: 10 },
    },
    checks: [],
  };
}

export function stageSyntheticRun(root: string, shape: SyntheticRunShape): string {
  const { runId, scenarios, shotsPerScenario } = shape;
  const failing = shape.failing ?? (() => false);
  const consoleLogs = shape.consoleLogsPerScenario ?? 0;
  const shotFor = (n: number): number => (shape.reuseOneShot === true ? 0 : n);
  const runDir = join(root, runId);
  mkdirSync(runDir, { recursive: true });

  let now = T0 - 100;
  const emitter = new RunEventEmitter({
    clock: {
      now: () => {
        now += 100;
        return now;
      },
    },
  });
  emitter.emit({
    kind: "run-started",
    runId,
    features: [SYNTHETIC_FEATURE],
    network: { allowHosts: [], enforced: true, unrestricted: false },
    engine: {
      name: "@sageox/attest",
      version: "0.0.0",
      corpusHash: CORPUS_HASH,
      corpusRoot: "acceptance",
    },
  });
  for (let i = 0; i < scenarios; i++) {
    const id = syntheticInstanceId(i);
    emitter.emit({
      kind: "scenario-started",
      scenarioInstanceId: id,
      feature: SYNTHETIC_FEATURE,
      scenario: `Scenario ${i}`,
      rule: null,
      personas: ["tina"],
    });
    emitter.emit({
      kind: "session-ready",
      scenarioInstanceId: id,
      persona: "tina",
      sessionId: `sid_${i}`,
      baseRelease: "attest-base-2026.09",
    });
    emitter.emit({
      kind: "step-started",
      scenarioInstanceId: id,
      stepText: "Given tina captures the page",
      phase: "given",
      persona: "tina",
      source: { l2File: "business-actions/scale.md", kind: "action" },
    });
    for (let n = 0; n < shotsPerScenario; n++) {
      emitter.emit({
        kind: "operation-finished",
        scenarioInstanceId: id,
        operation: shotOperation(i, shotFor(n)),
      });
    }
    for (let n = 0; n < consoleLogs; n++) {
      emitter.emit({
        kind: "operation-finished",
        scenarioInstanceId: id,
        operation: consoleOperation(i, n),
      });
    }
    emitter.emit({
      kind: "step-finished",
      scenarioInstanceId: id,
      status: failing(i) ? "failed" : "passed",
      durationMs: 1_000,
    });
    emitter.emit({
      kind: "evidence-pulled",
      scenarioInstanceId: id,
      refs: [
        ...Array.from(
          {
            length: shape.reuseOneShot === true ? Math.min(1, shotsPerScenario) : shotsPerScenario,
          },
          (_, n) => ({
            persona: "tina",
            path: shotPath(n),
          }),
        ),
        ...Array.from({ length: consoleLogs }, (_, n) => ({
          persona: "tina",
          path: consolePath(n),
        })),
      ],
    });
    emitter.emit({
      kind: "scenario-finished",
      scenarioInstanceId: id,
      outcome: failing(i) ? "failed" : "passed",
      sessionStatus: "completed",
      diagnostics: failing(i)
        ? [
            {
              severity: "error",
              code: "attest.runner.scenario-failed",
              message: `scenario ${i} saw the wrong page`,
            },
          ]
        : [],
    });
  }
  emitter.emit({
    kind: "run-finished",
    finalizeStatus: Array.from({ length: scenarios }, (_, i) => failing(i)).some(Boolean)
      ? "mixed"
      : "passed",
    durationMs: scenarios * 60_000,
    browser: { mode: "real" },
    diagnostics: [],
  });
  const events = [...emitter.events];
  writeFileSync(
    join(runDir, "events.jsonl"),
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  writeFileSync(
    join(runDir, "run-report.json"),
    serializeRunReport(buildRunReport(foldRunEvents(events))),
  );
  writeFileSync(
    join(runDir, "corpus-snapshot.json"),
    JSON.stringify({
      version: 1,
      runId,
      corpusHash: CORPUS_HASH,
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: [],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      selection: { features: [], tags: [], scenarios: [] },
      features: [
        {
          path: SYNTHETIC_FEATURE,
          capability: "scale",
          title: "Report scale",
          titleSource: "authored",
          tags: [],
          rules: [],
          plan: { status: "missing", path: "compiled/scale.plan.json" },
          scenarios: Array.from({ length: scenarios }, (_, i) => ({
            index: i,
            name: `Scenario ${i}`,
            kind: "scenario",
            rule: null,
            ruleIndex: null,
            tags: { own: [], merged: [] },
            stepCount: 1,
            status: { kind: "compiled" },
            scenarioInstanceId: syntheticInstanceId(i),
            examples: [],
            rows: [],
          })),
        },
      ],
      diagnostics: [],
    }),
  );

  // A syntactically real PNG: the signature the builder checks, padded out.
  const png = Buffer.alloc(SYNTHETIC_SHOT_BYTES, 0x00);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  const source = join(root, `${runId}.at-cap.png`);
  writeFileSync(source, png);
  for (let i = 0; i < scenarios; i++) {
    const landed = shape.reuseOneShot === true ? Math.min(1, shotsPerScenario) : shotsPerScenario;
    for (let n = 0; n < landed; n++) {
      const target = join(runDir, "scenarios", syntheticInstanceId(i), "tina", shotPath(n));
      mkdirSync(dirname(target), { recursive: true });
      linkSync(source, target);
    }
  }
  if (consoleLogs > 0) {
    const log = join(root, `${runId}.console.log`);
    writeFileSync(log, "x\n".repeat(Math.floor(MAX_INLINE_TEXT_BYTES / 2)));
    for (let i = 0; i < scenarios; i++) {
      for (let n = 0; n < consoleLogs; n++) {
        const target = join(runDir, "scenarios", syntheticInstanceId(i), "tina", consolePath(n));
        mkdirSync(dirname(target), { recursive: true });
        linkSync(log, target);
      }
    }
  }
  return runDir;
}
