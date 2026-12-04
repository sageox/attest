// Masking the target itself stays out on purpose: targets stay readable
// because people debug from these records. The last test holds that line.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  flattenScenarioOperations,
  parseRunEvent,
  parseRunPlanV1,
} from "../../src/contracts/index.js";
import {
  type JsonObject,
  type RuntimeEnvelope,
  type VerbContext,
  createDaemonSession,
  createWebExecutor,
  parseRunReport,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import { makeManifest, makeModules, manualScheduler } from "./harness.js";
import { FakeProvider } from "./orchestrator/fake-provider.js";

// Synthetic. The dots matter: value masking matches the exact string, and
// slugifying turns them into dashes, so a slugified copy passes it.
const SECRET = "otter.seven.k9x2";
const TARGET = `/join/${SECRET}`;

/** The forms a slug derived from the target would carry the secret in:
 *  slugified, and the first 8 hex of sha256("goto\0<target>"). */
const SECRET_FORMS = [
  SECRET,
  SECRET.replace(/[^a-zA-Z0-9_-]/g, "-"),
  // A digest of a short code is as good as the code: it can be brute-forced.
  createHash("sha256")
    .update(`goto\0${TARGET}`)
    .digest("hex")
    .slice(0, 8),
];

// parseRunReport and parseRunEvent are strict, but a diagnostic's detail is open
// JSON, so the decision's own shape is pinned here.
const cacheDecisionDetail = z.strictObject({
  action: z.literal("goto"),
  slug: z.string(),
  status: z.literal("bypass"),
  cacheRoot: z.string(),
  promoted: z.literal(false),
});

describe("a known secret in a goto target and the cache-decision slug", () => {
  let run: Awaited<ReturnType<typeof runGotoWithKnownSecret>>;
  beforeAll(async () => {
    run = await runGotoWithKnownSecret();
  });

  it("states an action-only cache decision in the parsed report and operation event", () => {
    expect(run.exitCode).toBe(0);
    for (const envelope of [reportEnvelope(run.reportText), eventEnvelope(run.eventsText)]) {
      const cache = envelope.diagnostics.find((d) => d.code === "attest.web.cache-decision");
      expect(cache?.message).toBe("web cache bypass for web-goto");
      expect(cacheDecisionDetail.parse(cache?.detail).slug).toBe("web-goto");
    }
  });

  // Every key and string value, so a copy in a field added later fails here. It
  // compares exact text, so a base64 or uppercased copy in another field passes;
  // in the cache and dispatch lines the exact-message assertions catch those.
  it("leaves no copy, slugified copy or digest of the secret in the report or events", () => {
    expect(run.exitCode).toBe(0);
    expect({
      report: leavesHoldingTheSecret(JSON.parse(run.reportText)),
      events: leavesHoldingTheSecret(jsonlRecords(run.eventsText)),
    }).toEqual({ report: [], events: [] });
  });

  it("changes nothing else: the browser gets the real URL, the record keeps a readable target", () => {
    expect(run.visited).toEqual([TARGET]);
    const envelope = reportEnvelope(run.reportText);
    const dispatch = envelope.diagnostics.find((d) => d.code === "attest.web.dispatch");
    expect(dispatch?.message).toMatch(/^web goto → \/join\/<redacted-secret> \(timeout \d+ms\)$/);
    expect(envelope.subActions[0]?.label).toBe("/join/<redacted-secret>");
  });
});

function leavesHoldingTheSecret(value: unknown): string[] {
  if (typeof value === "string") return SECRET_FORMS.some((f) => value.includes(f)) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(leavesHoldingTheSecret);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) =>
      [key, child].flatMap(leavesHoldingTheSecret),
    );
  }
  return [];
}

/** A line that does not parse throws, so it fails the test instead of dropping
 *  out of the scan. */
function jsonlRecords(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line));
}

function reportEnvelope(reportText: string): RuntimeEnvelope {
  const scenario = parseRunReport(JSON.parse(reportText)).scenarios[0];
  const op = scenario ? flattenScenarioOperations(scenario.report)[0] : undefined;
  if (op?.envelope === undefined) throw new Error("no operation in the report");
  return op.envelope;
}

function eventEnvelope(eventsText: string): RuntimeEnvelope {
  const finished = jsonlRecords(eventsText)
    .map((record) => parseRunEvent(record))
    .flatMap((event) => (event.kind === "operation-finished" ? [event.operation] : []));
  expect(finished).toHaveLength(1);
  const envelope = finished[0]?.envelope;
  if (envelope === undefined) throw new Error("no envelope on the operation event");
  return envelope;
}

async function runGotoWithKnownSecret() {
  const root = mkdtempSync(join(tmpdir(), "attest-goto-slug-"));
  const visited: string[] = [];
  let daemon: Awaited<ReturnType<typeof createDaemonSession>> | undefined;
  const provider = new FakeProvider();
  provider.beforeProvision = async (spec) => {
    daemon = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest: makeManifest([{ id: "web" }]),
      modules: makeModules(
        { web: createWebExecutor as unknown as AnyExecutorFactory },
        {
          surface: "web",
          module: "join",
          verbs: {
            async open(ctx: VerbContext): Promise<JsonObject> {
              const outcome = await ctx.dispatch({
                executor: "web",
                kind: "goto",
                payload: { path: TARGET, timeoutMs: null, label: null },
              });
              return { opened: outcome.status === "completed" };
            },
          },
        },
      ),
      artifactsDir: join(root, "artifacts"),
      launchBrowser: async () => ({
        page: {
          page: {
            goto: async (url: string) => {
              visited.push(url);
            },
            url: () => `https://app.example${TARGET}`,
            screenshot: async () => Buffer.from("png-bytes"),
            content: async () => "<html></html>",
          },
        },
        close: async () => undefined,
      }),
      secretNames: ["JOIN_CODE"],
      resolveSecret: (name) => (name === "JOIN_CODE" ? SECRET : undefined),
    });
  };
  provider.onProvision = (client) => {
    client.invokeImpl = (address, body) => {
      if (daemon === undefined) throw new Error("no daemon");
      return daemon.invoke(address, body);
    };
  };
  const pool = new SessionPool({ scheduler: manualScheduler() });
  pool.init({ cap: 2, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
  const orchestrator = new Orchestrator({ provider, pool });
  const runsRoot = join(root, "runs");
  try {
    const { exitCode, report } = await runPlans(
      [
        {
          persona: "marcus",
          feature: "features/join.feature",
          phase: "when",
          rule: null,
          l2File: "business-actions/open-join-link.md",
          scenarioInstanceId: "features-join-open-i0",
          stepText: "Marcus opens the join link",
          plan: parseRunPlanV1({
            version: 1,
            planId: "open-join-link-i0-s0",
            scenario: "Marcus opens the join link",
            spec: { specVersion: 2, source: { kind: "action", id: "open-join-link" } },
            steps: [
              {
                call: { surface: "web", module: "join", verb: "open" },
                assert: [{ expr: ".data.opened == true", check: "the join link opened" }],
              },
            ],
          }),
        },
      ],
      { orchestrator, baseUrl: "https://app.example", runsRoot, browser: { mode: "real" } },
    );
    const runDir = join(runsRoot, report.runId);
    return {
      exitCode,
      visited,
      reportText: readFileSync(join(runDir, "run-report.json"), "utf8"),
      eventsText: readFileSync(join(runDir, "events.jsonl"), "utf8"),
    };
  } finally {
    await orchestrator.dispose();
    await daemon?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}
