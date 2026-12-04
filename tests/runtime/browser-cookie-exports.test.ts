import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { flattenScenarioOperations, parseRunPlanV1 } from "../../src/contracts/index.js";
import { restApiConfigSchema } from "../../src/executors/index.js";
import {
  type DaemonClient,
  type ExpandedRunPlan,
  createDaemonSession,
  createRestApiExecutor,
  parseRunReport,
  restApiExecutor,
} from "../../src/index.js";
import { createBrowserCookies } from "../../src/runtime/browser-cookies.js";
import { Orchestrator, SessionPool, runPlans } from "../../src/runtime/index.js";
import { headlessLauncher, launchChromium } from "../backends/shuru/chromium-gate.js";
import {
  browserRestLadderSchema,
  browserRestReceivers,
} from "../helpers/browser-rest-receivers.js";
import { asFactory, makeManifest, makeModules, manualScheduler } from "./harness.js";
import { FakeProvider } from "./orchestrator/fake-provider.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

for (const { label, named, declared, secret, passes } of [
  { label: "primary scope declaration", named: false, declared: true, secret: false, passes: true },
  { label: "named scope declaration", named: true, declared: true, secret: false, passes: true },
  {
    label: "named scope does not inherit primary declaration",
    named: true,
    declared: false,
    secret: false,
    passes: false,
  },
  {
    label: "default still protects every cookie",
    named: false,
    declared: false,
    secret: false,
    passes: false,
  },
  {
    label: "declared cookie cannot override an approved secret",
    named: false,
    declared: true,
    secret: true,
    passes: false,
  },
]) {
  it(`browser REST exports reach the next navigation: ${label}`, async (test) => {
    const launched = await launchChromium(headlessLauncher([]));
    if ("skip" in launched) {
      console.warn(launched.skip);
      test.skip();
      return;
    }
    cleanup.push(() => launched.browser.close());
    const receivers = await browserRestReceivers("127.0.0.1");
    cleanup.push(() => receivers.close());
    const baseUrl = receivers.urls[0] as string;
    const dir = await mkdtemp(join(tmpdir(), "attest-cookie-exports-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const context = await launched.browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await page.goto(`${baseUrl}/login`);
    await page.evaluate(
      `document.cookie = ${JSON.stringify(`last_workspace=${receivers.teamId}; Path=/`)}`,
    );
    const cookieNames = ["last_workspace", "sid"];
    const config = restApiConfigSchema.parse({
      baseUrl,
      // Listing sid deliberately tests that HttpOnly protection wins.
      nonSensitiveCookieNames: named || declared ? cookieNames : [],
      ...(named
        ? {
            targets: {
              app: { baseUrl, ...(declared ? { nonSensitiveCookieNames: cookieNames } : {}) },
            },
          }
        : {}),
    });
    const manifest = makeManifest([{ id: "rest-api", config }]);
    const modules = makeModules(
      { "rest-api": asFactory(createRestApiExecutor) },
      {
        surface: "web",
        module: "teams",
        verbs: {
          async invite(ctx) {
            for (const path of ["/token", "/team-cookie", "/rotate"]) {
              const result = await ctx.dispatch(
                restApiExecutor.actions.call({
                  method: "GET",
                  path,
                  credentials: "browser",
                  ...(named ? { target: "app" } : {}),
                  ...(path === "/token" ? { sensitiveResponse: true } : {}),
                }),
              );
              if (result.status !== "completed" || result.raw.status !== 200)
                throw new Error("browser authentication failed");
            }
            return {
              inviteUrl: `${baseUrl}/invite/${receivers.teamId}?token=business_invite`,
              teamId: receivers.teamId,
              initial: receivers.secrets[0],
              rotated: receivers.secrets[1],
              issued: receivers.secrets[2],
            };
          },
          async join(_ctx, body) {
            const url = z.strictObject({ url: z.string() }).parse(body).url;
            await page.goto(url);
            return { joined: (await page.textContent("body")) === "Joined team" };
          },
        },
      },
    );
    const provider = new FakeProvider();
    let daemon: DaemonClient;
    provider.beforeProvision = async (spec) => {
      daemon = await createDaemonSession({
        sessionId: spec.sessionId,
        manifest,
        modules,
        artifactsDir: dir,
        ...(secret
          ? { secretNames: ["TEAM_COLLISION"], resolveSecret: () => receivers.teamId }
          : {}),
        launchBrowser: async () => ({
          page,
          cookies: createBrowserCookies(
            cdp as unknown as Parameters<typeof createBrowserCookies>[0],
            () => page.url(),
          ),
          close: () => context.close(),
        }),
      });
      cleanup.push(() => daemon.dispose());
    };
    // Keep the shared provider's lifecycle while routing actual invokes through
    // the real daemon, where redaction happens before the runner sees exports.
    provider.onProvision = (client) => {
      client.invokeImpl = (address, body) => daemon.invoke(address, body);
    };
    provider.beforeTeardown = () => daemon.dispose();
    const pool = new SessionPool({ scheduler: manualScheduler() });
    // Manual timers never elapse; ample budgets keep this focused on export behavior.
    pool.init({ cap: 1, queueTimeoutMs: 60_000, gangAssemblyTimeoutMs: 60_000 });
    const orchestrator = new Orchestrator({ provider, pool });
    cleanup.push(async () => orchestrator.dispose());
    const plan: ExpandedRunPlan = {
      persona: "casey",
      feature: "team.feature",
      phase: "when",
      rule: null,
      l2File: "business-actions/join.md",
      scenarioInstanceId: "join-team",
      stepText: "join a team",
      plan: parseRunPlanV1({
        version: 1,
        planId: "join-team",
        scenario: "Join a team",
        spec: { specVersion: 2, source: { kind: "action", id: "join" } },
        steps: [
          {
            call: { surface: "web", module: "teams", verb: "invite" },
            exports: { INVITE_URL: ".data.inviteUrl" },
          },
          {
            call: { surface: "web", module: "teams", verb: "join" },
            body: { url: "$INVITE_URL" },
            assert: [{ expr: ".data.joined == true", check: "Invite reaches the team" }],
          },
        ],
      }),
    };
    const result = await runPlans([plan], { orchestrator, baseUrl, browser: { mode: "real" } });
    const report = parseRunReport(JSON.parse(JSON.stringify(result.report)));
    expect(result.exitCode).toBe(passes ? 0 : 1);
    expect(report.finalizeStatus).toBe(passes ? "passed" : "failed");
    const scenario = report.scenarios[0];
    if (!scenario) throw new Error("missing scenario");
    const operations = flattenScenarioOperations(scenario.report);
    const invite = z
      .strictObject({
        inviteUrl: z.string(),
        teamId: z.string(),
        initial: z.string(),
        rotated: z.string(),
        issued: z.string(),
      })
      .parse(operations[0]?.envelope?.data);
    const expectedTeam = passes ? receivers.teamId : "<redacted-secret>";
    expect(invite.teamId).toBe(expectedTeam);
    expect(invite.inviteUrl).toBe(`${baseUrl}/invite/${expectedTeam}?token=business_invite`);
    expect([invite.initial, invite.rotated, invite.issued]).toEqual(
      Array(3).fill("<redacted-secret>"),
    );
    expect(
      z.strictObject({ joined: z.boolean() }).parse(operations[1]?.envelope?.data).joined,
    ).toBe(passes);
    const ladders =
      operations[0]?.envelope?.diagnostics.filter((d) => d.code === "attest.rest.request-ladder") ??
      [];
    expect(ladders).toHaveLength(3);
    const entries = ladders.flatMap((d) => browserRestLadderSchema.parse(d.detail).entries);
    expect(entries.every((entry) => entry.requestHeaders.cookie === "<redacted>")).toBe(true);
    const cookieResponses = entries.filter(
      (entry) => entry.responseHeaders["set-cookie"] !== undefined,
    );
    expect(cookieResponses).toHaveLength(2);
    expect(
      cookieResponses.every((entry) => entry.responseHeaders["set-cookie"] === "<redacted>"),
    ).toBe(true);
    // Chromium startup competes with other browser suites; this bounds the test,
    // not any runtime deadline or behavioral assertion.
  }, 30_000);
}
