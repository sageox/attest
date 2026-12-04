// Faults are injected by mocking `node:fs` and routing each call to the real
// implementation unless a toggle asks an op to fail: spying on the `node:fs`
// namespace is impossible under ESM.

import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
  writeDiesAfterBytes: undefined as number | undefined,
  renameThrows: false,
  dirOpenThrows: false,
}));

const calls = vi.hoisted(() => ({ log: [] as string[], role: new Map<number, string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: string, flags: string, ...rest: unknown[]) => {
    if (flags === "r" && faults.dirOpenThrows) {
      throw Object.assign(new Error("EPERM: simulated directory open refusal"), { code: "EPERM" });
    }
    const fd = (actual.openSync as (...a: unknown[]) => number)(path, flags, ...rest);
    // "r" here is only ever the directory handle: the document is opened "wx".
    calls.role.set(fd, flags === "r" ? "dir" : "file");
    calls.log.push(`open:${flags === "r" ? "dir" : "file"}`);
    return fd;
  }) as typeof actual.openSync;
  const writeFileSync = ((...args: Parameters<typeof actual.writeFileSync>) => {
    const [target, data] = args;
    const limit = faults.writeDiesAfterBytes;
    if (limit !== undefined && typeof target === "number") {
      calls.log.push("write:partial");
      actual.writeFileSync(target, (data as Buffer).subarray(0, limit));
      throw Object.assign(new Error("ENOSPC: simulated disk full mid-write"), { code: "ENOSPC" });
    }
    if (typeof target === "number") calls.log.push("write");
    return actual.writeFileSync(...args);
  }) as typeof actual.writeFileSync;
  const fsyncSync = ((fd: number) => {
    calls.log.push(`fsync:${calls.role.get(fd) ?? "unknown"}`);
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  const closeSync = ((fd: number) => {
    calls.log.push(`close:${calls.role.get(fd) ?? "unknown"}`);
    return actual.closeSync(fd);
  }) as typeof actual.closeSync;
  const renameSync = ((...args: Parameters<typeof actual.renameSync>) => {
    calls.log.push("rename");
    if (faults.renameThrows) throw new Error("EXDEV: simulated cross-device rename");
    return actual.renameSync(...args);
  }) as typeof actual.renameSync;
  const patched = { ...actual, openSync, writeFileSync, fsyncSync, closeSync, renameSync };
  return { ...patched, default: patched };
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import { ZERO_LLM_ROLLUP, parseRunPlanV1 } from "../../src/contracts/index.js";
import {
  RUN_EVENTS_FILENAME,
  RUN_REPORT_FILENAME,
  readRunJournal,
  runEventsPath,
  runReportPath,
  serializeRunReport,
  writeRunReportFile,
} from "../../src/events/index.js";
import type { ExpandedRunPlan, RunReport } from "../../src/index.js";
import { RUN_REPORT_VERSION, SCENARIO_REPORT_VERSION, parseRunReport } from "../../src/index.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import { manualScheduler } from "../runtime/harness.js";
import { FakeProvider, completedEnvelope } from "../runtime/orchestrator/fake-provider.js";

const RUN_ID = "run_marker_1";

function sampleReport(runId = RUN_ID): RunReport {
  return parseRunReport({
    version: RUN_REPORT_VERSION,
    runId,
    engine: {
      name: "@sageox/attest",
      version: "0.1.0",
      corpusHash: `sha256:${"a".repeat(64)}`,
      corpusRoot: "acceptance",
    },
    createdAt: "2026-08-25T00:00:00.000Z",
    durationMs: 1200,
    finalizeStatus: "passed",
    scenarios: [
      {
        scenarioInstanceId: "features-shop-checkout-pays-i0",
        feature: "features/shop/checkout.feature",
        report: {
          version: SCENARIO_REPORT_VERSION,
          scenario: "A shopper pays for a cart",
          rule: null,
          outcome: "passed",
          sessionStatus: "completed",
          startedAt: "2026-08-25T00:00:00.000Z",
          durationMs: 1000,
          sessions: [{ persona: "shopper", sessionId: "sid_1", baseRelease: "bf19b33dffcf67c8" }],
          steps: [
            {
              stepText: "the shopper pays",
              phase: "when",
              persona: "shopper",
              source: { l2File: "business-actions/pay.md", kind: "action" },
              status: "passed",
              startedAt: "2026-08-25T00:00:00.000Z",
              durationMs: 900,
              operations: [
                {
                  call: { surface: "web", module: "checkout", verb: "pay" },
                  status: "passed",
                  durationMs: 850,
                  diagnostics: [],
                  evidence: [],
                  checks: [
                    {
                      check: "the payment settled",
                      expr: ".data.paid == true",
                      outcome: "passed",
                      actual: null,
                    },
                  ],
                },
              ],
            },
          ],
          pulledEvidence: [],
          diagnostics: [],
          llm: ZERO_LLM_ROLLUP,
        },
      },
    ],
    network: { allowHosts: [], enforced: true, unrestricted: false },
    browser: { mode: "real" },
    diagnostics: [],
    llmTotals: ZERO_LLM_ROLLUP,
  });
}

describe("run-report.json is published as a finality marker (ADR-007 R4)", () => {
  const tmpDirs: string[] = [];
  let runsRoot: string;

  beforeEach(() => {
    faults.writeDiesAfterBytes = undefined;
    faults.renameThrows = false;
    faults.dirOpenThrows = false;
    calls.log.length = 0;
    calls.role.clear();
    runsRoot = mkdtempSync(join(tmpdir(), "attest-report-file-"));
    tmpDirs.push(runsRoot);
  });

  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function debris(): string[] {
    return readdirSync(join(runsRoot, RUN_ID)).filter((n) => n !== RUN_REPORT_FILENAME);
  }

  it("writesTheCompleteDocumentAtTheCanonicalPathAndLeavesNoDebris", () => {
    const report = sampleReport();
    const written = writeRunReportFile(runsRoot, report);

    expect(written).toBe(runReportPath(runsRoot, RUN_ID));
    const bytes = readFileSync(written, "utf8");
    expect(bytes).toBe(serializeRunReport(report));
    expect(bytes.endsWith("\n")).toBe(true);
    expect(parseRunReport(JSON.parse(bytes)).runId).toBe(RUN_ID);
    expect(debris()).toEqual([]);
  });

  it("flushesTheBytesBeforeTheNameAppears_andTheDirectoryEntryAfter", () => {
    writeRunReportFile(runsRoot, sampleReport());

    // The document's bytes are fsynced before the rename publishes the name, and
    // the directory entry is flushed after. A rename ahead of the flush can leave
    // a marker pointing at zeroes after a power loss.
    expect(calls.log).toEqual([
      "open:file",
      "write",
      "fsync:file",
      "close:file",
      "rename",
      "open:dir",
      "fsync:dir",
      "close:dir",
    ]);
  });

  it("aDiskFullMidWriteLeavesNoMarkerAtAll_notATruncatedOne", () => {
    faults.writeDiesAfterBytes = 40;

    expect(() => writeRunReportFile(runsRoot, sampleReport())).toThrow(/ENOSPC/);
    expect(existsSync(runReportPath(runsRoot, RUN_ID))).toBe(false);
    expect(debris()).toEqual([]);
  });

  it("aFailedRenameKeepsThePreviousReportIntactAndReapsTheTemp", () => {
    const previous = sampleReport();
    writeRunReportFile(runsRoot, previous);
    calls.log.length = 0;
    faults.renameThrows = true;

    const replacement = { ...sampleReport(), finalizeStatus: "failed" as const };
    expect(() => writeRunReportFile(runsRoot, replacement)).toThrow(/EXDEV/);

    const onDisk = parseRunReport(
      JSON.parse(readFileSync(runReportPath(runsRoot, RUN_ID), "utf8")),
    );
    expect(onDisk.finalizeStatus).toBe("passed");
    expect(debris()).toEqual([]);
  });

  it("aPlatformThatRefusesDirectoryFsyncStillGetsItsReport", () => {
    // Windows refuses directory fsync. It is a durability extra on an
    // already-completed rename, so it must not fail the write.
    faults.dirOpenThrows = true;

    const written = writeRunReportFile(runsRoot, sampleReport());
    expect(parseRunReport(JSON.parse(readFileSync(written, "utf8"))).runId).toBe(RUN_ID);
    expect(calls.log).toEqual(["open:file", "write", "fsync:file", "close:file", "rename"]);
  });

  it("refusesToWriteThroughAPreExistingTempPath_soAPlantedSymlinkIsNeverFollowed", () => {
    // A predictable temp name in a shared runs tree could be pre-created as a
    // symlink pointing outside the run directory. The writer is handed fixed
    // entropy and the link it would use is planted.
    const dir = join(runsRoot, RUN_ID);
    mkdirSync(dir, { recursive: true });
    const outside = join(runsRoot, "someone-elses-file");
    writeFileSync(outside, "not the runner's to write\n", "utf8");
    const planted = join(dir, `.${RUN_REPORT_FILENAME}.${process.pid}.deadbeef.tmp`);
    symlinkSync(outside, planted);

    expect(() => writeRunReportFile(runsRoot, sampleReport(), "deadbeef")).toThrow(/EEXIST/);
    expect(readFileSync(outside, "utf8")).toBe("not the runner's to write\n");
    expect(existsSync(planted)).toBe(true);
    expect(existsSync(runReportPath(runsRoot, RUN_ID))).toBe(false);
  });

  it("aRunDirectoryThatDoesNotExistYetIsCreated", () => {
    const written = writeRunReportFile(join(runsRoot, "nested"), sampleReport("run_marker_2"));
    expect(basename(written)).toBe(RUN_REPORT_FILENAME);
    expect(existsSync(written)).toBe(true);
  });

  it("theRunnerPublishesItsMarkerThroughThisWriter_soAFailedFinalizeIsJournalOnly", async () => {
    const pool = new SessionPool({ scheduler: manualScheduler() });
    pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const orchestrator = new Orchestrator({ provider, pool });
    const plan = parseRunPlanV1({
      version: 1,
      planId: "cart-i0-s0",
      scenario: "A shopper fills a cart",
      spec: { specVersion: 2, source: { kind: "action", id: "src" } },
      steps: [
        {
          call: { surface: "web", module: "cart", verb: "add" },
          assert: [{ expr: ".data.ok == true", check: "the item went in the cart" }],
        },
      ],
    });
    const plans: ExpandedRunPlan[] = [
      {
        persona: "shopper",
        feature: "features/shop/cart.feature",
        phase: "when",
        rule: null,
        l2File: "business-actions/src.md",
        scenarioInstanceId: "features-shop-cart-fills-i0",
        stepText: "A shopper fills a cart",
        plan,
      },
    ];

    faults.writeDiesAfterBytes = 40;
    await expect(
      runPlans(plans, { orchestrator, baseUrl: "https://sut.example", runsRoot }),
    ).rejects.toThrow(/ENOSPC/);
    orchestrator.dispose();

    const runId = readdirSync(runsRoot)[0];
    expect(runId).toBeDefined();
    const runDir = join(runsRoot, runId as string);
    expect(readdirSync(runDir)).toEqual([RUN_EVENTS_FILENAME]);
    const events = readRunJournal(runEventsPath(runsRoot, runId as string));
    expect(events.at(-1)?.kind).toBe("run-finished");
  });

  it("refusesARunIdThatIsNotAPathSegment: the marker never lands outside the runs root", () => {
    // These are public exports, so the segment rule cannot rely on the caller's
    // parse.
    for (const badId of ["../outside", "runs/../../etc", "..", "/abs", ""]) {
      expect(() => runReportPath(runsRoot, badId)).toThrow(/not a path segment/);
      const forged = { ...sampleReport(), runId: badId } as RunReport;
      expect(() => writeRunReportFile(runsRoot, forged)).toThrow(/not a path segment/);
    }
    expect(readdirSync(runsRoot)).toEqual([]);
    expect(existsSync(writeRunReportFile(runsRoot, sampleReport()))).toBe(true);
  });

  it("theWriterNeverAppendsToAStaleDocumentLeftAtTheTargetPath", () => {
    const dir = join(runsRoot, RUN_ID);
    writeRunReportFile(runsRoot, sampleReport());
    const stale = `${readFileSync(join(dir, RUN_REPORT_FILENAME), "utf8")}TRAILING GARBAGE\n`;
    writeFileSync(join(dir, RUN_REPORT_FILENAME), stale, "utf8");

    const report = sampleReport();
    writeRunReportFile(runsRoot, report);
    expect(readFileSync(join(dir, RUN_REPORT_FILENAME), "utf8")).toBe(serializeRunReport(report));
  });
});
