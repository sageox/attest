import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { artifactReadStatus } from "../../../src/backends/shuru/protocol.js";
import { artifactReadFault } from "../../../src/backends/shuru/provider.js";
import {
  type DaemonArtifact,
  type DaemonClient,
  createDaemonSession,
  withRedactedInvokeErrors,
} from "../../../src/index.js";
import { EVIDENCE_PULL_FAILED_CODE, pullScenarioEvidence } from "../../../src/runtime/index.js";
import { makeExecutor, makeManifest, makeModules } from "../../runtime/harness.js";

const LOG_ID = "subproc/000-cmd.log";
const BYTES = "# subproc invocation\n";
const SESSION = "sess_shuru_1";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Reads answer with `throws` in order: an Error rejects, anything else serves
// the bytes. `resolvedSecrets` routes the reads through the adapter's
// `withRedactedInvokeErrors` wrapper, as the orchestrator does.
async function pullWith(
  throws: (Error | "ok")[],
  resolvedSecrets?: string[],
): Promise<{
  reads: number;
  runsRoot: string;
  diagnostics: { code: string; message: string }[];
  landed: Map<string, Set<string>>;
}> {
  const runsRoot = mkdtempSync(join(tmpdir(), "shuru-artifact-fault-"));
  tempDirs.push(runsRoot);
  let reads = 0;
  const listed: DaemonArtifact[] = [
    { id: LOG_ID, name: "000-cmd.log", kind: "subproc-log", bytes: BYTES.length },
  ];
  const serve = async (): Promise<Uint8Array> => {
    const answer = throws[reads++] ?? "ok";
    if (answer !== "ok") throw answer;
    return new TextEncoder().encode(BYTES);
  };
  const readSessionArtifact =
    resolvedSecrets === undefined
      ? serve
      : withRedactedInvokeErrors(
          {
            sessionId: SESSION,
            health: () => ({
              sessionId: SESSION,
              status: "ok",
              executorCount: 0,
              verbCount: 0,
              browser: { mode: "simulated" },
            }),
            inventory: () => [],
            artifacts: () => listed,
            readArtifact: serve,
            invoke: async () => {
              throw new Error("this cell drives the artifact channel only");
            },
            prepareForCollection: async () => ({ diagnostics: [] }),
            dispose: async () => undefined,
          },
          resolvedSecrets,
        ).readArtifact;
  const { diagnostics, landed } = await pullScenarioEvidence({
    source: {
      sessionArtifacts: () => listed,
      readSessionArtifact: async (_sessionId, artifactId) => readSessionArtifact(artifactId),
    },
    runsRoot,
    runId: "run_fault",
    scenarioInstanceId: "inst-1",
    sessions: new Map([["alice", SESSION]]),
    retry: { sleep: async () => undefined },
  });
  return { reads, runsRoot, diagnostics, landed };
}

function landedPath(runsRoot: string): string {
  return join(runsRoot, "run_fault", "scenarios", "inst-1", "alice", LOG_ID);
}

describe("a Shuru artifact read failure is classified by what the daemon actually said", () => {
  it("aDaemon404IsTerminalSoTheSinkDegradesOnTheFirstAttempt", async () => {
    const fault = artifactReadFault(LOG_ID, 404, undefined, SESSION);
    const { reads, diagnostics, landed } = await pullWith([fault, fault, fault]);

    expect(reads).toBe(1);
    expect(landed.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).toContain(`the session has no artifact "${LOG_ID}"`);
    expect(diagnostics[0]?.message).not.toContain("attempts");
  });

  it("aDaemon503IsTransientSoTheSinkRetriesAndTheBytesStillLand", async () => {
    const busy = artifactReadFault(LOG_ID, 503, "daemon busy", SESSION);
    expect(busy.diagnostics[0]?.code).toBe("attest.backend.shuru.artifact-read-failed");
    const { reads, runsRoot, diagnostics, landed } = await pullWith([busy, busy]);

    expect(reads).toBe(3);
    expect(diagnostics).toEqual([]);
    expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    expect(readFileSync(landedPath(runsRoot), "utf8")).toBe(BYTES);
  });

  it("aTransientFaultThatOutlastsTheRetriesKeepsTheDaemonsOwnStatusInTheDiagnostic", async () => {
    const busy = artifactReadFault(LOG_ID, 500, "EMFILE: too many open files", SESSION);
    const { reads, diagnostics, landed } = await pullWith([busy, busy, busy]);

    expect(reads).toBe(3);
    expect(landed.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("after 3 attempts");
    expect(diagnostics[0]?.message).toContain("HTTP 500");
    expect(diagnostics[0]?.message).toContain("EMFILE: too many open files");
    expect(diagnostics[0]?.message).not.toContain("has no artifact");
  });
});

// Opaque on purpose: it matches no generic credential shape rule, so only value
// masking can remove it. Fake, not a live credential.
const GUEST_QUOTED_SECRET = "sk-attest-fake-0000-OPAQUE1122334455";

describe("a guest-authored read fault reaches the report only after redaction", () => {
  it("aSecretTheGuestQuotedInAReadFaultNeverReachesTheReportDiagnostic", async () => {
    const fault = artifactReadFault(
      LOG_ID,
      500,
      `EACCES opening the capture while authenticating as ${GUEST_QUOTED_SECRET}`,
      SESSION,
    );
    const { diagnostics, landed } = await pullWith([fault, fault, fault], [GUEST_QUOTED_SECRET]);

    expect(landed.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(EVIDENCE_PULL_FAILED_CODE);
    expect(diagnostics[0]?.message).not.toContain(GUEST_QUOTED_SECRET);
    expect(diagnostics[0]?.message).toContain("<redacted-secret>");
    expect(diagnostics[0]?.message).toContain("HTTP 500");
    expect(diagnostics[0]?.message).toContain("EACCES");
    expect(diagnostics[0]?.message).toContain(`"${LOG_ID}"`);
  });

  it("aRedactedReadFaultKeepsTheCodeTheSinksNeverRetryTableMatchesOn", async () => {
    const fault = artifactReadFault(LOG_ID, 404, undefined, SESSION);
    const { reads, diagnostics } = await pullWith(
      [fault, fault, fault],
      [GUEST_QUOTED_SECRET], // resolved but unquoted here: masking is a no-op.
    );

    expect(reads).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain(`the session has no artifact "${LOG_ID}"`);
    expect(diagnostics[0]?.message).not.toContain("attempts");
  });
});

async function bootDaemon(artifactsDir: string): Promise<DaemonClient> {
  return createDaemonSession({
    sessionId: SESSION,
    manifest: makeManifest([{ id: "noop" }]),
    modules: makeModules(
      { noop: makeExecutor("noop", async () => ({ ok: true })) },
      {
        surface: "cli",
        module: "noop",
        verbs: {
          async ping() {
            return { ok: true };
          },
        },
      },
    ),
    artifactsDir,
  });
}

function freshArtifactsDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("the guest daemon answers a failed artifact read by WHY it failed", () => {
  it("anIdTheListingNeverNamedIs404SoTheHostCallsItTerminal", async () => {
    const daemon = await bootDaemon(freshArtifactsDir("shuru-guest-status-unknown-"));
    try {
      const err = await daemon.readArtifact(LOG_ID).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(err)).toContain("no artifact");
      expect(artifactReadStatus(err)).toBe(404);
      const fault = artifactReadFault(LOG_ID, artifactReadStatus(err), undefined, SESSION);
      expect(fault.diagnostics[0]?.code).toBe("attest.backend.shuru.unknown-artifact");
    } finally {
      await daemon.dispose();
    }
  });

  it("aListedArtifactThatCannotBeReadIs500SoTheSinkStillRetriesIt", async () => {
    // A dangling symlink is listed (readdir sees it) but its read fails with
    // ENOENT, like a capture file rotated away between the listing and the read.
    const dir = freshArtifactsDir("shuru-guest-status-unreadable-");
    mkdirSync(join(dir, "subproc"), { recursive: true });
    const rotated = join(dir, "subproc", "rotated-away.log");
    writeFileSync(rotated, BYTES);
    symlinkSync(rotated, join(dir, "subproc", "000-cmd.log"));
    rmSync(rotated);

    const daemon = await bootDaemon(dir);
    try {
      expect(daemon.artifacts().map((a) => a.id)).toContain(LOG_ID);
      const err = await daemon.readArtifact(LOG_ID).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(err)).toContain("ENOENT");
      expect(artifactReadStatus(err)).toBe(500);
      const fault = artifactReadFault(LOG_ID, artifactReadStatus(err), String(err), SESSION);
      expect(fault.diagnostics[0]?.code).toBe("attest.backend.shuru.artifact-read-failed");
      const { reads, diagnostics, landed } = await pullWith([fault, fault]);
      expect(reads).toBe(3);
      expect(diagnostics).toEqual([]);
      expect([...(landed.get("alice") ?? [])]).toEqual([LOG_ID]);
    } finally {
      await daemon.dispose();
    }
  });
});
