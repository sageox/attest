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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * Pass-through to the real `writeFile` except for paths containing the armed
 * substring, where partial bytes are written first: the disk-full shape the
 * sink's temp-write-then-rename contains.
 */
const writeFailure = vi.hoisted(() => ({ failPathsContaining: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof actual.writeFile = async (path, data, options) => {
    const armed = writeFailure.failPathsContaining;
    if (armed !== undefined && String(path).includes(armed)) {
      await actual.writeFile(path, "partial");
      throw new Error("ENOSPC: no space left on device (injected mid-write)");
    }
    return actual.writeFile(path, data, options);
  };
  return { ...actual, writeFile };
});

import { offense } from "../../../src/app/index.js";
import { type RunPlanStep, parseRunPlanV1 } from "../../../src/contracts/index.js";
import type { RunEvent } from "../../../src/contracts/index.js";
import { foldRunEvents, readRunJournal, runEventsPath } from "../../../src/events/index.js";
import { AttestError } from "../../../src/index.js";
import type { DaemonArtifact, Diagnostic, ExpandedRunPlan } from "../../../src/index.js";
import {
  DEFAULT_EVIDENCE_PULL_RETRY,
  EVIDENCE_PULL_FAILED_CODE,
  type EvidencePullRetryPolicy,
  GANG_BOOTSTRAP_FAILED_CODE,
  Orchestrator,
  SessionPool,
  pullScenarioEvidence,
  runPlans,
} from "../../../src/runtime/index.js";
import { manualScheduler } from "../harness.js";
import { FakeProvider, completedEnvelope } from "../orchestrator/fake-provider.js";

const BASE = "https://sut.example";

function makeOrch(cap = 8): { orch: Orchestrator; provider: FakeProvider } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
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

const GOTO_STEP: RunPlanStep = { call: { surface: "web", module: "nav", verb: "goto" } };

const SCREENSHOT_ARTIFACT: DaemonArtifact = {
  id: "web/001-goto.png",
  name: "001-goto.png",
  kind: "web-screenshot",
  bytes: 0,
};

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const tmpDirs: string[] = [];
function makeRunsRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-sink-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  writeFailure.failPathsContaining = undefined;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pulled bytes land at EvidenceRef paths under the session-scoped destination", () => {
  const INSTANCE = "features-shop-browse-catalog-i0-abcd1234";

  it("pullsEverySessionArtifactWhereItsRefResolvesBeforeTeardown", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();
    const PNG = "png-bytes-alice";
    const LOG = "subproc-bytes-alice";

    provider.onProvision = (client) => {
      client.setArtifacts([
        SCREENSHOT_ARTIFACT,
        { id: "subproc/000-cmd.log", name: "000-cmd.log", kind: "subproc-log", bytes: 0 },
      ]);
      client.setArtifactContent("web/001-goto.png", PNG);
      client.setArtifactContent("subproc/000-cmd.log", LOG);
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: "web/001-goto.png", label: "goto after-screenshot" },
        ]);
      // Model the Shuru storage lifecycle: artifact bytes die with the
      // substrate. Move the pull after deleteAndReap and this test goes red.
      const readBeforeTeardown = client.readArtifact.bind(client);
      client.readArtifact = async (id: string) => {
        if (provider.reaped.has(client.sessionId)) {
          throw new Error("storage was reaped with the substrate");
        }
        return readBeforeTeardown(id);
      };
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/shop/browse.feature",
        scenario: "Browse catalog",
        instanceId: INSTANCE,
        planId: "browse-i0-s0",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });

    expect(report.finalizeStatus).toBe("passed");
    const scenario = report.scenarios[0];
    expect(scenario).toBeDefined();

    const evidenceRoot = join(runsRoot, report.runId, "scenarios", INSTANCE, "alice");
    const ref = scenario?.report.steps[0]?.operations[0]?.evidence[0];
    expect(ref?.path).toBe("web/001-goto.png");
    expect(readFileSync(join(evidenceRoot, ref?.path ?? ""), "utf8")).toBe(PNG);
    expect(readFileSync(join(evidenceRoot, "subproc/000-cmd.log"), "utf8")).toBe(LOG);
    expect(
      scenario?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE),
    ).toEqual([]);
  });

  it("pullsAChannelNoEvidenceRefNamesSoANewKindNeedsNoSinkChange", async () => {
    // The ambient network log belongs to the session, so no ref in the report
    // names it: only the daemon's listing makes it reachable. This goes red if
    // the sink pulls only ref-named ids or special-cases known kinds.
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();
    const NETWORK_JSONL = `${JSON.stringify({
      ts: "2026-08-25T00:00:00.000Z",
      requestId: "r1",
      method: "GET",
      url: "https://app.example/api/items",
      status: 200,
      outcome: "complete",
    })}\n`;

    provider.onProvision = (client) => {
      client.setArtifacts([
        SCREENSHOT_ARTIFACT,
        {
          id: "web/network.jsonl",
          name: "network.jsonl",
          kind: "web-network",
          bytes: NETWORK_JSONL.length,
        },
      ]);
      client.setArtifactContent("web/001-goto.png", "png-bytes-alice");
      client.setArtifactContent("web/network.jsonl", NETWORK_JSONL);
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: "web/001-goto.png", label: "goto after-screenshot" },
        ]);
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/shop/browse.feature",
        scenario: "Browse catalog",
        instanceId: INSTANCE,
        planId: "browse-i0-s0",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });

    const evidenceRoot = join(runsRoot, report.runId, "scenarios", INSTANCE, "alice");
    expect(readFileSync(join(evidenceRoot, "web/network.jsonl"), "utf8")).toBe(NETWORK_JSONL);
    expect(
      report.scenarios[0]?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE),
    ).toEqual([]);
  });
});

describe("the bootstrap-failure path still pulls before teardown", () => {
  it("aProvisionedGangMembersBootArtifactsSurviveASiblingsProvisionFailure", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();
    const INSTANCE = "features-social-invite-i0-eeee5555";
    const PNG = "boot-png-alice";

    provider.onProvision = (client, spec) => {
      // The second member's standup dies, so the scenario takes the
      // bootstrap-failure path, not the step walk.
      if (spec.persona === "bob") throw new Error("bob's microVM failed to boot");
      // The first member did provision, and its daemon wrote artifacts at
      // boot: one readable, one not.
      client.setArtifacts([
        SCREENSHOT_ARTIFACT,
        { id: "web/boot.log", name: "boot.log", kind: "web-console", bytes: 0 },
      ]);
      client.setArtifactContent("web/001-goto.png", PNG);
      // Bytes die with the substrate, as in the happy-path cell.
      const readBeforeTeardown = client.readArtifact.bind(client);
      client.readArtifact = async (id: string) => {
        if (provider.reaped.has(client.sessionId)) {
          throw new Error("storage was reaped with the substrate");
        }
        return readBeforeTeardown(id);
      };
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: INSTANCE,
        planId: "invite-i0-s0",
        steps: [GOTO_STEP],
      }),
      xplan({
        persona: "bob",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: INSTANCE,
        planId: "invite-i0-s1",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });

    expect(report.finalizeStatus).toBe("failed");
    const diagnostics = report.scenarios[0]?.report.diagnostics ?? [];
    expect(diagnostics.some((d) => d.code === GANG_BOOTSTRAP_FAILED_CODE)).toBe(true);

    const evidenceRoot = join(runsRoot, report.runId, "scenarios", INSTANCE, "alice");
    expect(readFileSync(join(evidenceRoot, "web/001-goto.png"), "utf8")).toBe(PNG);
    // Teardown did run, so a pull issued after it would have found only
    // reaped storage.
    expect(provider.reaped.size).toBe(1);

    const pulls = diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE);
    expect(pulls).toHaveLength(1);
    expect(pulls[0]?.message).toContain('"web/boot.log"');
    expect(pulls[0]?.message).not.toContain('"web/001-goto.png"');

    // `evidence-pulled` is the evidence panel's only source (the report
    // carries no evidence block), so a bootstrap failure that pulled bytes
    // must journal it, before scenario-finished.
    const journal = readRunJournal(runEventsPath(runsRoot, report.runId));
    const pulled = journal.filter(
      (e): e is Extract<RunEvent, { kind: "evidence-pulled" }> => e.kind === "evidence-pulled",
    );
    expect(pulled).toHaveLength(1);
    expect(pulled[0]?.scenarioInstanceId).toBe(INSTANCE);
    expect(pulled[0]?.refs).toEqual([{ persona: "alice", path: "web/001-goto.png" }]);
    const kinds = journal.map((e) => e.kind);
    expect(kinds.indexOf("evidence-pulled")).toBeLessThan(kinds.indexOf("scenario-finished"));
    // The unreadable artifact is not announced: the event's claim is bytes.
    expect(foldRunEvents(journal).scenarios[0]?.pulledRefs).toEqual(pulled[0]?.refs);

    expect(existsSync(join(runsRoot, report.runId, "scenarios", INSTANCE, "bob"))).toBe(false);
  });
});

describe("identical relative paths never collide across sessions", () => {
  it("twoScenariosAndATwoPersonaGangKeepEverySessionsBytesInSeparateDirectories", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();

    const A = "features-shop-browse-catalog-i0-aaaa1111";
    const B = "features-shop-checkout-i0-bbbb2222";
    const GANG = "features-social-invite-i0-cccc3333";

    // Every session produces the same relative path with distinct bytes, so an
    // overwrite from scenario-level or run-level scoping goes red here.
    const contentFor = (instanceId: string, persona: string) => `png:${instanceId}:${persona}`;
    provider.onProvision = (client, spec) => {
      const instance = spec.scenarioInstanceId?.split(":").at(-1) ?? "unknown";
      client.setArtifacts([SCREENSHOT_ARTIFACT]);
      client.setArtifactContent("web/001-goto.png", contentFor(instance, spec.persona));
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/shop/browse.feature",
        scenario: "Browse catalog",
        instanceId: A,
        planId: "browse-i0-s0",
        steps: [GOTO_STEP],
      }),
      xplan({
        persona: "alice",
        feature: "features/shop/checkout.feature",
        scenario: "Checkout",
        instanceId: B,
        planId: "checkout-i0-s0",
        steps: [GOTO_STEP],
      }),
      // One scenario instance, one session per persona: both personas produce
      // web/001-goto.png in the same instance.
      xplan({
        persona: "alice",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: "invite-i0-s0",
        steps: [GOTO_STEP],
      }),
      xplan({
        persona: "bob",
        feature: "features/social/invite.feature",
        scenario: "Alice invites Bob",
        instanceId: GANG,
        planId: "invite-i0-s1",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });
    expect(report.finalizeStatus).toBe("passed");

    const sessions: Array<{ instanceId: string; persona: string }> = [
      { instanceId: A, persona: "alice" },
      { instanceId: B, persona: "alice" },
      { instanceId: GANG, persona: "alice" },
      { instanceId: GANG, persona: "bob" },
    ];
    for (const { instanceId, persona } of sessions) {
      const file = join(
        runsRoot,
        report.runId,
        "scenarios",
        instanceId,
        persona,
        "web/001-goto.png",
      );
      expect(readFileSync(file, "utf8")).toBe(contentFor(instanceId, persona));
    }
  });
});

describe("a pull failure is a named-ref diagnostic, never silence", () => {
  it("namesEachAbsentRefWhileLandedFilesStayResolvable", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();
    const INSTANCE = "features-shop-browse-catalog-i0-dddd4444";

    provider.onProvision = (client) => {
      client.setArtifacts([
        SCREENSHOT_ARTIFACT,
        { id: "web/001-goto.html", name: "001-goto.html", kind: "web-dom", bytes: 0 },
      ]);
      client.setArtifactContent("web/001-goto.png", "png-bytes");
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/shop/browse.feature",
        scenario: "Browse catalog",
        instanceId: INSTANCE,
        planId: "browse-i0-s0",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });

    // An evidence gap does not flip the business verdict.
    expect(report.finalizeStatus).toBe("passed");
    const diagnostics =
      report.scenarios[0]?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE) ??
      [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.html"');
    expect(diagnostics[0]?.message).not.toContain('"web/001-goto.png"');

    const evidenceRoot = join(runsRoot, report.runId, "scenarios", INSTANCE, "alice");
    expect(readFileSync(join(evidenceRoot, "web/001-goto.png"), "utf8")).toBe("png-bytes");
    expect(existsSync(join(evidenceRoot, "web/001-goto.html"))).toBe(false);
  });

  it("aRefRecordedOnAStepButAbsentFromAStaleListingIsANamedGapNeverSilence", async () => {
    const { orch, provider } = makeOrch();
    const runsRoot = makeRunsRoot();
    const INSTANCE = "features-shop-browse-catalog-i0-ffff6666";

    provider.onProvision = (client) => {
      // The step's envelope records a screenshot ref, but the session's artifact
      // listing never catches up (the real client's post-invoke refresh and its
      // poll both swallow transient failures). The listing does not throw.
      // Deliberately no setArtifacts/setArtifactContent: the listing is empty.
      client.invokeImpl = async () =>
        completedEnvelope({ ok: true }, [
          { kind: "screenshot", path: "web/001-goto.png", label: "goto after-screenshot" },
        ]);
    };

    const plans = [
      xplan({
        persona: "alice",
        feature: "features/shop/browse.feature",
        scenario: "Browse catalog",
        instanceId: INSTANCE,
        planId: "browse-i0-s0",
        steps: [GOTO_STEP],
      }),
    ];
    const { report } = await runPlans(plans, { orchestrator: orch, baseUrl: BASE, runsRoot });

    expect(report.finalizeStatus).toBe("passed");
    const pulls =
      report.scenarios[0]?.report.diagnostics.filter((d) => d.code === EVIDENCE_PULL_FAILED_CODE) ??
      [];
    expect(pulls).toHaveLength(1);
    expect(pulls[0]?.message).toContain('"web/001-goto.png"');
    const evidenceRoot = join(runsRoot, report.runId, "scenarios", INSTANCE, "alice");
    expect(existsSync(join(evidenceRoot, "web/001-goto.png"))).toBe(false);
  });
});

describe("the pull reports what LANDED, not what was asked for", () => {
  it("landedNamesOnlyRefsWithBytesOnDiskSoTheCallerCannotAnnounceAnAbsentFile", async () => {
    // `landed` feeds the runner's `evidence-pulled` event, whose contract is
    // bytes in the run directory. A result that echoed the listing would
    // announce every ref of a failed pull as present.
    const runsRoot = makeRunsRoot();
    const { diagnostics, landed } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [
          SCREENSHOT_ARTIFACT,
          { id: "web/001-goto.html", name: "001-goto.html", kind: "web-dom", bytes: 0 },
        ],
        readSessionArtifact: async (_sessionId, artifactId) => {
          if (artifactId === "web/001-goto.html") throw new Error("read failed mid-pull");
          return new TextEncoder().encode("png-bytes");
        },
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      expectedRefs: new Map([["alice", new Set(["web/001-goto.png", "web/001-goto.html"])]]),
    });

    expect(diagnostics).toHaveLength(1);
    expect([...(landed.get("alice") ?? [])]).toEqual(["web/001-goto.png"]);
    expect(
      existsSync(join(runsRoot, "run_x", "scenarios", "inst-1", "alice", "web/001-goto.png")),
    ).toBe(true);
    expect(
      existsSync(join(runsRoot, "run_x", "scenarios", "inst-1", "alice", "web/001-goto.html")),
    ).toBe(false);
  });

  it("aWholeSessionThatCouldNotBeEnumeratedLandsNothing", async () => {
    const runsRoot = makeRunsRoot();
    const { landed } = await pullScenarioEvidence({
      source: {
        sessionArtifacts() {
          throw new Error("daemon connection lost");
        },
        readSessionArtifact: async () => new Uint8Array(),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      expectedRefs: new Map([["alice", new Set(["web/001-goto.png"])]]),
    });
    expect(landed.size).toBe(0);
  });
});

function rePull(args: {
  runsRoot: string;
  artifacts: DaemonArtifact[];
  read: (artifactId: string) => Promise<Uint8Array>;
  listing?: () => never;
  expectedRefs?: ReadonlySet<string>;
  /**
   * Defaults to the same session every time: a resumed run re-entering its
   * own pull. A different value models the scenario instance running again on
   * a fresh session, whose refs reuse the same ids for different captures.
   */
  sessionId?: string;
  retry?: Partial<EvidencePullRetryPolicy>;
}): Promise<{ diagnostics: Diagnostic[]; landed: Map<string, Set<string>> }> {
  return pullScenarioEvidence({
    source: {
      sessionArtifacts: args.listing ?? (() => args.artifacts),
      readSessionArtifact: async (_sessionId, artifactId) => args.read(artifactId),
    },
    runsRoot: args.runsRoot,
    runId: "run_resume",
    scenarioInstanceId: "inst-1",
    sessions: new Map([["alice", args.sessionId ?? "sid_a"]]),
    ...(args.expectedRefs !== undefined
      ? { expectedRefs: new Map([["alice", args.expectedRefs]]) }
      : {}),
    // Deterministic time: the backoff must never be a real sleep in a unit test.
    retry: { sleep: async () => undefined, ...args.retry },
  });
}

/** Records what the sink would have waited, so the backoff is asserted without a real sleep. */
function sleepRecorder(): { delays: number[]; sleep: (ms: number) => Promise<void> } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms);
    },
  };
}

const LOG_ID = "subproc/000-cmd.log";
const FULL = "line-1\nline-2\nline-3\n";
/** The listing's declared size must track the bytes served, as the daemon's statSync does. */
function logArtifact(bytes: string): DaemonArtifact {
  return { id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: bytes.length };
}
function landedPath(runsRoot: string, refPath = LOG_ID): string {
  return join(runsRoot, "run_resume", "scenarios", "inst-1", "alice", refPath);
}

describe("re-entering a run is monotone: a second pull can only add bytes", () => {
  it("aRePullServingTruncatedBytesNeverClobbersTheLandedCopy", async () => {
    // A session dying mid-flush answers the re-pull with a short read.
    // Overwriting the good copy would be silent: the ref still resolves, to
    // fewer bytes.
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);

    const truncated = "line-1\n";
    const { diagnostics, landed } = await rePull({
      runsRoot,
      // Declared size moves with the truncated read, so the size short circuit
      // cannot be what saves this: the bytes are fetched and then refused.
      artifacts: [logArtifact(truncated)],
      read: async () => encode(truncated),
    });

    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
  });

  it("aRePullOfAGrownAppendOnlyChannelPicksUpTheNewBytes", async () => {
    // Why "skip anything already on disk" is not the rule: subproc transcripts
    // and the ambient network.jsonl are append-only, so a re-pull of a channel
    // that grew must land the longer transcript.
    const runsRoot = makeRunsRoot();
    const short = "line-1\n";
    await rePull({ runsRoot, artifacts: [logArtifact(short)], read: async () => encode(short) });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(short);

    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [logArtifact(FULL)],
      read: async () => encode(FULL),
    });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
    expect(diagnostics).toEqual([]);
  });

  it("aRePullDoesNotRefetchAFileWhoseDeclaredSizeMatchesTheCopyOnDisk", async () => {
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });

    let reads = 0;
    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [logArtifact(FULL)],
      read: async () => {
        reads++;
        return encode(FULL);
      },
    });
    expect(reads).toBe(0);
    expect(diagnostics).toEqual([]);
    // Not fetched is still landed: the bytes are in the run directory, which
    // is the only thing the `evidence-pulled` event claims.
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
  });

  it("aReadFailureOverAnAlreadyPulledRefIsNotAGapDiagnostic", async () => {
    // On a backend that reaps its storage with the substrate, every read
    // rejects after teardown. The bytes are still on disk, so a diagnostic
    // claiming no bytes under the run directory would contradict it.
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });

    const { diagnostics, landed } = await rePull({
      runsRoot,
      // Declared size differs (a stale cache), so the short circuit is bypassed
      // and the read is genuinely attempted.
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 999 }],
      read: async () => {
        throw new Error("storage was reaped with the substrate");
      },
    });
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
  });

  it("aRecordedRefTheListingOmitsButAnEarlierPullLandedIsNotReDiagnosed", async () => {
    // The stale-listing cross-check reconciles against disk, not the listing
    // alone: on re-entry the listing is empty and the ref is already pulled, so
    // re-reporting it would be a phantom gap.
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [],
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID]),
    });
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
  });

  it("aListingThatRejectsOnReEntryIsNeverSilentEvenWhenEveryRecordedRefIsOnDisk", async () => {
    // "Every recorded ref resolves" is not "nothing was lost". The cli
    // executor's transcript declares `evidence: {}` and `web/network.jsonl` is
    // ambient, so neither is named by any step outcome and both are visible
    // only through the listing that just rejected. A clean report here would
    // assert a completeness this pull cannot know.
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [],
      listing: () => {
        throw new Error("daemon connection lost");
      },
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain("could not be enumerated");
    expect(diagnostics[0]?.message).toContain("daemon connection lost");
    expect(diagnostics[0]?.message).toContain("resolves under the run directory");
    expect(diagnostics[0]?.message).not.toContain("no bytes under the run directory");
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
  });

  it("aListingThatRejectsOnReEntryStillNamesTheRefsNoPullEverLanded", async () => {
    const runsRoot = makeRunsRoot();
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [],
      listing: () => {
        throw new Error("daemon connection lost");
      },
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID, "web/001-goto.png"]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("could not be enumerated");
    // This same pull publishes LOG_ID as landed, so the diagnostic must name
    // only the one ref that has no bytes, not the whole session.
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.png"');
    expect(diagnostics[0]?.message).not.toContain(LOG_ID);
    expect(diagnostics[0]?.message).toContain("this recorded ref has no bytes");
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
  });
});

// Ref ids restart per session while the destination (run + scenario instance +
// persona) is stable across attempts, so a re-entered scenario on a fresh
// session serves different content under the same id. Weighing that by length
// would publish an abandoned attempt's bytes as this run's evidence.

describe("a re-entry on a NEW session replaces the earlier attempt's bytes", () => {
  async function firstAttempt(runsRoot: string): Promise<void> {
    await rePull({ runsRoot, artifacts: [logArtifact(FULL)], read: async () => encode(FULL) });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
  }

  it("aShorterCaptureFromANewSessionWinsOverTheAbandonedAttemptsLongerOne", async () => {
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);

    // Shorter and different under the same id: the monotone rule would keep
    // attempt 1's bytes and still report the ref as landed.
    const rerun = "shorter\n";
    expect(rerun.length).toBeLessThan(FULL.length);
    const { diagnostics, landed } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(rerun)],
      read: async () => encode(rerun),
    });

    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(rerun);
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
  });

  it("aNewSessionsSameSizedCaptureIsStillRefetchedBecauseSizeProvesNothing", async () => {
    // Equal length across two different sessions is not evidence of equal
    // content, so skipping the fetch would keep the abandoned attempt's file
    // forever.
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);

    const sameLength = FULL.replace("line-1", "LINE-9");
    expect(sameLength.length).toBe(FULL.length);
    let reads = 0;
    const { diagnostics } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(sameLength)],
      read: async () => {
        reads++;
        return encode(sameLength);
      },
    });
    expect(reads).toBe(1);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(sameLength);
    expect(diagnostics).toEqual([]);
  });

  it("aNewSessionThatCannotRefreshKeepsTheBytesAndNamesThemAsTheEarlierSessions", async () => {
    // The bytes still resolve, so "no bytes under the run directory" would be
    // false, but they belong to a session this run abandoned.
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(FULL)],
      read: async () => {
        throw new Error("storage was reaped with the substrate");
      },
    });

    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
    expect(diagnostics[0]?.message).toContain("may be stale");
    expect(diagnostics[0]?.message).toContain("sid_a");
    expect(diagnostics[0]?.message).not.toContain("no bytes under the run directory");
  });

  it("aRecordedRefTheNewSessionsListingOmitsIsRescuedFromDiskButNamedAsStale", async () => {
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [],
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID]),
    });
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("may be stale");
  });

  it("anEmptyReadFromANewSessionNeverClobbersTheEarlierAttemptsBytes", async () => {
    // An empty read is the unflushed/dying-guest shape, not content. Renaming
    // zero bytes over the earlier attempt's complete capture would destroy the
    // only copy and still announce the ref as landed.
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 0 }],
      read: async () => encode(""),
    });

    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("may be stale");
    expect(diagnostics[0]?.message).toContain("sid_a");
    expect(diagnostics[0]?.message).toContain("empty read");
  });

  it("aRefANewSessionCouldNotRefreshIsStillNamedAsTheEarlierSessionsOnALaterPull", async () => {
    // Ownership is per ref, not per persona. The fresh session re-serves one
    // of the persona's refs and cannot serve the other. A persona-wide record
    // would credit sid_b with both at pull 2, and this third pull would then
    // publish sid_a's abandoned bytes as sid_b's evidence.
    const runsRoot = makeRunsRoot();
    const OTHER_ID = "subproc/001-other.log";
    const other = (bytes: string): DaemonArtifact => ({
      id: OTHER_ID,
      name: "001-other.log",
      kind: "subproc-log",
      bytes: bytes.length,
    });
    await rePull({
      runsRoot,
      artifacts: [logArtifact(FULL), other(FULL)],
      read: async () => encode(FULL),
    });

    const refreshed = "attempt-2\n";
    const unreadable = async (id: string): Promise<Uint8Array> => {
      if (id === OTHER_ID) throw new Error("storage was reaped with the substrate");
      return encode(refreshed);
    };
    const second = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(refreshed), other(FULL)],
      read: unreadable,
    });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(refreshed);
    expect(second.diagnostics).toHaveLength(1);
    expect(second.diagnostics[0]?.message).toContain(`"${OTHER_ID}"`);

    const third = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(refreshed), other(FULL)],
      read: unreadable,
    });
    expect([...(third.landed.get("alice") ?? [])].sort()).toEqual([LOG_ID, OTHER_ID]);
    expect(third.diagnostics).toHaveLength(1);
    expect(third.diagnostics[0]?.message).toContain(`"${OTHER_ID}"`);
    expect(third.diagnostics[0]?.message).toContain("may be stale");
    expect(third.diagnostics[0]?.message).toContain("sid_a");
    expect(third.diagnostics[0]?.message).not.toContain(`"${LOG_ID}"`);
    expect(readFileSync(landedPath(runsRoot, OTHER_ID), "utf8")).toBe(FULL);
  });

  it("ownershipFollowsTheBytesSoASecondReEntryIsMonotoneAgain", async () => {
    // Once the new session's bytes are on disk, the root is its root: its own
    // re-pull is monotone again, and a truncated read from the dying new
    // session must not clobber what it just landed.
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);
    const rerun = "attempt-2-full\n";
    await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(rerun)],
      read: async () => encode(rerun),
    });

    const truncated = "att";
    const { diagnostics } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(truncated)],
      read: async () => encode(truncated),
    });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(rerun);
    expect(diagnostics).toEqual([]);
  });

  it("aDirectoryWrittenBeforeAnyOwnerWasRecordedKeepsTheConservativeMonotoneRule", async () => {
    // An evidence root from an older Attest (or one whose bookkeeping write
    // failed) says nothing about which session filled it. Guessing "foreign"
    // would let a truncated read clobber good evidence, so unknown reads as
    // same-session.
    const runsRoot = makeRunsRoot();
    await firstAttempt(runsRoot);
    rmSync(join(runsRoot, "run_resume", "scenarios", "inst-1", ".attest-evidence-pull.json"));

    const truncated = "line-1\n";
    const { diagnostics } = await rePull({
      runsRoot,
      sessionId: "sid_b",
      artifacts: [logArtifact(truncated)],
      read: async () => encode(truncated),
    });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
    expect(diagnostics).toEqual([]);
  });

  it("aRefNamedForAnObjectPrototypeMemberIsNotMistakenForAnotherSessionsBytes", async () => {
    // A ref path is an artifact id the guest chose, and it indexes the
    // ownership record. On a prototype-bearing object a ref named "toString"
    // resolves to a function, which the sink would read as another session
    // owning the bytes, skipping the monotone floor.
    const runsRoot = makeRunsRoot();
    const inherited = (bytes: string): DaemonArtifact => ({
      id: "toString",
      name: "toString",
      kind: "subproc-log",
      bytes: bytes.length,
    });
    await rePull({ runsRoot, artifacts: [inherited(FULL)], read: async () => encode(FULL) });
    expect(readFileSync(landedPath(runsRoot, "toString"), "utf8")).toBe(FULL);
    rmSync(join(runsRoot, "run_resume", "scenarios", "inst-1", ".attest-evidence-pull.json"));

    const truncated = "line-1\n";
    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [inherited(truncated)],
      read: async () => encode(truncated),
    });
    expect(readFileSync(landedPath(runsRoot, "toString"), "utf8")).toBe(FULL);
    expect(diagnostics).toEqual([]);
  });

  it("aRefNamedDunderProtoIsStillReadBackAsThisSessionsOwnBytes", async () => {
    // `JSON.parse` yields "__proto__" as an own key, so rebuilding the sidecar
    // on a plain object routes the assignment through Object.prototype's
    // setter: the entry vanishes, and the next lookup of that ref path returns
    // Object.prototype itself, a "foreign owner" that skips the monotone floor.
    const runsRoot = makeRunsRoot();
    const proto = (bytes: string): DaemonArtifact => ({
      id: "__proto__",
      name: "__proto__",
      kind: "subproc-log",
      bytes: bytes.length,
    });
    await rePull({ runsRoot, artifacts: [proto(FULL)], read: async () => encode(FULL) });
    // Parsed, not string-matched. The Zod pass validates the wire shape only;
    // its output is not used, because `z.record(...).parse` rebuilds the
    // object and drops "__proto__" as an own key.
    const sidecar = readFileSync(
      join(runsRoot, "run_resume", "scenarios", "inst-1", ".attest-evidence-pull.json"),
      "utf8",
    );
    const owners = JSON.parse(sidecar) as Record<string, Record<string, string>>;
    const sidecarSchema = z.record(z.string(), z.record(z.string(), z.string()));
    expect(sidecarSchema.safeParse(owners).success).toBe(true);
    const byRef = owners.alice;
    expect(byRef).toBeDefined();
    expect(Object.hasOwn(byRef as object, "__proto__")).toBe(true);
    // Own-descriptor read, not property access: `.__proto__` is the accessor.
    expect(Object.getOwnPropertyDescriptor(byRef, "__proto__")?.value).toBe("sid_a");

    const truncated = "line-1\n";
    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [proto(truncated)],
      read: async () => encode(truncated),
    });
    expect(readFileSync(landedPath(runsRoot, "__proto__"), "utf8")).toBe(FULL);
    expect(diagnostics).toEqual([]);
  });
});

// An unflushed read leaves an empty file at the ref's path. Treating it as
// bytes an earlier pull landed suppresses the gap diagnostic and publishes a
// ref a reader opens to nothing.

describe("an empty file at a ref's path never counts as evidence an earlier pull landed", () => {
  /**
   * The session lists the screenshot at zero bytes (the daemon stats it
   * mid-flush) and serves an empty read, so a zero-byte file is all that lands.
   */
  async function pullUnflushedEmpty(runsRoot: string): Promise<void> {
    await rePull({
      runsRoot,
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 0 }],
      read: async () => encode(""),
    });
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe("");
  }

  it("anEmptyReadIsMirroredButNeverAnnouncedAsLandedAndIsNamedAsTheGapItIs", async () => {
    // The bytes the guest serves are still mirrored (a channel can be
    // legitimately empty, and a re-pull may grow it), but the ref must not be
    // announced.
    const runsRoot = makeRunsRoot();
    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 0 }],
      read: async () => encode(""),
    });

    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe("");
    expect(landed.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
    expect(diagnostics[0]?.message).toContain("no bytes under the run directory");
  });

  it("aReadFailureOverAnEmptyEarlierCopyIsStillAGapDiagnostic", async () => {
    const runsRoot = makeRunsRoot();
    await pullUnflushedEmpty(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 5000 }],
      read: async () => {
        throw new Error("ECONNRESET: daemon connection reset by peer");
      },
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
    expect(diagnostics[0]?.message).toContain("no bytes under the run directory");
    expect(landed.size).toBe(0);
  });

  it("aStaleListingOverAnEmptyEarlierCopyIsStillAGapDiagnostic", async () => {
    const runsRoot = makeRunsRoot();
    await pullUnflushedEmpty(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [],
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("artifact listing never named it");
    expect(landed.size).toBe(0);
  });

  it("aListingThatRejectsOverAnEmptyEarlierCopyIsStillAGapDiagnostic", async () => {
    const runsRoot = makeRunsRoot();
    await pullUnflushedEmpty(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [],
      listing: () => {
        throw new Error("daemon connection lost");
      },
      read: async () => encode(""),
      expectedRefs: new Set([LOG_ID]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
    expect(landed.size).toBe(0);
  });

  it("aReEntryOverAnEmptyCopyRefetchesTheBytesEvenWhenTheDeclaredSizeMatches", async () => {
    // The size short circuit must not fire on 0 === 0: the empty file is
    // what the re-pull is there to replace, and a listing whose stat raced the
    // flush declares zero for bytes that already exist.
    const runsRoot = makeRunsRoot();
    await pullUnflushedEmpty(runsRoot);

    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [{ id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: 0 }],
      read: async () => encode(FULL),
    });
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(FULL);
  });

  it("aWriteFailureOverAnEmptyEarlierCopyIsStillAGapDiagnostic", async () => {
    const runsRoot = makeRunsRoot();
    await pullUnflushedEmpty(runsRoot);

    // The read succeeds; the host write does not (ENOSPC).
    writeFailure.failPathsContaining = "000-cmd.log";
    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [logArtifact(FULL)],
      read: async () => encode(FULL),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("ENOSPC");
    expect(landed.size).toBe(0);
    writeFailure.failPathsContaining = undefined;
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe("");
  });
});

describe("a transient read is retried before the ref degrades to a diagnostic", () => {
  it("aTransientReadFailureIsRetriedAndTheBytesStillLand", async () => {
    const runsRoot = makeRunsRoot();
    let reads = 0;
    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [logArtifact("ok")],
      read: async () => {
        reads++;
        if (reads < 3) throw new Error("ECONNRESET: daemon connection reset by peer");
        return encode("ok");
      },
    });
    expect(reads).toBe(3);
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe("ok");
  });

  it("aTransientFailureThatOutlastsTheRetriesNamesTheRefAndTheAttemptCount", async () => {
    const runsRoot = makeRunsRoot();
    let reads = 0;
    const { diagnostics, landed } = await rePull({
      runsRoot,
      artifacts: [logArtifact("ok")],
      read: async () => {
        reads++;
        throw new Error("ECONNRESET: daemon connection reset by peer");
      },
    });
    expect(reads).toBe(3);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
    // The backend's own message survives the retry loop verbatim: a
    // "retries exhausted" summary would mask the fault.
    expect(diagnostics[0]?.message).toContain("ECONNRESET");
    expect(diagnostics[0]?.message).toContain("after 3 attempts");
    expect(landed.size).toBe(0);
  });

  it("theRetriesAreSPACEDByTheDefaultBackoffAndItsLastDelayIsReused", async () => {
    // Assert the spacing, not just that a retry happened: three reads fired
    // inside one microtask turn all fail for the same reason, and the wait is
    // the only reason `sleep` is injectable. `backoffMs` is left at the default
    // on purpose: shipping it empty, or dropping the sleep call, must be red.
    const runsRoot = makeRunsRoot();
    const clock = sleepRecorder();
    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [logArtifact("ok")],
      read: async () => {
        throw new Error("ECONNRESET: daemon connection reset by peer");
      },
      // One more attempt than the default backoff table has entries, so the
      // "last value reused" rule the policy documents is exercised.
      retry: { attempts: 4, sleep: clock.sleep },
    });
    expect(diagnostics).toHaveLength(1);
    expect(clock.delays).toEqual([50, 200, 200]);
    expect(clock.delays).toEqual([
      DEFAULT_EVIDENCE_PULL_RETRY.backoffMs[0],
      DEFAULT_EVIDENCE_PULL_RETRY.backoffMs[1],
      DEFAULT_EVIDENCE_PULL_RETRY.backoffMs[1],
    ]);
  });

  it("aReadThatSucceedsFirstTimeNeverWaits", async () => {
    // A sink that slept on the happy path would add (files × delay) to every
    // teardown.
    const runsRoot = makeRunsRoot();
    const clock = sleepRecorder();
    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [logArtifact("ok")],
      read: async () => encode("ok"),
      retry: { sleep: clock.sleep },
    });
    expect(diagnostics).toEqual([]);
    expect(clock.delays).toEqual([]);
  });

  it("aPermanentFaultIsNotRetriedAndKeepsTheBackendsOwnMessage", async () => {
    // A named terminal fault ("the session has no artifact X") cannot become
    // true on a second attempt: retrying it only delays the diagnostic and
    // burns the budget the transient failures behind it need.
    const runsRoot = makeRunsRoot();
    const clock = sleepRecorder();
    let reads = 0;
    const { diagnostics } = await rePull({
      runsRoot,
      artifacts: [logArtifact("ok")],
      retry: { sleep: clock.sleep },
      read: async () => {
        reads++;
        // Built through the public helper so the classifier is tested against the
        // shape every adapter's fault takes (AttestError), not a look-alike.
        throw AttestError.of(
          offense(
            "attest.backend.shuru.unknown-artifact",
            `the session has no artifact "${LOG_ID}"`,
            "sid_a",
          ),
        );
      },
    });
    expect(reads).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("the session has no artifact");
    expect(diagnostics[0]?.message).not.toContain("attempts");
    expect(clock.delays).toEqual([]);
  });

  it("theRetryBudgetIsSharedAcrossTheScenarioPullSoAWholesaleOutageDegradesFast", async () => {
    // Per-file retries alone multiply the backoff by the file count while
    // teardown waits: a dead session with many artifacts would retry every one
    // of them. The budget is spent by the first few files; the rest degrade on
    // their first attempt.
    const runsRoot = makeRunsRoot();
    const artifacts: DaemonArtifact[] = Array.from({ length: 10 }, (_, i) => ({
      id: `subproc/${String(i).padStart(3, "0")}-cmd.log`,
      name: `${String(i).padStart(3, "0")}-cmd.log`,
      kind: "subproc-log",
      bytes: 2,
    }));
    let reads = 0;
    const clock = sleepRecorder();
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => artifacts,
        readSessionArtifact: async () => {
          reads++;
          throw new Error("ECONNRESET: daemon connection reset by peer");
        },
      },
      runsRoot,
      runId: "run_resume",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      retry: { sleep: clock.sleep },
    });
    expect(diagnostics).toHaveLength(10);
    // The extra attempts are capped by the pull-wide budget, not by
    // (files × attempts): 10 first attempts + the default budget of 6 retries.
    expect(reads).toBe(10 + DEFAULT_EVIDENCE_PULL_RETRY.budget);
    // Teardown pays one backoff per retry actually spent (6).
    expect(clock.delays).toEqual([50, 200, 50, 200, 50, 200]);
    expect(clock.delays).toHaveLength(DEFAULT_EVIDENCE_PULL_RETRY.budget);
  });
});

describe("the sink is driven by the session's listing, never by its own channel list", () => {
  it("aChannelThisFileHasNeverHeardOfIsPulledLikeAnyOther", async () => {
    // The channel table lives once, in daemon.ts. Add a `kind` allowlist to
    // the sink and this goes red.
    const runsRoot = makeRunsRoot();
    const body = '{"url":"https://sut.example/api"}\n';
    const { diagnostics, landed } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [
          {
            id: "web/network.jsonl",
            name: "network.jsonl",
            kind: "web-network",
            bytes: body.length,
          },
        ],
        readSessionArtifact: async () => encode(body),
      },
      runsRoot,
      runId: "run_resume",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      expectedRefs: new Map([["alice", new Set(["web/network.jsonl"])]]),
    });
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual(["web/network.jsonl"]);
    expect(readFileSync(landedPath(runsRoot, "web/network.jsonl"), "utf8")).toBe(body);
  });
});

describe("pullScenarioEvidence guards its untrusted inputs", () => {
  it("aListingThatRejectsBecomesASessionLevelDiagnosticNotAThrow", async () => {
    const runsRoot = makeRunsRoot();
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts() {
          throw new Error("daemon connection lost");
        },
        readSessionArtifact: async () => new Uint8Array(),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      // The one consolidated diagnostic naming the unresolved refs already covers
      // them: the expected-ref cross-check must not add a diagnostic per ref.
      expectedRefs: new Map([["alice", new Set(["web/001-goto.png"])]]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain("sid_a");
    expect(diagnostics[0]?.message).toContain("daemon connection lost");
  });

  it("anExpectedRefTheListingNamesIsNeverDoubleDiagnosed", async () => {
    const runsRoot = makeRunsRoot();
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => {
          throw new Error("read failed mid-pull");
        },
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      expectedRefs: new Map([["alice", new Set(["web/001-goto.png"])]]),
    });
    // The listed-but-failed pull already carries its own named diagnostic; the
    // expected-ref cross-check adds nothing for a ref the listing did name.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.png"');
    expect(diagnostics[0]?.message).toContain("read failed mid-pull");
  });

  it("aTraversalShapedArtifactIdIsRefusedAndNeverBecomesAWritePath", async () => {
    const runsRoot = makeRunsRoot();
    const evil = "../../escape.log";
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [{ id: evil, name: "escape.log", kind: "subproc-log", bytes: 5 }],
        readSessionArtifact: async () => new TextEncoder().encode("pwned"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain(`"${evil}"`);
    expect(existsSync(join(runsRoot, "escape.log"))).toBe(false);
    expect(existsSync(join(runsRoot, "run_x", "escape.log"))).toBe(false);
    expect(existsSync(join(runsRoot, "run_x", "scenarios", "inst-1", "alice", evil))).toBe(false);
  });

  it("aTraversalShapedScenarioInstanceIdRefusesTheWholePullWithADiagnostic", async () => {
    // runId and scenarioInstanceId also become write-path segments, and an
    // unsafe value poisons every session's destination, so the whole pull is
    // refused.
    const runsRoot = makeRunsRoot();
    let reads = 0;
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => {
          reads++;
          return new TextEncoder().encode("png");
        },
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "../../../x",
      sessions: new Map([["alice", "sid_a"]]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain('scenarioInstanceId "../../../x"');
    expect(reads).toBe(0);
    expect(existsSync(join(runsRoot, "run_x"))).toBe(false);
  });

  it("aMidWriteFailureLeavesNoPartialBytesAtTheRefPathAndNoTempLitter", async () => {
    // Report consumers resolve EvidenceRefs without reading diagnostics, so a
    // half-written file at the ref's path is the worst shape a pull failure
    // can take.
    const runsRoot = makeRunsRoot();
    writeFailure.failPathsContaining = "001-goto.png";
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => new TextEncoder().encode("png-bytes"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.png"');
    expect(diagnostics[0]?.message).toContain("injected mid-write");
    const webDir = join(runsRoot, "run_x", "scenarios", "inst-1", "alice", "web");
    expect(existsSync(join(webDir, "001-goto.png"))).toBe(false);
    expect(readdirSync(webDir)).toEqual([]);
  });

  it("aSymlinkedDirectoryUnderThePersonaRootNeverCarriesTheWriteOutOfTheRunsRoot", async () => {
    // A lexical id check cannot see this: `web/network.jsonl` is a valid
    // relative path, and `mkdir`, `writeFile` and `rename` all follow a `web`
    // symlink planted under the persona root. Containment has to be asked of
    // the filesystem, not of the string.
    const runsRoot = makeRunsRoot();
    const outside = makeRunsRoot();
    writeFileSync(join(outside, "network.jsonl"), "victim");
    const personaRoot = join(runsRoot, "run_x", "scenarios", "inst-1", "alice");
    mkdirSync(personaRoot, { recursive: true });
    symlinkSync(outside, join(personaRoot, "web"), "dir");

    const pull = {
      source: {
        sessionArtifacts: () => [
          { id: "web/network.jsonl", name: "network.jsonl", kind: "web-network", bytes: 5 },
        ],
        readSessionArtifact: async () => encode("pwned-bytes"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
    };
    const { diagnostics, landed } = await pullScenarioEvidence(pull);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain('"web/network.jsonl"');
    expect(diagnostics[0]?.message).toContain("runs root");
    expect(readFileSync(join(outside, "network.jsonl"), "utf8")).toBe("victim");
    expect(readdirSync(outside)).toEqual(["network.jsonl"]);
    expect(landed.size).toBe(0);

    // With a real directory at the same path the identical pull lands the
    // bytes: the refusal is the symlink, not the channel or the id.
    rmSync(join(personaRoot, "web"));
    const again = await pullScenarioEvidence(pull);
    expect(again.diagnostics).toEqual([]);
    expect(readFileSync(join(personaRoot, "web", "network.jsonl"), "utf8")).toBe("pwned-bytes");
  });

  it("bytesBehindASymlinkedAncestorAreNeverRescuedAsAlreadyPulled", async () => {
    // The read side: a symlinked ancestor would make the recorded-ref
    // reconciliation answer yes about a file that is not under the run
    // directory, announcing someone else's bytes as this run's evidence.
    const runsRoot = makeRunsRoot();
    const outside = makeRunsRoot();
    writeFileSync(join(outside, "001-goto.png"), "not-this-run's-evidence");
    const personaRoot = join(runsRoot, "run_x", "scenarios", "inst-1", "alice");
    mkdirSync(personaRoot, { recursive: true });
    symlinkSync(outside, join(personaRoot, "web"), "dir");

    const { diagnostics, landed } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [],
        readSessionArtifact: async () => new Uint8Array(),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
      expectedRefs: new Map([["alice", new Set(["web/001-goto.png"])]]),
    });

    expect(landed.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.png"');
    expect(diagnostics[0]?.message).toContain("no bytes under the run directory");
  });

  it("aSymlinkAtTheRefsOwnPathPointingOutsideIsRefusedAndNeverWrittenThrough", async () => {
    // The final component is the planted link. `stat` would measure whatever
    // it points at, letting an outside file decide the monotone rules, and a
    // write to the temp-then-rename path would still touch it. Containment is
    // asked of the whole path, so this is refused like a symlinked ancestor.
    const runsRoot = makeRunsRoot();
    const outside = makeRunsRoot();
    const victim = join(outside, "victim.png");
    writeFileSync(victim, "a-much-longer-victim-file");
    const webDir = join(runsRoot, "run_x", "scenarios", "inst-1", "alice", "web");
    mkdirSync(webDir, { recursive: true });
    symlinkSync(victim, join(webDir, "001-goto.png"));

    const { diagnostics, landed } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => encode("png"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('"web/001-goto.png"');
    expect(landed.size).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("a-much-longer-victim-file");
    expect(readdirSync(outside)).toEqual(["victim.png"]);

    // Drop the planted link and the same pull lands the bytes.
    rmSync(join(webDir, "001-goto.png"));
    const again = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => encode("png"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["alice", "sid_a"]]),
    });
    expect(again.diagnostics).toEqual([]);
    expect(readFileSync(join(webDir, "001-goto.png"), "utf8")).toBe("png");
  });

  it("anUnsafePersonaSegmentSkipsThePullWithADiagnostic", async () => {
    // Programmatic plan builders bypass the compiler schema's persona
    // constraint; the sink must still never write through an unsafe segment.
    const runsRoot = makeRunsRoot();
    const { diagnostics } = await pullScenarioEvidence({
      source: {
        sessionArtifacts: () => [SCREENSHOT_ARTIFACT],
        readSessionArtifact: async () => new TextEncoder().encode("png"),
      },
      runsRoot,
      runId: "run_x",
      scenarioInstanceId: "inst-1",
      sessions: new Map([["../alice", "sid_a"]]),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('persona "../alice"');
    expect(existsSync(join(runsRoot, "run_x", "scenarios", "alice"))).toBe(false);
  });
});
