/**
 * The snapshot is written when the run id is minted, before dispatch, so its
 * presence is not a finality marker: only `run-report.json` says a run finished.
 */
import { join } from "node:path";

import type { CorpusSnapshot } from "../contracts/corpus-snapshot.js";
import { serializeRecordJson } from "./record-json.js";
import { assertRunIdSegment } from "./run-dir.js";
import { writeRunFileAtomic } from "./run-file.js";

export const CORPUS_SNAPSHOT_FILENAME = "corpus-snapshot.json";

/** Throws when `runId` is not a path segment. */
export function corpusSnapshotPath(runsRoot: string, runId: string): string {
  return join(runsRoot, assertRunIdSegment(runId), CORPUS_SNAPSHOT_FILENAME);
}

// Opens features and their `scenarios`, so each scenario is one line.
const SNAPSHOT_OUTLINE_DEPTH = 4;

export function serializeCorpusSnapshot(snapshot: CorpusSnapshot): string {
  return serializeRecordJson(snapshot, SNAPSHOT_OUTLINE_DEPTH);
}

export function writeCorpusSnapshotFile(
  runsRoot: string,
  snapshot: CorpusSnapshot,
  /** @internal Test seam for the `wx` refusal — see writeRunFileAtomic. */
  entropy?: string,
): string {
  // Checked here, not trusted from the caller's parse: an embedder can pass a
  // cast object, and the next line mkdirs the joined path.
  const dir = join(runsRoot, assertRunIdSegment(snapshot.runId));
  return writeRunFileAtomic(
    dir,
    CORPUS_SNAPSHOT_FILENAME,
    Buffer.from(serializeCorpusSnapshot(snapshot), "utf8"),
    entropy,
  );
}
