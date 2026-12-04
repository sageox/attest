// Spawns a real child and renders the log `writeLogFile`
// (src/runtime/subproc.ts) wrote for it, so the parser in `buildSubprocLogHtml`
// is checked against the only producer of the format.

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSubprocLogHtml } from "../../src/dashboard/view-model.js";
import { createSubprocRunner } from "../../src/runtime/subproc.js";
import { syntheticSubprocLog } from "../fixtures/golden-runs/synthetic-evidence.js";

// Couplings to `writeLogFile` that no type checks.
const PARSED_HEADER_KEYS = ["tag", "command", "exit_code", "timed_out", "duration_ms"] as const;
const STDOUT_MARKER = "--- stdout ---";
const STDERR_MARKER = "--- stderr ---";

// The log's structure with every value removed.
function headerShape(log: string): string[] {
  const shape: string[] = [];
  for (const line of log.split("\n")) {
    const sep = line.indexOf(": ");
    shape.push(sep > 0 ? line.slice(0, sep) : line);
    if (line === STDOUT_MARKER) break;
  }
  return shape;
}

const dirs: string[] = [];
let realLog = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "attest-subproc-panel-"));
  dirs.push(dir);
  const runner = createSubprocRunner({ artifactsDir: dir });
  await runner.run({
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("enqueue: reading order ord-1001\\n");' +
        'process.stderr.write("error: the queue connection is gone\\n");' +
        "process.exitCode = 3;",
    ],
    tag: "orders-submit",
  });
  // A run resolves before its log write lands (the write is fire-and-forget).
  await runner.drain();
  const logs = readdirSync(join(dir, "subproc")).filter((f) => f.endsWith(".log"));
  expect(logs, "the runner wrote exactly one transcript").toHaveLength(1);
  realLog = readFileSync(join(dir, "subproc", logs[0] as string), "utf8");
}, 30_000);

afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the report's subproc panel draws bytes the runner actually wrote", () => {
  it("everyHeaderKeyAndMarkerTheParserLooksUpIsInTheWrittenLog", () => {
    const lines = realLog.split("\n");
    for (const key of PARSED_HEADER_KEYS) {
      expect(
        lines.some((l) => l.startsWith(`${key}: `)),
        `writeLogFile no longer emits "${key}:" — buildSubprocLogHtml reads it by that name`,
      ).toBe(true);
    }
    expect(lines).toContain(STDOUT_MARKER);
    expect(lines).toContain(STDERR_MARKER);
  });

  it("aRealTranscriptRendersAsTheStructuredPanelRatherThanTheFallback", () => {
    const html = buildSubprocLogHtml(realLog);
    // The fallback is a bare `<pre class="terminal">`, so these prove the
    // structured branch was reached.
    expect(html).toContain('<div class="subproc-list">');
    expect(html).toContain('<details class="subproc-entry fail"');
    expect(html).toContain("<code>orders-submit</code>"); // tag:
    expect(html).not.toContain('<span class="cmd"></span>'); // command:
    expect(html).toContain('<span class="badge fail">EXIT 3</span>'); // exit_code:
    expect(html).toMatch(/<span class="exit-line fail">\[exit 3 · [^<\]]+\]<\/span>/); // + duration_ms:
    expect(html).not.toContain("EXIT ?");
    expect(html).not.toContain("[exit ?");
    // fmtMs renders "—" for NaN, which is what an unparsed duration_ms shows.
    expect(html).not.toContain('<span class="subproc-dur">—</span>');
    expect(html).not.toContain('<span class="subproc-dur"></span>');
    expect(html).toContain("enqueue: reading order ord-1001");
    expect(html).toContain('<span class="stream-divider">─── stderr ───</span>');
    expect(html).toContain('<span class="stderr">error: the queue connection is gone</span>');
  });

  it("theCommittedGoldenFixtureStillSpeaksTheWritersShape", () => {
    // The fixture's bytes are synthetic (byte stability and the PII rule keep real
    // transcripts out of the repo), but its format must match what a run produces.
    const fixture = syntheticSubprocLog();
    expect(headerShape(fixture)).toEqual(headerShape(realLog));
    expect(fixture.split("\n")).toContain(STDERR_MARKER);
    expect(buildSubprocLogHtml(fixture)).toContain('<details class="subproc-entry fail"');
  });
});
