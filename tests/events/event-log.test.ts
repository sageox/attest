import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type RunPlanStep, parseRunPlanV1 } from "../../src/contracts/index.js";
import type { RunEvent, RunEventBody } from "../../src/contracts/index.js";
import {
  RunEventEmitter,
  RunJournalWriter,
  buildRunReport,
  foldRunEvents,
  readRunJournal,
  runEventsPath,
} from "../../src/events/index.js";
import { parseRunReport } from "../../src/index.js";
import type { ExpandedRunPlan } from "../../src/index.js";
import {
  JOURNAL_WRITE_FAILED_CODE,
  Orchestrator,
  SessionPool,
  runPlans,
} from "../../src/runtime/index.js";
import { deferred, flush, manualScheduler } from "../runtime/harness.js";
import { FakeProvider, completedEnvelope } from "../runtime/orchestrator/fake-provider.js";

const BASE = "https://sut.example";
const FIXED_NOW = Date.UTC(2026, 7, 24, 12, 0, 0);
const CART_INSTANCE = "features-shop-cart-keeps-i0";
const CHECKOUT_INSTANCE = "features-shop-checkout-broken-i0";
const SHARED_SHOT = "web/001-goto.png";

function makeOrch(): { orch: Orchestrator; provider: FakeProvider } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  const orch = new Orchestrator({ provider, pool });
  return { orch, provider };
}

function xplan(args: {
  persona: string;
  feature: string;
  scenario: string;
  instanceId: string;
  planId: string;
  steps: RunPlanStep[];
}): ExpandedRunPlan {
  const plan = parseRunPlanV1({
    version: 1,
    planId: args.planId,
    scenario: args.scenario,
    spec: { specVersion: 2, source: { kind: "action", id: "src" } },
    steps: args.steps,
  });
  return {
    persona: args.persona,
    feature: args.feature,
    phase: "when",
    rule: null,
    l2File: "business-actions/src.md",
    scenarioInstanceId: args.instanceId,
    stepText: args.scenario,
    plan,
  };
}

function twoScenarioPlans(): ExpandedRunPlan[] {
  return [
    xplan({
      persona: "guest",
      feature: "features/shop/cart.feature",
      scenario: "Guest keeps a cart",
      instanceId: CART_INSTANCE,
      planId: "keeps-i0-s0",
      steps: [{ call: { surface: "web", module: "cart", verb: "add" } }],
    }),
    xplan({
      persona: "guest",
      feature: "features/shop/cart.feature",
      scenario: "Guest keeps a cart",
      instanceId: CART_INSTANCE,
      planId: "keeps-i0-s1",
      steps: [
        {
          call: { surface: "web", module: "cart", verb: "view" },
          assert: [{ expr: ".data.ok == true", check: "the cart answered" }],
        },
      ],
    }),
    xplan({
      persona: "guest",
      feature: "features/shop/checkout.feature",
      scenario: "Broken checkout",
      instanceId: CHECKOUT_INSTANCE,
      planId: "broken-i0-s0",
      steps: [
        {
          call: { surface: "web", module: "checkout", verb: "pay" },
          assert: [{ expr: ".data.paid == true", check: "the payment settled" }],
        },
      ],
    }),
  ];
}

describe("single-writer event journal + terminal-fold parity (ADR-007)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  async function runToJournal(): Promise<{ runsRoot: string; runId: string }> {
    const { orch, provider } = makeOrch();
    const releaseCart = deferred<void>();
    const releaseCheckout = deferred<void>();
    const checkoutFinished = deferred<void>();
    const entered: string[] = [];
    provider.onProvision = (client, spec) => {
      // Same persona and ref name in both sessions: only scenario scoping can
      // keep their different captures apart while the sessions overlap.
      const content = `png:${spec.scenarioName}`;
      client.setArtifacts([
        { id: SHARED_SHOT, name: "001-goto.png", kind: "web-screenshot", bytes: content.length },
      ]);
      client.setArtifactContent(SHARED_SHOT, content);
      client.invokeImpl = async (address) => {
        entered.push(address.verb);
        if (address.verb === "add") await releaseCart.promise;
        if (address.verb === "pay") await releaseCheckout.promise;
        return completedEnvelope(address.verb === "pay" ? { paid: false } : { ok: true }, [
          { kind: "screenshot", path: SHARED_SHOT },
        ]);
      };
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-"));
    tmpDirs.push(runsRoot);
    const running = runPlans(twoScenarioPlans(), {
      orchestrator: orch,
      baseUrl: BASE,
      runsRoot,
      clock: { now: () => FIXED_NOW },
      onEvent: (event) => {
        if (event.kind === "scenario-finished" && event.scenarioInstanceId === CHECKOUT_INSTANCE)
          checkoutFinished.resolve();
      },
    });
    try {
      await flush();
      // Neither gate has opened: serial dispatch fails here instead of timing
      // out while waiting for a second scenario it can never reach.
      expect([...entered]).toEqual(["add", "pay"]);
      releaseCheckout.resolve();
      await checkoutFinished.promise;
      releaseCart.resolve();
      const { report } = await running;
      return { runsRoot, runId: report.runId };
    } finally {
      releaseCheckout.resolve();
      releaseCart.resolve();
      await running.catch(() => undefined);
      orch.dispose();
    }
  }

  it("terminalFoldOfTheJournalEqualsTheWrittenRunReport (11b, full structural equality)", async () => {
    const { runsRoot, runId } = await runToJournal();

    const journal = readRunJournal(runEventsPath(runsRoot, runId));
    expect(journal.map((e) => e.seq)).toEqual(journal.map((_, i) => i + 1));
    expect(journal[0]?.kind).toBe("run-started");
    expect(journal.at(-1)?.kind).toBe("run-finished");
    expect(journal.filter((e) => e.kind === "run-started")).toHaveLength(1);
    expect(journal.filter((e) => e.kind === "run-finished")).toHaveLength(1);

    const folded = buildRunReport(foldRunEvents(journal));
    const onDisk = parseRunReport(
      JSON.parse(readFileSync(join(runsRoot, runId, "run-report.json"), "utf8")),
    );
    expect(JSON.parse(JSON.stringify(folded))).toStrictEqual(JSON.parse(JSON.stringify(onDisk)));

    // Guards against vacuous equality of two empty reports.
    expect(onDisk.finalizeStatus).toBe("failed");
    expect(onDisk.scenarios.map((s) => s.report.outcome)).toEqual(["passed", "failed"]);
    expect(onDisk.scenarios.map((s) => s.scenarioInstanceId)).toEqual([
      CART_INSTANCE,
      CHECKOUT_INSTANCE,
    ]);
    expect(
      journal
        .filter((event) => event.kind === "scenario-finished")
        .map((event) => event.scenarioInstanceId),
    ).toEqual([CHECKOUT_INSTANCE, CART_INSTANCE]);
    for (const scenario of onDisk.scenarios) {
      expect(scenario.report.pulledEvidence).toEqual([{ persona: "guest", path: SHARED_SHOT }]);
      const evidence = join(
        runsRoot,
        runId,
        "scenarios",
        scenario.scenarioInstanceId,
        "guest",
        SHARED_SHOT,
      );
      expect(readFileSync(evidence, "utf8")).toBe(`png:${scenario.report.scenario}`);
    }
  });

  it("killedRunJournalReplayReproducesThePartialViewDeterministically (11c)", async () => {
    const { runsRoot, runId } = await runToJournal();
    const path = runEventsPath(runsRoot, runId);

    // Keep the journal through the first scenario-finished, then a half-written
    // line: the byte shape a dead process leaves.
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l !== "");
    const events = readRunJournal(path);
    const firstScenarioEnd = events.findIndex((e) => e.kind === "scenario-finished");
    expect(firstScenarioEnd).toBeGreaterThan(0);
    const truncated = `${lines.slice(0, firstScenarioEnd + 1).join("\n")}\n{"seq":${
      firstScenarioEnd + 2
    },"ts":"2026-08-24T12:0`;
    writeFileSync(path, truncated);

    const foldA = foldRunEvents(readRunJournal(path));
    const foldB = foldRunEvents(readRunJournal(path));
    expect(foldA).toEqual(foldB);

    // Completion order differs from input order: the first scenario still
    // has an open step while the second's assertion failure is already final.
    expect(foldA.started?.runId).toBe(runId);
    expect(foldA.finished).toBeUndefined();
    expect(foldA.scenarios.map((scenario) => scenario.scenarioInstanceId)).toEqual([
      CART_INSTANCE,
      CHECKOUT_INSTANCE,
    ]);
    const [cart, checkout] = foldA.scenarios;
    expect(cart?.finished).toBeUndefined();
    expect(cart?.steps).toHaveLength(1);
    expect(cart?.steps[0]?.closed).toBeUndefined();
    expect(checkout?.finished?.outcome).toBe("failed");
    expect(checkout?.steps[0]?.closed?.status).toBe("failed");
    expect(checkout?.pulledRefs).toEqual([{ persona: "guest", path: SHARED_SHOT }]);

    expect(() => buildRunReport(foldA)).toThrow(/no run-finished/);
  });

  it("aJournalAppendFailureDegradesToInMemoryFoldingAndStillWritesTheReport (ADR-007: the durable record is the report)", async () => {
    // The journal append is the emitter's synchronous sink on the run's critical
    // path, so an ENOSPC there must degrade (journaling stops, the walk continues
    // on the in-memory stream) instead of aborting the run.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-enospc-"));
    tmpDirs.push(runsRoot);

    const FAIL_AFTER = 5;
    let appendAttempts = 0;
    const realAppend = RunJournalWriter.prototype.append;
    const appendSpy = vi.spyOn(RunJournalWriter.prototype, "append").mockImplementation(function (
      this: RunJournalWriter,
      event,
    ) {
      appendAttempts += 1;
      if (appendAttempts > FAIL_AFTER) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      return realAppend.call(this, event);
    });
    try {
      // The passing scenario only: an otherwise green run must stay green through
      // a dying disk.
      const { report, exitCode } = await runPlans(twoScenarioPlans().slice(0, 2), {
        orchestrator: orch,
        baseUrl: BASE,
        runsRoot,
        clock: { now: () => FIXED_NOW },
      });

      expect(report.finalizeStatus).toBe("passed");
      expect(exitCode).toBe(0);
      expect(report.scenarios.map((s) => s.report.outcome)).toEqual(["passed"]);

      expect(report.diagnostics).toHaveLength(1);
      const diagnostic = report.diagnostics[0];
      expect(diagnostic?.code).toBe(JOURNAL_WRITE_FAILED_CODE);
      expect(diagnostic?.severity).toBe("warning");
      expect(diagnostic?.message).toContain("ENOSPC");
      expect(diagnostic?.message).toContain(`seq ${FAIL_AFTER + 1}`);

      const onDisk = parseRunReport(
        JSON.parse(readFileSync(join(runsRoot, report.runId, "run-report.json"), "utf8")),
      );
      expect(JSON.parse(JSON.stringify(report))).toStrictEqual(JSON.parse(JSON.stringify(onDisk)));

      const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
      expect(journal.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(journal.some((e) => e.kind === "run-finished")).toBe(false);

      // One failing append disables journaling: no retries against the same full
      // disk.
      expect(appendAttempts).toBe(FAIL_AFTER + 1);
    } finally {
      appendSpy.mockRestore();
    }
  });

  it("aJournalDeathOnTheTerminalAppendStillReachesTheReportsDiagnostics (ADR-007 grants the last append no carve-out)", async () => {
    // The run-finished append is the one whose failure its own event body cannot
    // carry. The sink attempts the append before the event is recorded and, on
    // failure, amends the event of record (ADR-007).
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-terminal-enospc-"));
    tmpDirs.push(runsRoot);

    let terminalSeq: number | undefined;
    const realAppend = RunJournalWriter.prototype.append;
    const appendSpy = vi.spyOn(RunJournalWriter.prototype, "append").mockImplementation(function (
      this: RunJournalWriter,
      event: RunEvent,
    ) {
      if (event.kind === "run-finished") {
        terminalSeq = event.seq;
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      return realAppend.call(this, event);
    });
    try {
      const { report, exitCode } = await runPlans(twoScenarioPlans().slice(0, 2), {
        orchestrator: orch,
        baseUrl: BASE,
        runsRoot,
        clock: { now: () => FIXED_NOW },
      });

      expect(report.finalizeStatus).toBe("passed");
      expect(exitCode).toBe(0);

      expect(report.diagnostics).toHaveLength(1);
      const diagnostic = report.diagnostics[0];
      expect(diagnostic?.code).toBe(JOURNAL_WRITE_FAILED_CODE);
      expect(diagnostic?.severity).toBe("warning");
      expect(diagnostic?.message).toContain("ENOSPC");
      expect(diagnostic?.message).toContain("run-finished");
      expect(terminalSeq).toBeDefined();
      expect(diagnostic?.message).toContain(`seq ${terminalSeq}`);

      const onDisk = parseRunReport(
        JSON.parse(readFileSync(join(runsRoot, report.runId, "run-report.json"), "utf8")),
      );
      expect(JSON.parse(JSON.stringify(report))).toStrictEqual(JSON.parse(JSON.stringify(onDisk)));

      const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
      expect(journal.map((e) => e.seq)).toEqual(journal.map((_, i) => i + 1));
      expect(journal.some((e) => e.kind === "run-finished")).toBe(false);
      expect(journal.at(-1)?.seq).toBe((terminalSeq ?? 0) - 1);

      // Prefix invariant (ADR-007): replaying the journal and closing it with the
      // terminal annotations the report documents must materialize exactly the
      // on-disk report. A post-fold patch the stream never carried breaks this.
      const terminalFromReport = {
        kind: "run-finished",
        seq: (journal.at(-1)?.seq ?? 0) + 1,
        ts: new Date(FIXED_NOW).toISOString(),
        finalizeStatus: onDisk.finalizeStatus,
        durationMs: onDisk.durationMs,
        ...(onDisk.browser !== undefined ? { browser: onDisk.browser } : {}),
        ...(onDisk.diagnostics.length > 0 ? { diagnostics: onDisk.diagnostics } : {}),
      } as RunEvent;
      const rebuilt = buildRunReport(foldRunEvents([...journal, terminalFromReport]));
      expect(JSON.parse(JSON.stringify(rebuilt))).toStrictEqual(JSON.parse(JSON.stringify(onDisk)));
      expect(() => buildRunReport(foldRunEvents(journal))).toThrow(/no run-finished/);
    } finally {
      appendSpy.mockRestore();
    }
  });

  it("theAmendedTerminalEventIsTheStreamEveryNonJournalConsumerReceives (ADR-007: never a post-fold patch)", async () => {
    // A post-fold patch of the diagnostic would produce an identical
    // run-report.json while live consumers get a terminal event without it. So
    // this observes the stream itself: `emit`'s return value and the recorded
    // events must already carry the diagnostic.
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-stream-parity-"));
    tmpDirs.push(runsRoot);

    const realAppend = RunJournalWriter.prototype.append;
    const appendSpy = vi.spyOn(RunJournalWriter.prototype, "append").mockImplementation(function (
      this: RunJournalWriter,
      event: RunEvent,
    ) {
      if (event.kind === "run-finished") {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      return realAppend.call(this, event);
    });
    const realEmit = RunEventEmitter.prototype.emit;
    let deliveredTerminal: RunEvent | undefined;
    let streamTerminal: RunEvent | undefined;
    const emitSpy = vi.spyOn(RunEventEmitter.prototype, "emit").mockImplementation(function (
      this: RunEventEmitter,
      body: RunEventBody,
    ) {
      const recorded = realEmit.call(this, body);
      if (recorded.kind === "run-finished") {
        deliveredTerminal = recorded;
        streamTerminal = this.events.at(-1);
      }
      return recorded;
    });
    try {
      const { report } = await runPlans(twoScenarioPlans().slice(0, 2), {
        orchestrator: orch,
        baseUrl: BASE,
        runsRoot,
        clock: { now: () => FIXED_NOW },
      });

      expect(report.diagnostics.map((d) => d.code)).toEqual([JOURNAL_WRITE_FAILED_CODE]);

      expect(deliveredTerminal?.kind).toBe("run-finished");
      const delivered = deliveredTerminal as Extract<RunEvent, { kind: "run-finished" }>;
      expect(delivered.diagnostics?.map((d) => d.code)).toEqual([JOURNAL_WRITE_FAILED_CODE]);

      expect(streamTerminal).toBe(deliveredTerminal);

      expect(delivered.diagnostics).toEqual(report.diagnostics);
    } finally {
      emitSpy.mockRestore();
      appendSpy.mockRestore();
    }
  });

  it("anAbnormalExitWritesNoRunReportAtAll (11c writer side: finality IS the report's presence)", async () => {
    // A walk that faults mid-stream must leave the run directory journal-only:
    // report presence is how a reader tells a finished run from a crashed one.
    const { orch, provider } = makeOrch();
    const firstInvoke = deferred<void>();
    const releaseFirst = deferred<void>();
    const rejectSecond = deferred<void>();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => {
        firstInvoke.resolve();
        await releaseFirst.promise;
        return completedEnvelope({ ok: true });
      };
    };
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-crash-"));
    tmpDirs.push(runsRoot);

    // The orchestrator itself throws: not a provisioning outcome the walk can
    // fold into evidence. A journal-append failure is deliberately not this
    // shape; it degrades to in-memory folding.
    const realRequestSession = orch.requestSession.bind(orch);
    orch.requestSession = async (request) => {
      if (request.scenarioName === "Broken checkout") {
        await rejectSecond.promise;
        throw new Error("orchestrator fault mid-walk");
      }
      return realRequestSession(request);
    };

    const running = runPlans(twoScenarioPlans(), {
      orchestrator: orch,
      baseUrl: BASE,
      runsRoot,
      clock: { now: () => FIXED_NOW },
    });
    let settled = false;
    void running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // Attach before releasing the fault so a regression cannot surface as an
    // unhandled rejection instead of the assertion that owns it.
    const rejected = expect(running).rejects.toThrow("orchestrator fault mid-walk");
    try {
      await firstInvoke.promise;
      rejectSecond.resolve();
      await flush();
      // The first scenario still owns an invocation. A fail-fast outer join
      // would already have rejected and closed its journal at this point.
      expect(settled).toBe(false);
      releaseFirst.resolve();
      await rejected;
    } finally {
      rejectSecond.resolve();
      releaseFirst.resolve();
      await running.catch(() => undefined);
      orch.dispose();
    }

    const runId = readdirSync(runsRoot)[0];
    expect(runId).toBeDefined();
    expect(existsSync(runEventsPath(runsRoot, runId as string))).toBe(true);
    expect(existsSync(join(runsRoot, runId as string, "run-report.json"))).toBe(false);

    const events = readRunJournal(runEventsPath(runsRoot, runId as string));
    expect(events.some((e) => e.kind === "run-finished")).toBe(false);
    const fold = foldRunEvents(events);
    expect(fold.scenarios).toHaveLength(2);
    expect(fold.scenarios[1]?.finished).toBeUndefined();
    expect(() => buildRunReport(fold)).toThrow(/no run-finished/);
    await flush();
    expect(readRunJournal(runEventsPath(runsRoot, runId as string))).toEqual(events);
  });

  it("noJournalIsWrittenWithoutARunsRootYetTheReportIsStillTheFold", async () => {
    const { orch, provider } = makeOrch();
    provider.onProvision = (client) => {
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };
    // Witness for "nothing is persisted": the run happens with the cwd in an
    // empty temp directory that must stay empty, so a default cwd-relative runs
    // root would be caught. `process.chdir` is process-global, hence the restore.
    const witness = mkdtempSync(join(tmpdir(), "attest-eventlog-no-runsroot-"));
    tmpDirs.push(witness);
    const { report } = await (async () => {
      const before = process.cwd();
      process.chdir(witness);
      try {
        return await runPlans(twoScenarioPlans().slice(0, 2), {
          orchestrator: orch,
          baseUrl: BASE,
          clock: { now: () => FIXED_NOW },
        });
      } finally {
        process.chdir(before);
      }
    })();
    expect(readdirSync(witness), "a run was persisted with no runsRoot").toEqual([]);
    expect(report.version).toBe(4);
    expect(report.scenarios[0]?.report.steps).toHaveLength(2);
  });

  it("evidencePulledIsJournaledPerPersonaAndItsRefsResolveToTheLandedBytes", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-evidence-"));
    tmpDirs.push(runsRoot);
    const GANG = "features-social-invite-i0-cccc3333";

    provider.onProvision = (client, spec) => {
      // Per-persona path and bytes, so a swapped persona/path mapping in the emit
      // is caught when each ref is resolved under its own persona's evidence dir.
      const shot = `web/001-${spec.persona}.png`;
      client.setArtifacts([
        { id: shot, name: `001-${spec.persona}.png`, kind: "web-screenshot", bytes: 0 },
      ]);
      client.setArtifactContent(shot, `png:${spec.persona}`);
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: shot, label: "goto after-screenshot" },
        ]);
    };

    const gangPlans = ["alice", "bob"].map((persona, i) =>
      xplan({
        persona,
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: `invite-i0-s${i}`,
        steps: [{ call: { surface: "web", module: "nav", verb: "goto" } }],
      }),
    );
    const { report } = await runPlans(gangPlans, {
      orchestrator: orch,
      baseUrl: BASE,
      runsRoot,
      clock: { now: () => FIXED_NOW },
    });
    expect(report.finalizeStatus).toBe("passed");

    const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
    const pulled = journal.filter(
      (e): e is Extract<RunEvent, { kind: "evidence-pulled" }> => e.kind === "evidence-pulled",
    );
    expect(pulled).toHaveLength(1);
    const event = pulled[0] as Extract<RunEvent, { kind: "evidence-pulled" }>;
    expect(event.scenarioInstanceId).toBe(GANG);
    expect([...event.refs].sort((a, b) => a.persona.localeCompare(b.persona))).toEqual([
      { persona: "alice", path: "web/001-alice.png" },
      { persona: "bob", path: "web/001-bob.png" },
    ]);
    for (const ref of event.refs) {
      const file = join(runsRoot, report.runId, "scenarios", GANG, ref.persona, ref.path);
      expect(readFileSync(file, "utf8")).toBe(`png:${ref.persona}`);
    }

    const kinds = journal.map((e) => e.kind);
    expect(kinds.indexOf("evidence-pulled")).toBeGreaterThan(kinds.lastIndexOf("step-finished"));
    expect(kinds.indexOf("evidence-pulled")).toBeLessThan(kinds.indexOf("scenario-finished"));

    expect(foldRunEvents(journal).scenarios[0]?.pulledRefs).toEqual(event.refs);
    expect(report.scenarios[0]?.report.pulledEvidence).toEqual(event.refs);
  });

  it("evidencePulledOmitsARefWhoseBytesNeverLandedSoThePanelNeverShowsAnAbsentFile", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-evidence-gap-"));
    tmpDirs.push(runsRoot);
    const GANG = "features-social-invite-i0-dddd4444";

    provider.onProvision = (client, spec) => {
      const shot = `web/001-${spec.persona}.png`;
      // Both sessions record the ref on their step envelope; only alice's session
      // lists it as an artifact, so bob's bytes are unreachable.
      if (spec.persona === "alice") {
        client.setArtifacts([
          { id: shot, name: `001-${spec.persona}.png`, kind: "web-screenshot", bytes: 0 },
        ]);
        client.setArtifactContent(shot, `png:${spec.persona}`);
      }
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: shot, label: "goto after-screenshot" },
        ]);
    };

    const gangPlans = ["alice", "bob"].map((persona, i) =>
      xplan({
        persona,
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: `invite-i0-s${i}`,
        steps: [{ call: { surface: "web", module: "nav", verb: "goto" } }],
      }),
    );
    const { report } = await runPlans(gangPlans, {
      orchestrator: orch,
      baseUrl: BASE,
      runsRoot,
      clock: { now: () => FIXED_NOW },
    });

    const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
    const event = journal.find(
      (e): e is Extract<RunEvent, { kind: "evidence-pulled" }> => e.kind === "evidence-pulled",
    );
    expect(event?.refs).toEqual([{ persona: "alice", path: "web/001-alice.png" }]);
    for (const ref of event?.refs ?? []) {
      const file = join(runsRoot, report.runId, "scenarios", GANG, ref.persona, ref.path);
      expect(readFileSync(file, "utf8")).toBe(`png:${ref.persona}`);
    }
    const gaps = (report.scenarios[0]?.report.diagnostics ?? []).filter(
      (d) => d.code === "attest.runner.evidence-pull-failed",
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.message).toContain('"web/001-bob.png"');
    expect(foldRunEvents(journal).scenarios[0]?.pulledRefs).toEqual(event?.refs);
    expect(report.scenarios[0]?.report.pulledEvidence).toEqual(event?.refs);
  });

  it("evidencePulledAnnouncesAPulledArtifactNoStepEverRecordedARefFor", async () => {
    // The cli transcript and the ambient `web/network.jsonl` carry no EvidenceRef
    // on the envelope; the sink pulls them from the session's listing. Announcing
    // only step-recorded refs would drop them.
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-evidence-ambient-"));
    tmpDirs.push(runsRoot);
    const INSTANCE = "features-shop-cart-ambient-i0";
    const LOG = "subproc/001-cmd.log";

    provider.onProvision = (client) => {
      client.setArtifacts([
        { id: LOG, name: "001-cmd.log", kind: "subproc-log", bytes: 0 },
        { id: "web/network.jsonl", name: "network.jsonl", kind: "web-network", bytes: 0 },
      ]);
      client.setArtifactContent(LOG, "# subproc invocation\n");
      client.setArtifactContent("web/network.jsonl", '{"url":"http://sut.invalid/"}\n');
      client.invokeImpl = async () => completedEnvelope({ ok: true });
    };

    const { report } = await runPlans(
      [
        xplan({
          persona: "guest",
          feature: "features/shop/cart.feature",
          scenario: "Guest keeps a cart",
          instanceId: INSTANCE,
          planId: "ambient-i0-s0",
          steps: [{ call: { surface: "web", module: "nav", verb: "goto" } }],
        }),
      ],
      { orchestrator: orch, baseUrl: BASE, runsRoot, clock: { now: () => FIXED_NOW } },
    );

    const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
    const event = journal.find(
      (e): e is Extract<RunEvent, { kind: "evidence-pulled" }> => e.kind === "evidence-pulled",
    );
    expect([...(event?.refs ?? [])].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { persona: "guest", path: LOG },
      { persona: "guest", path: "web/network.jsonl" },
    ]);
    for (const ref of event?.refs ?? []) {
      const file = join(runsRoot, report.runId, "scenarios", INSTANCE, ref.persona, ref.path);
      expect(readFileSync(file, "utf8").length).toBeGreaterThan(0);
    }
    expect(foldRunEvents(journal).scenarios[0]?.pulledRefs).toEqual(event?.refs);
  });

  it("noEvidencePulledEventAtAllWhenNothingLanded", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = mkdtempSync(join(tmpdir(), "attest-eventlog-evidence-none-"));
    tmpDirs.push(runsRoot);

    provider.onProvision = (client) => {
      // Listing stays empty (no setArtifacts) while the step records a ref.
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: "web/001-goto.png", label: "goto after-screenshot" },
        ]);
    };

    const { report } = await runPlans(
      [
        xplan({
          persona: "guest",
          feature: "features/shop/cart.feature",
          scenario: "Guest keeps a cart",
          instanceId: "features-shop-cart-keeps-i0",
          planId: "keeps-i0-s0",
          steps: [{ call: { surface: "web", module: "nav", verb: "goto" } }],
        }),
      ],
      { orchestrator: orch, baseUrl: BASE, runsRoot, clock: { now: () => FIXED_NOW } },
    );

    const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
    expect(journal.some((e) => e.kind === "evidence-pulled")).toBe(false);
    expect(foldRunEvents(journal).scenarios[0]?.pulledRefs).toEqual([]);
    expect(report.scenarios[0]?.report.pulledEvidence).toEqual([]);
  });
});
