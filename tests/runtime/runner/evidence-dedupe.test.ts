import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { EvidenceDedupe } from "../../../src/runtime/runner/evidence-dedupe.js";
import { pullScenarioEvidence } from "../../../src/runtime/runner/evidence-sink.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const IMAGE = new Uint8Array(8192).fill(7);
const OTHER_IMAGE = new Uint8Array(8192).fill(9);

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-dedupe-"));
  tempDirs.push(dir);
  return dir;
}

/** Pulls `files` for one scenario and returns where each one landed. */
async function pull(
  runsRoot: string,
  dedupe: EvidenceDedupe,
  scenarioInstanceId: string,
  files: Record<string, Uint8Array>,
  sessionId = "sess_1",
): Promise<(id: string) => string> {
  const { diagnostics, landed } = await pullScenarioEvidence({
    source: {
      sessionArtifacts: () =>
        Object.entries(files).map(([id, bytes]) => ({
          id,
          name: id,
          kind: "web-screenshot",
          bytes: bytes.length,
        })),
      readSessionArtifact: async (_sessionId, id) => files[id] ?? new Uint8Array(),
    },
    runsRoot,
    runId: "run_x",
    scenarioInstanceId,
    sessions: new Map([["alice", sessionId]]),
    dedupe,
  });
  expect(diagnostics).toEqual([]);
  expect([...(landed.get("alice") ?? [])].sort()).toEqual(Object.keys(files).sort());
  return (id) => join(runsRoot, "run_x", "scenarios", scenarioInstanceId, "alice", id);
}

const inode = (path: string): number => statSync(path).ino;
const bytesAt = (path: string): Uint8Array => new Uint8Array(readFileSync(path));

describe("a run stores identical evidence once", () => {
  it("repeatedImagesShareOneFileAcrossStepsAndScenarios", async () => {
    const runsRoot = makeRunsRoot();
    const dedupe = new EvidenceDedupe();
    const first = await pull(runsRoot, dedupe, "one", {
      "web/001-goto.png": IMAGE,
      "web/002-click.png": IMAGE,
      "web/003-click.png": OTHER_IMAGE,
    });
    const second = await pull(runsRoot, dedupe, "two", { "web/001-goto.png": IMAGE });

    expect(inode(first("web/002-click.png"))).toBe(inode(first("web/001-goto.png")));
    expect(inode(second("web/001-goto.png"))).toBe(inode(first("web/001-goto.png")));
    expect(inode(first("web/003-click.png"))).not.toBe(inode(first("web/001-goto.png")));
    expect(bytesAt(first("web/003-click.png"))).toEqual(OTHER_IMAGE);
  });

  it("replacingOneRefLeavesTheOthersItSharedWithUntouched", async () => {
    const runsRoot = makeRunsRoot();
    const dedupe = new EvidenceDedupe();
    const at = await pull(runsRoot, dedupe, "one", { "web/a.png": IMAGE, "web/b.png": IMAGE });
    await pull(runsRoot, dedupe, "one", { "web/a.png": OTHER_IMAGE }, "sess_2");

    expect(bytesAt(at("web/a.png"))).toEqual(OTHER_IMAGE);
    expect(bytesAt(at("web/b.png"))).toEqual(IMAGE);
  });

  it("aNewSessionServingTheSameBytesLeavesNoTempFile: rename is a no-op between links to one inode", async () => {
    const runsRoot = makeRunsRoot();
    const dedupe = new EvidenceDedupe();
    const at = await pull(runsRoot, dedupe, "one", { "web/a.png": IMAGE });
    await pull(runsRoot, dedupe, "one", { "web/a.png": IMAGE }, "sess_2");

    expect(readdirSync(dirname(at("web/a.png")))).toEqual(["a.png"]);
    expect(bytesAt(at("web/a.png"))).toEqual(IMAGE);
  });

  it("aFileChangedSinceItWasStoredIsNeverLinked: the new ref must hold the bytes it was given", async () => {
    const runsRoot = makeRunsRoot();
    const dedupe = new EvidenceDedupe();
    const at = await pull(runsRoot, dedupe, "one", { "web/a.png": IMAGE });
    const swapped = join(runsRoot, "swapped.png");
    writeFileSync(swapped, OTHER_IMAGE);
    renameSync(swapped, at("web/a.png"));
    await pull(runsRoot, dedupe, "one", { "web/b.png": IMAGE });

    expect(bytesAt(at("web/b.png"))).toEqual(IMAGE);
  });
});
