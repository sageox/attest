// /v1/sessions reports the orchestrator's gang rendezvous key,
// `<runId>:<instanceId>`, while every event carries the bare instance id. The
// SPA must join a session page to its scenario through the fold (ADR-007), not
// through the summary field.

import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { diagnosticSchema, parseRunEvent, parseRunPlanV1 } from "../../src/contracts/index.js";
import { createRunEventChannel, startDashboardServer } from "../../src/dashboard/index.js";
import type { ExpandedRunPlan } from "../../src/index.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import { must } from "../helpers/must.js";
import { deferred, flush, manualScheduler } from "../runtime/harness.js";
import { FakeProvider, completedEnvelope } from "../runtime/orchestrator/fake-provider.js";
import { byClass, mount, prepareSpaBundle, textOf, writtenHtml } from "./spa-harness.js";
import { getText, openSse } from "./sse-client.js";

beforeAll(() => prepareSpaBundle(), 60_000);

const INSTANCE = "features-collab-casey-posts-a-greeting-i0";
const STEP_TEXT = "When casey posts a greeting";
const CHECK_TEXT = "the greeting is posted";
const OTHER_INSTANCE = "features-collab-casey-posts-a-reply-i0";
const OTHER_STEP_TEXT = "When casey posts a reply";
const OTHER_CHECK_TEXT = "the reply is posted";

function plans(
  instance = INSTANCE,
  stepText = STEP_TEXT,
  checkText = CHECK_TEXT,
): ExpandedRunPlan[] {
  return [
    {
      persona: "casey",
      feature: "features/collab/greeting.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/posts.md",
      scenarioInstanceId: instance,
      stepText,
      plan: parseRunPlanV1({
        version: 1,
        planId: `${instance}-s0`,
        scenario: stepText,
        spec: { specVersion: 2, source: { kind: "action", id: "src" } },
        steps: [
          {
            call: { surface: "rest-api", module: "posts", verb: "create" },
            assert: [{ expr: ".data.posted == true", check: checkText }],
          },
        ],
      }),
    },
  ];
}

// Parse the complete wire shape so a misattributed or malformed session row
// cannot hide behind a permissive projection.
const SESSIONS_ENVELOPE = z.strictObject({
  ok: z.literal(true),
  data: z.array(
    z.strictObject({
      sessionId: z.string(),
      status: z.string(),
      persona: z.string(),
      baseUrl: z.string(),
      runId: z.string().optional(),
      scenarioInstanceId: z.string().optional(),
      scenarioName: z.string().optional(),
      feature: z.string().optional(),
      scenarioOutcome: z.enum(["passed", "failed", "skipped", "unknown"]).optional(),
      scenarioOutcomeReason: z.string().optional(),
      createdAt: z.string(),
      startedAt: z.string().optional(),
      endedAt: z.string().optional(),
      failureReason: z.string().optional(),
      substrateUnreaped: z.boolean(),
      provisionDiagnostics: z.array(diagnosticSchema).optional(),
      browser: z.strictObject({ mode: z.enum(["real", "simulated"]) }).optional(),
      baseRelease: z.string().nullable().optional(),
    }),
  ),
});

describe("the exec-hosted live view, real server to real SPA bundle", () => {
  it("overlappingScenariosWithTheSamePersonaKeepTheirLiveSessionBodiesSeparate", async () => {
    const pool = new SessionPool({ scheduler: manualScheduler() });
    pool.init({ cap: 4, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const provider = new FakeProvider();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const secondFinished = deferred<void>();
    const entered: string[] = [];
    provider.onProvision = (client, spec) => {
      client.invokeImpl = async () => {
        entered.push(spec.scenarioName ?? "");
        await (spec.scenarioName === STEP_TEXT ? releaseFirst.promise : releaseSecond.promise);
        return completedEnvelope({ posted: true });
      };
    };
    const orchestrator = new Orchestrator({ provider, pool });
    const { channel, publish } = createRunEventChannel();
    const server = await startDashboardServer({
      channel,
      snapshot: () => orchestrator.snapshot(),
      onError: () => undefined,
    });
    const running = runPlans(
      [...plans(), ...plans(OTHER_INSTANCE, OTHER_STEP_TEXT, OTHER_CHECK_TEXT)],
      {
        orchestrator,
        baseUrl: "https://sut.example",
        onEvent: (event) => {
          publish(event);
          if (event.kind === "scenario-finished" && event.scenarioInstanceId === OTHER_INSTANCE)
            secondFinished.resolve();
        },
      },
    );
    try {
      await flush();
      expect([...entered]).toEqual([STEP_TEXT, OTHER_STEP_TEXT]);

      // Connect while both steps are open; a terminal-only capture cannot
      // detect work attributed to a neighbor.
      const stream = await openSse(`${server.url}/v1/events?since=0`);
      await stream.waitForFrames(channel.history.length);
      const started = parseRunEvent(must(stream.frames[0]).data);
      expect(started.kind).toBe("run-started");
      if (started.kind !== "run-started") throw new Error("run-started missing");
      const runId = started.runId;

      const sessionsRes = await getText(`${server.url}/v1/sessions`);
      expect(sessionsRes.status).toBe(200);
      const sessions = SESSIONS_ENVELOPE.parse(JSON.parse(sessionsRes.body)).data;
      expect(sessions.map((session) => session.status)).toEqual(["active", "active"]);
      expect(sessions.map((session) => session.persona)).toEqual(["casey", "casey"]);

      // Asserted so this suite cannot degrade into a hand-fed fixture: the summary
      // id is the gang rendezvous key, not the id the events carry.
      const fixtures = [
        {
          instance: INSTANCE,
          step: STEP_TEXT,
          check: CHECK_TEXT,
          otherStep: OTHER_STEP_TEXT,
          otherCheck: OTHER_CHECK_TEXT,
        },
        {
          instance: OTHER_INSTANCE,
          step: OTHER_STEP_TEXT,
          check: OTHER_CHECK_TEXT,
          otherStep: STEP_TEXT,
          otherCheck: CHECK_TEXT,
        },
      ];

      const pages = fixtures.map((fixture) => {
        const row = must(
          sessions.find((session) => session.scenarioInstanceId === `${runId}:${fixture.instance}`),
        );
        return {
          ...fixture,
          row,
          page: mount({
            hash: `#/sessions/${row.sessionId}`,
            routes: {
              "/v1/sessions": sessions,
              "/v1/pool": { cap: 4, active: 2, queued: 0 },
            },
          }),
        };
      });
      for (const { page } of pages) {
        await page.flush();
        page.open();
      }
      let delivered = 0;
      const deliverFrames = () => {
        for (const frame of stream.frames.slice(delivered)) {
          const event = parseRunEvent(frame.data);
          for (const { page } of pages) page.emit(event);
        }
        delivered = stream.frames.length;
      };
      const assertIdentity = () => {
        for (const { page, row, step, otherStep, otherCheck } of pages) {
          const html = writtenHtml(page.root);
          expect(html).not.toContain("No scenario activity recorded");
          expect(html).toContain(step);
          expect(html).not.toContain(otherStep);
          expect(html).not.toContain(otherCheck);
          expect(html).toContain(`<code>${row.sessionId}</code>`);
        }
      };
      deliverFrames();
      assertIdentity();

      releaseSecond.resolve();
      await secondFinished.promise;
      await stream.waitForFrames(channel.history.length);
      deliverFrames();
      assertIdentity();
      expect(writtenHtml(must(pages[0]).page.root)).not.toContain(CHECK_TEXT);
      expect(writtenHtml(must(pages[1]).page.root)).toContain(OTHER_CHECK_TEXT);

      releaseFirst.resolve();
      const { report } = await running;
      expect(report.finalizeStatus).toBe("passed");
      await stream.ended;
      deliverFrames();
      assertIdentity();
      expect(parseRunEvent(must(stream.frames.at(-1)).data).kind).toBe("run-finished");
      expect(stream.faults).toEqual([]);
      for (const { page, check } of pages) {
        expect(writtenHtml(page.root)).toContain(check);
        expect(textOf(must(byClass(page.root, "detail__live")[0]))).toContain(
          "ended (snapshot only)",
        );
      }
    } finally {
      releaseSecond.resolve();
      releaseFirst.resolve();
      await running.catch(() => undefined);
      await server.close();
      orchestrator.dispose();
    }
  }, 30_000);
});
