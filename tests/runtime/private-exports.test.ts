// Leak checks count occurrences and never print the value.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";

import {
  type RunPlanStep,
  flattenScenarioOperations,
  parseRunEvent,
  parseRunPlanV1,
  parseRunSpecV2,
  parseRuntimeEnvelope,
} from "../../src/contracts/index.js";
import {
  type AnyInteractionAction,
  type DaemonClient,
  type ExecutorOutcome,
  type ExpandedRunPlan,
  type JsonObject,
  type RawOf,
  type RunReport,
  type RuntimeEnvelope,
  type VerbContext,
  createCliExecutor,
  createDaemonSession,
  parseRunReport,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import { asFactory, makeManifest, makeModules, manualScheduler } from "./harness.js";
import { FakeProvider, completedEnvelope } from "./orchestrator/fake-provider.js";

// Opaque on purpose: no credential shape matches it, so only value masking can
// hide it. It contains COLLIDE, an approved secret of every session below.
const COLLIDE = "Zq7x";
const TAIL = "opaque-4f19c2b8";
const TOKEN = `join-${COLLIDE}-${TAIL}`;

// Counts raw bytes: the token whole, or the remainder a partial mask leaves.
function leaks(text: string): number {
  return text.split(TOKEN).length - 1 + (text.split(TAIL).length - 1);
}

function wire(envelope: RuntimeEnvelope | readonly RuntimeEnvelope[]): string {
  const raw = JSON.stringify(envelope);
  const parsed: unknown = JSON.parse(raw);
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) parseRuntimeEnvelope(item);
  return raw;
}

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
const daemons: DaemonClient[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.dispose();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const echoExecutor = asFactory(() => ({
  id: "probe",
  async execute<A extends AnyInteractionAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
    const echo = String((action.payload as { echo?: unknown }).echo ?? "");
    return {
      status: "completed",
      raw: {},
      diagnostics: [{ severity: "info", code: "probe.ladder", message: `sent ${echo}` }],
    } as ExecutorOutcome<RawOf<A>>;
  },
}));

const roomVerbs = {
  // Deliberately also returns a copy, which the session must mask.
  async issue(ctx: VerbContext): Promise<JsonObject> {
    ctx.exportPrivate("joinToken", TOKEN);
    return { issued: true, copy: TOKEN };
  },
  async issuePublicly(): Promise<JsonObject> {
    return { token: TOKEN };
  },
  async exportThenThrow(ctx: VerbContext): Promise<JsonObject> {
    ctx.exportPrivate("joinToken", TOKEN);
    throw new Error("host read failed after the export");
  },
  async badKey(ctx: VerbContext): Promise<JsonObject> {
    ctx.exportPrivate("Join-Token", TOKEN);
    return {};
  },
  async exportOversized(ctx: VerbContext): Promise<JsonObject> {
    ctx.exportPrivate("joinToken", `${TAIL}${"x".repeat(4 * 1024 * 1024)}`);
    return {};
  },
  async multiLine(ctx: VerbContext): Promise<JsonObject> {
    ctx.exportPrivate("joinToken", `${TOKEN}\nsecond-line`);
    return {};
  },
  async join(ctx: VerbContext, body: unknown): Promise<JsonObject> {
    const invitation = String((body as { invitation?: unknown }).invitation);
    await ctx.dispatch({ executor: "probe", kind: "send", payload: { echo: invitation } });
    return { intact: invitation === TOKEN, copy: invitation };
  },
  async joinAndThrow(_ctx: VerbContext, body: unknown): Promise<JsonObject> {
    throw new Error(`join refused for ${String((body as { invitation?: unknown }).invitation)}`);
  },
};

async function roomDaemon(sessionId: string): Promise<DaemonClient> {
  const daemon = await createDaemonSession({
    sessionId,
    manifest: makeManifest([{ id: "probe" }]),
    modules: makeModules(
      { probe: echoExecutor },
      { surface: "web", module: "room", verbs: roomVerbs },
    ),
    artifactsDir: tempDir("attest-private-"),
    secretNames: ["COLLIDE"],
    resolveSecret: (name) => (name === "COLLIDE" ? COLLIDE : undefined),
  });
  daemons.push(daemon);
  return daemon;
}

const at = (verb: keyof typeof roomVerbs) => ({ surface: "web", module: "room", verb });

describe("the RunSpec declares a private export by driver key", () => {
  const spec = (exports: unknown) => ({
    version: 2,
    source: { kind: "action", id: "start-discussion" },
    operations: [{ call: at("issue"), exports }],
  });

  it("acceptsAPrivateBindingBesideASelector", () => {
    const parsed = parseRunSpecV2(
      spec({ ROOM_ID: ".data.roomId", JOIN_TOKEN: { private: "joinToken" } }),
    );
    expect(parsed.operations[0]?.exports).toEqual({
      ROOM_ID: ".data.roomId",
      JOIN_TOKEN: { private: "joinToken" },
    });
  });

  it.each([
    ["a key outside the camelCase grammar", { JOIN_TOKEN: { private: "join-token" } }],
    ["an extra field", { JOIN_TOKEN: { private: "joinToken", select: ".data.x" } }],
    ["a reserved name", { SESSION_ID: { private: "joinToken" } }],
  ])("rejects %s", (_label, exports) => {
    expect(() => parseRunSpecV2(spec(exports))).toThrow();
  });
});

describe("a verb hands a private value over beside its envelope", () => {
  it("handsTheValueOverIntactWhileTheEnvelopeMasksItsCopy", async () => {
    const daemon = await roomDaemon("s-issue");
    let handed: Record<string, string> | undefined;
    const envelope = await daemon.invoke(at("issue"), undefined, {
      onPrivateExports: (exported) => {
        handed = { ...exported };
      },
    });
    expect(envelope.status).toBe("completed");
    // Intact although it contains an approved secret's text.
    expect(handed).toEqual({ joinToken: TOKEN });
    expect(envelope.data).toEqual({ issued: true, copy: "<redacted-secret>" });
    expect(leaks(wire(envelope))).toBe(0);
  });

  it("thePublicPathRewritesTheSameValue (why the private channel exists)", async () => {
    const daemon = await roomDaemon("s-public");
    const envelope = await daemon.invoke(at("issuePublicly"));
    const token = (envelope.data as { token: string }).token;
    expect(token).not.toBe(TOKEN);
    expect(token).toContain("<redacted-secret>");
  });

  it("handsNothingOverWhenTheVerbFailsAfterExporting", async () => {
    const daemon = await roomDaemon("s-throw");
    let calls = 0;
    const envelope = await daemon.invoke(at("exportThenThrow"), undefined, {
      onPrivateExports: () => {
        calls += 1;
      },
    });
    expect(envelope.status).toBe("failed");
    expect(calls).toBe(0);
  });

  it("refusesAKeyOutsideTheGrammarNamingTheKeyOnly", async () => {
    const daemon = await roomDaemon("s-badkey");
    const envelope = await daemon.invoke(at("badKey"));
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.message).toContain('key "Join-Token"');
    expect(leaks(wire(envelope))).toBe(0);
  });

  it("registersPrivateInputsBeforeTheVerbRuns: the body arrives intact, every echo is masked", async () => {
    const daemon = await roomDaemon("s-join");
    const envelope = await daemon.invoke(
      at("join"),
      { invitation: TOKEN },
      { privateInputs: [TOKEN] },
    );
    expect(envelope.status).toBe("completed");
    expect(envelope.data).toEqual({ intact: true, copy: "<redacted-secret>" });
    expect(envelope.diagnostics.map((d) => d.message)).toContain("sent <redacted-secret>");
    expect(leaks(wire(envelope))).toBe(0);

    const thrown = await daemon.invoke(
      at("joinAndThrow"),
      { invitation: TOKEN },
      { privateInputs: [TOKEN] },
    );
    expect(thrown.status).toBe("failed");
    expect(leaks(wire(thrown))).toBe(0);
  });

  it("aShortPrivateInputCannotCutACredentialShapeInTheEnvelopesDiagnostics", async () => {
    const daemon = await roomDaemon("s-cut-shape");
    const pieces = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJzeW50aGV0aWMifQ", "nAtUrEtailpiece"];
    const jwt = `${pieces[0]}.${pieces[1]}.sYnThEtIcSiGOK${pieces[2]}`;
    const envelope = await daemon.invoke(
      at("join"),
      { invitation: jwt },
      { privateInputs: ["OK"] },
    );
    expect(envelope.diagnostics.map((d) => d.message)).toContain("sent <redacted-secret>");
    const diagnostics = JSON.stringify(envelope.diagnostics);
    for (const piece of pieces) expect(diagnostics.split(piece).length - 1).toBe(0);
  });

  it("refusesAPrivateInputTheSecretRegistryCannotHold, before the verb runs", async () => {
    const daemon = await roomDaemon("s-capacity-input");
    // Past the session registry's 4 MiB bound (session-secrets.ts).
    const oversized = `${TAIL}${"x".repeat(4 * 1024 * 1024)}`;
    const envelope = await daemon.invoke(
      at("join"),
      { invitation: oversized },
      { privateInputs: [oversized] },
    );
    expect(envelope.status).toBe("failed");
    // Exactly the refusal: the verb's probe dispatch never added its ladder.
    expect(envelope.diagnostics.map((d) => d.code)).toEqual([
      "attest.runtime.private-input-refused",
    ]);
    expect(leaks(wire(envelope))).toBe(0);
  });

  it("failsAnExportPrivateTheSecretRegistryCannotHold and hands nothing over", async () => {
    const daemon = await roomDaemon("s-capacity-export");
    let calls = 0;
    const envelope = await daemon.invoke(at("exportOversized"), undefined, {
      onPrivateExports: () => {
        calls += 1;
      },
    });
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.verb-threw");
    expect(calls).toBe(0);
    expect(leaks(wire(envelope))).toBe(0);
  });

  it("refusesMultiLineValuesOnBothHalves: live process logs frame line by line", async () => {
    const daemon = await roomDaemon("s-multiline");
    const exported = await daemon.invoke(at("multiLine"));
    expect(exported.status).toBe("failed");
    expect(exported.diagnostics[0]?.message).toContain(
      'value for "joinToken" must be a single line',
    );
    let ran = false;
    const consumed = await daemon.invoke(
      at("join"),
      { invitation: TOKEN },
      {
        privateInputs: [`${TOKEN}\nsecond-line`],
        onPrivateExports: () => {
          ran = true;
        },
      },
    );
    expect(consumed.status).toBe("failed");
    expect(consumed.diagnostics.map((d) => d.code)).toEqual([
      "attest.runtime.private-input-refused",
    ]);
    expect(ran).toBe(false);
    expect(leaks(wire([exported, consumed]))).toBe(0);
  });

  it("withoutPrivateInputsTheSameEchoesLeak (the registration is load-bearing)", async () => {
    const daemon = await roomDaemon("s-join-unregistered");
    const envelope = await daemon.invoke(at("join"), { invitation: TOKEN });
    expect(leaks(wire(envelope))).toBeGreaterThan(0);
  });
});

const INSTANCE = "features-room-guest-joins-i0";

function step(persona: string, index: number, steps: RunPlanStep[]): ExpandedRunPlan {
  return {
    persona,
    feature: "features/room.feature",
    phase: "when",
    rule: null,
    l2File: "business-actions/room.md",
    scenarioInstanceId: INSTANCE,
    stepText: `step ${index}`,
    plan: parseRunPlanV1({
      version: 1,
      planId: `guest-joins-i0-s${index}`,
      scenario: "Guest joins",
      spec: { specVersion: 2, source: { kind: "action", id: "room" } },
      steps,
    }),
  };
}

function hostAndGuest(
  issue: RunPlanStep["exports"],
  guestStep: Omit<RunPlanStep, "call"> = {},
  issueVerb: keyof typeof roomVerbs = "issue",
): ExpandedRunPlan[] {
  return [
    step("tina", 0, [{ call: at(issueVerb), ...(issue !== undefined ? { exports: issue } : {}) }]),
    step("priya", 1, [
      {
        call: at("join"),
        body: { invitation: "$JOIN_TOKEN" },
        assert: [{ expr: ".data.intact == true", check: "the guest received the token intact" }],
        ...guestStep,
      },
    ]),
  ];
}

function fakeOrch(): { orch: Orchestrator; provider: FakeProvider } {
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const provider = new FakeProvider();
  return { orch: new Orchestrator({ provider, pool }), provider };
}

function readRecord(runsRoot: string, report: RunReport): { raw: string; report: RunReport } {
  const dir = join(runsRoot, report.runId);
  const reportText = readFileSync(join(dir, "run-report.json"), "utf8");
  const eventsText = readFileSync(join(dir, "events.jsonl"), "utf8");
  for (const line of eventsText.split("\n").filter((l) => l.length > 0))
    parseRunEvent(JSON.parse(line));
  return { raw: `${reportText}\n${eventsText}`, report: parseRunReport(JSON.parse(reportText)) };
}

function recordText(runsRoot: string, report: RunReport): string {
  return readRecord(runsRoot, report).raw;
}

describe("the runner keeps a private export out of the record", () => {
  it("substitutesItIntoAnotherPersonasBodyAndRecordsAMarker", async () => {
    const { orch, provider } = fakeOrch();
    const seen: { body?: JsonObject; privateInputs?: readonly string[] } = {};
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body, options) => {
        if (address.verb === "issue") {
          options?.onPrivateExports?.({ joinToken: TOKEN });
          return completedEnvelope({ issued: true });
        }
        seen.body = body;
        seen.privateInputs = options?.privateInputs;
        return completedEnvelope({ intact: body?.invitation === TOKEN });
      };
    };
    const runsRoot = tempDir("attest-runs-");
    const { report, exitCode } = await runPlans(
      hostAndGuest({ JOIN_TOKEN: { private: "joinToken" } }),
      { orchestrator: orch, baseUrl: "https://sut.example", runsRoot },
    );

    expect(exitCode).toBe(0);
    expect(seen.body).toEqual({ invitation: TOKEN });
    expect(seen.privateInputs).toEqual([TOKEN]);
    const scenario = parseRunReport(JSON.parse(JSON.stringify(report))).scenarios[0];
    const guestOp = scenario ? flattenScenarioOperations(scenario.report)[1] : undefined;
    expect(guestOp?.body).toEqual({ invitation: "<private:JOIN_TOKEN>" });
    expect(leaks(recordText(runsRoot, report))).toBe(0);
  });

  it("refusesAPrivateExportInAnAssertionBeforeDispatch", async () => {
    const { orch, provider } = fakeOrch();
    let guestInvoked = false;
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, _body, options) => {
        if (address.verb === "issue") {
          options?.onPrivateExports?.({ joinToken: TOKEN });
          return completedEnvelope({ issued: true });
        }
        guestInvoked = true;
        return completedEnvelope({ token: TOKEN });
      };
    };
    const runsRoot = tempDir("attest-runs-");
    const { report, exitCode } = await runPlans(
      hostAndGuest(
        { JOIN_TOKEN: { private: "joinToken" } },
        { assert: [{ expr: ".data.token == $JOIN_TOKEN", check: "echoes the token" }] },
      ),
      { orchestrator: orch, baseUrl: "https://sut.example", runsRoot },
    );

    expect(exitCode).toBe(1);
    expect(guestInvoked).toBe(false);
    const scenario = report.scenarios[0];
    const guestOp = scenario ? flattenScenarioOperations(scenario.report)[1] : undefined;
    expect(guestOp?.status).toBe("failed");
    expect(guestOp?.diagnostics.map((d) => d.message).join("\n")).toContain(
      "private export JOIN_TOKEN cannot be used in an assertion",
    );
    expect(leaks(recordText(runsRoot, report))).toBe(0);
  });

  it("failsTheStepWhenTheVerbHandedOverNoValueForADeclaredKey", async () => {
    const { orch, provider } = fakeOrch();
    let guestInvoked = false;
    provider.onProvision = (client) => {
      client.invokeImpl = async (address) => {
        if (address.verb === "issue") return completedEnvelope({ issued: true });
        guestInvoked = true;
        return completedEnvelope({ intact: false });
      };
    };
    const { report, exitCode } = await runPlans(
      // `constructor` is grammatical and an Object.prototype member: an
      // own-property read is what keeps it from resolving to a function.
      hostAndGuest({ JOIN_TOKEN: { private: "constructor" } }),
      { orchestrator: orch, baseUrl: "https://sut.example" },
    );
    expect(exitCode).toBe(1);
    expect(guestInvoked).toBe(false);
    const scenario = report.scenarios[0];
    const hostOp = scenario ? flattenScenarioOperations(scenario.report)[0] : undefined;
    expect(hostOp?.diagnostics.map((d) => d.message).join("\n")).toContain(
      'the verb handed over no private value "constructor"',
    );
  });

  it("masksAPrivateInputWholeInAnAdapterErrorEvenWhenItContainsAnEnvValue", async () => {
    // The provider hands back raw clients, so only the orchestrator's own masking
    // is under test. The token contains a plain env value's text (COLLIDE).
    const { orch, provider } = fakeOrch();
    provider.unwrappedClients = true;
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body, options) => {
        if (address.verb === "issue") {
          options?.onPrivateExports?.({ joinToken: TOKEN });
          return completedEnvelope({ issued: true });
        }
        throw new Error(`guest connection reset after sending ${String(body?.invitation)}`);
      };
    };
    const runsRoot = tempDir("attest-runs-");
    const { report, exitCode } = await runPlans(
      hostAndGuest({ JOIN_TOKEN: { private: "joinToken" } }),
      { orchestrator: orch, baseUrl: "https://sut.example", runsRoot, env: { ROOM: COLLIDE } },
    );
    expect(exitCode).toBe(1);
    const record = readRecord(runsRoot, report);
    const scenario = record.report.scenarios[0];
    const guestOp = scenario ? flattenScenarioOperations(scenario.report)[1] : undefined;
    const reason = guestOp?.diagnostics.find((d) => d.code === "attest.runner.step-failed");
    expect(reason?.message).toMatch(
      /^invoke rejected: .*guest connection reset after sending <redacted-secret>$/,
    );
    expect(leaks(record.raw)).toBe(0);
  });

  it("aLaterPublicExportOfTheSameNameReplacesThePrivateOne", async () => {
    const { orch, provider } = fakeOrch();
    const received: unknown[] = [];
    provider.onProvision = (client) => {
      client.invokeImpl = async (address, body, options) => {
        if (address.verb === "issue") {
          options?.onPrivateExports?.({ joinToken: TOKEN });
          return completedEnvelope({ issued: true });
        }
        if (address.verb === "issuePublicly") return completedEnvelope({ token: "public-1" });
        received.push(body?.invitation);
        return completedEnvelope({ intact: true });
      };
    };
    const plans = hostAndGuest({ JOIN_TOKEN: { private: "joinToken" } });
    plans.splice(
      1,
      0,
      step("tina", 5, [{ call: at("issuePublicly"), exports: { JOIN_TOKEN: ".data.token" } }]),
    );
    const runsRoot = tempDir("attest-runs-");
    const { report, exitCode } = await runPlans(plans, {
      orchestrator: orch,
      baseUrl: "https://sut.example",
      runsRoot,
    });
    expect(exitCode).toBe(0);
    expect(received).toEqual(["public-1"]);
    const scenario = report.scenarios[0];
    const guestOp = scenario ? flattenScenarioOperations(scenario.report)[2] : undefined;
    expect(guestOp?.body).toEqual({ invitation: "public-1" });
    expect(leaks(recordText(runsRoot, report))).toBe(0);
  });
});

function realOrch(): Orchestrator {
  const sessions = new Map<string, DaemonClient>();
  const provider = new FakeProvider();
  provider.beforeProvision = async (spec) => {
    sessions.set(spec.sessionId, await roomDaemon(spec.sessionId));
  };
  provider.onProvision = (client, spec) => {
    client.invokeImpl = (address, body, options) => {
      const daemon = sessions.get(spec.sessionId);
      if (daemon === undefined) throw new Error("no daemon for this session");
      return daemon.invoke(address, body, options);
    };
  };
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 8, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  return new Orchestrator({ provider, pool });
}

describe("end to end over two real sessions", () => {
  it("theGuestJoinsWithTheHostsTokenAndTheRecordHoldsNoCopy", async () => {
    const orch = realOrch();
    const runsRoot = tempDir("attest-runs-");
    const { report, exitCode } = await runPlans(
      hostAndGuest({ JOIN_TOKEN: { private: "joinToken" } }),
      { orchestrator: orch, baseUrl: "https://sut.example", runsRoot },
    );
    await orch.dispose();

    expect(exitCode).toBe(0);
    const scenario = parseRunReport(JSON.parse(JSON.stringify(report))).scenarios[0];
    const [hostOp, guestOp] = scenario ? flattenScenarioOperations(scenario.report) : [];
    expect(hostOp?.envelope?.data).toEqual({ issued: true, copy: "<redacted-secret>" });
    expect(guestOp?.envelope?.data).toEqual({ intact: true, copy: "<redacted-secret>" });
    expect(guestOp?.body).toEqual({ invitation: "<private:JOIN_TOKEN>" });
    expect(leaks(recordText(runsRoot, report))).toBe(0);
  });

  it("thePublicExportOfTheSameTokenArrivesRewrittenAndFails (the gap this closes)", async () => {
    const orch = realOrch();
    const { exitCode } = await runPlans(
      hostAndGuest({ JOIN_TOKEN: ".data.token" }, {}, "issuePublicly"),
      { orchestrator: orch, baseUrl: "https://sut.example" },
    );
    await orch.dispose();
    expect(exitCode).toBe(1);
  });
});

describe("a private input printed by a live process never reaches its logs", () => {
  // Every value starts with HEAD, so counting HEAD finds a whole copy and any
  // remainder a partial mask could leave. Counts only; values never printed.
  const HEAD = "pv7c1e93a4d2";
  // Reads the value on stdin, never argv. "pieces" writes it in three flushed
  // writes; the pipe may still merge them, so the split itself is pinned in
  // live-process.test.ts.
  const PRINTER = `let v='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>v+=c);process.stdin.on('end',async()=>{const mode=process.argv[1];const write=(t)=>new Promise(r=>process.stdout.write(t,r));if(mode==='line'){await write(v+'\\n');return;}if(mode==='pieces'){const third=Math.ceil(v.length/3);for(let i=0;i<v.length;i+=third)await write(v.slice(i,i+third));await write('\\n');return;}await write(v);});`;

  async function processDaemon(env: Record<string, string>): Promise<DaemonClient> {
    const daemon = await createDaemonSession({
      sessionId: "s-live-print",
      manifest: makeManifest([{ id: "cli" }]),
      modules: makeModules(
        { cli: createCliExecutor as unknown as AnyExecutorFactory },
        {
          surface: "cli",
          module: "printer",
          verbs: {
            async print(ctx: VerbContext, body: unknown): Promise<JsonObject> {
              const { value, mode } = body as { value: string; mode: string };
              const started = await ctx.dispatch({
                executor: "cli",
                kind: "start",
                payload: {
                  command: "node",
                  args: ["-e", PRINTER, mode],
                  stdin: value,
                  keepStdinOpen: false,
                  tag: "printer",
                },
              });
              const handle = (started.raw as { handle?: string }).handle;
              if (started.status !== "completed" || handle === undefined)
                throw new Error("printer did not start");
              const exited = await ctx.dispatch({
                executor: "cli",
                kind: "waitForExit",
                payload: { handle },
              });
              return { exited: exited.status === "completed" };
            },
          },
        },
      ),
      artifactsDir: tempDir("attest-private-live-"),
      env,
    });
    daemons.push(daemon);
    return daemon;
  }

  async function persisted(
    daemon: DaemonClient,
  ): Promise<{ raw: string; snapshots: z.infer<typeof processSnapshotSchema>[] }> {
    await daemon.prepareForCollection();
    const files = await Promise.all(
      daemon.artifacts().map(async (a) => ({
        name: a.name,
        text: new TextDecoder().decode(await daemon.readArtifact(a.id)),
      })),
    );
    return {
      raw: files.map((f) => f.text).join("\n"),
      snapshots: files
        .filter((f) => f.name.endsWith(".json"))
        .map((f) => processSnapshotSchema.parse(JSON.parse(f.text))),
    };
  }

  const PRINT = { surface: "cli", module: "printer", verb: "print" };

  it.each([
    ["one line", "line", `${HEAD}-line`, {}],
    ["written in three pieces", "pieces", `${HEAD}-written-in-three-pieces`, {}],
    ["no trailing newline", "eof", `${HEAD}-eof`, {}],
    // Ends with "t", the start of an env value: withheld whole at EOF.
    [
      "no trailing newline, ending in an env value's start",
      "eof",
      `${HEAD}-eoft`,
      { NODE_ENV: "test" },
      "<redacted-fragment>",
    ],
    // Contains an env value whole: the one-set masking case.
    ["containing an env value", "line", `${HEAD}-test-mid`, { TIER: "test" }],
  ])(
    "%s: 0 copies in the envelope and every persisted file",
    async (_label, mode, value, env, shown = "<redacted-secret>") => {
      const daemon = await processDaemon(env);
      const envelope = await daemon.invoke(PRINT, { value, mode }, { privateInputs: [value] });
      expect(envelope.data).toEqual({ exited: true });
      await vi.waitFor(() => expect(daemon.artifacts().length).toBeGreaterThan(0));
      const files = await persisted(daemon);
      const finished = files.snapshots.filter((snap) => snap.completion !== null);
      expect(finished.length).toBeGreaterThan(0);
      for (const snap of finished) expect(snap.stdout.replace(/\n$/, "")).toBe(shown);
      expect(files.raw.split(HEAD).length - 1 + (wire(envelope).split(HEAD).length - 1)).toBe(0);
    },
  );

  it("multi-line: refused before any process starts, 0 copies anywhere", async () => {
    const daemon = await processDaemon({});
    const value = `${HEAD}-first\n${HEAD}-second`;
    const envelope = await daemon.invoke(
      PRINT,
      { value, mode: "line" },
      { privateInputs: [value] },
    );
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics.map((d) => d.code)).toEqual([
      "attest.runtime.private-input-refused",
    ]);
    expect(daemon.artifacts()).toEqual([]);
    expect(wire(envelope).split(HEAD).length - 1).toBe(0);
  });

  it("without registering the input the same print leaks (the count is load-bearing)", async () => {
    const daemon = await processDaemon({});
    await daemon.invoke(PRINT, { value: `${HEAD}-line`, mode: "line" });
    await vi.waitFor(() => expect(daemon.artifacts().length).toBeGreaterThan(0));
    expect((await persisted(daemon)).raw.split(HEAD).length - 1).toBeGreaterThan(0);
  });
});
