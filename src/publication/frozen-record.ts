import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { corpusInstanceId } from "../compiler/devices.js";
import { type CorpusSnapshot, parseCorpusSnapshot } from "../contracts/corpus-snapshot.js";
import type { DeviceProfileName } from "../contracts/device-profile.js";
import { type RunReport, parseRunReport } from "../contracts/report.js";
import { CORPUS_SNAPSHOT_FILENAME } from "../events/corpus-snapshot-file.js";
import { RUN_EVENTS_FILENAME, readRunJournalTolerant } from "../events/journal.js";
import { buildScenarioReport, foldRunEvents } from "../events/reducer.js";
import { RUN_REPORT_FILENAME } from "../events/report-file.js";

type ScenarioResult = RunReport["scenarios"][number];

export interface FrozenRunRecord {
  snapshot: CorpusSnapshot;
  runId: string;
  engine: RunReport["engine"];
  createdAt: string;
  durationMs: number;
  scenarios: ScenarioResult[];
  unfinished: ReadonlySet<string>;
  /** Device of each per-device instance, finished or not; absent for a device-less one. */
  deviceById: ReadonlyMap<string, DeviceProfileName>;
  evidence: { scenarioInstanceId: string; refs: ScenarioResult["report"]["pulledEvidence"] }[];
  incomplete: boolean;
  filename: string;
}

export function readFrozenRunRecord(runDir: string, allowIncomplete = false): FrozenRunRecord {
  const snapshot = parseCorpusSnapshot(
    JSON.parse(readFileSync(join(runDir, CORPUS_SNAPSHOT_FILENAME), "utf8")),
  );
  const reportPath = join(runDir, RUN_REPORT_FILENAME);
  let record: FrozenRunRecord;
  if (existsSync(reportPath) || !allowIncomplete) {
    // A corrupt finality marker is never downgraded to a recoverable journal.
    const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    record = {
      snapshot,
      ...report,
      unfinished: new Set(),
      deviceById: new Map(
        report.scenarios.flatMap((scenario) =>
          scenario.report.device === undefined
            ? []
            : [[scenario.scenarioInstanceId, scenario.report.device] as const],
        ),
      ),
      evidence: report.scenarios.map((scenario) => ({
        scenarioInstanceId: scenario.scenarioInstanceId,
        refs: scenario.report.pulledEvidence,
      })),
      incomplete: false,
      filename: RUN_REPORT_FILENAME,
    };
  } else {
    const journal = readRunJournalTolerant(join(runDir, RUN_EVENTS_FILENAME));
    const fold = foldRunEvents(journal.events);
    const started = fold.started;
    if (started === undefined || started.engine === undefined)
      throw new Error("interrupted export requires a run-started event with engine provenance");
    const last = journal.events.at(-1);
    if (last === undefined) throw new Error("interrupted export requires a nonempty journal");
    const scenarios: ScenarioResult[] = [];
    const unfinished = new Set<string>();
    for (const scenario of fold.scenarios) {
      if (scenario.finished === undefined) unfinished.add(scenario.scenarioInstanceId);
      else
        scenarios.push({
          scenarioInstanceId: scenario.scenarioInstanceId,
          feature: scenario.feature,
          report: buildScenarioReport(scenario),
        });
    }
    // The cutoff is the last persisted event, so repeated exports are stable.
    record = {
      snapshot,
      runId: started.runId,
      engine: started.engine,
      createdAt: started.ts,
      durationMs: Math.max(0, Date.parse(last.ts) - Date.parse(started.ts)),
      scenarios,
      unfinished,
      deviceById: new Map(
        fold.scenarios.flatMap((scenario) =>
          scenario.device === undefined
            ? []
            : [[scenario.scenarioInstanceId, scenario.device] as const],
        ),
      ),
      evidence: fold.scenarios.map((scenario) => ({
        scenarioInstanceId: scenario.scenarioInstanceId,
        refs: scenario.pulledRefs,
      })),
      incomplete: true,
      filename: RUN_EVENTS_FILENAME,
    };
    const instances = new Map(
      snapshot.features.flatMap((feature) =>
        feature.scenarios.flatMap((scenario) =>
          scenario.scenarioInstanceId === null
            ? scenario.rows.map(
                (row) =>
                  [
                    row.scenarioInstanceId,
                    { feature: feature.path, name: row.name, rule: scenario.rule },
                  ] as const,
              )
            : [
                [
                  scenario.scenarioInstanceId,
                  { feature: feature.path, name: scenario.name, rule: scenario.rule },
                ] as const,
              ],
        ),
      ),
    );
    for (const scenario of fold.scenarios) {
      // The corpus snapshot mints device-less ids; a device suffix is the runner's.
      const authored = instances.get(
        corpusInstanceId(scenario.scenarioInstanceId, scenario.device),
      );
      if (
        authored === undefined ||
        authored.feature !== scenario.feature ||
        authored.name !== scenario.scenario ||
        // A bare Rule retains its empty title in the corpus, while compiled
        // plans and their journal events represent that unnamed rule as null.
        (authored.rule === "" ? null : authored.rule) !== scenario.rule
      )
        throw new Error(
          `journal scenario does not match frozen corpus: ${scenario.scenarioInstanceId}`,
        );
    }
  }
  const source = record.incomplete ? "journal" : "terminal report";
  if (snapshot.runId !== record.runId)
    throw new Error(`frozen snapshot and ${source} name different runs`);
  if (snapshot.corpusHash !== record.engine.corpusHash)
    throw new Error(`frozen snapshot and ${source} name different corpora`);
  return record;
}
