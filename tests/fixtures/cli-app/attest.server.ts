import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type WarmupPlan,
  cliExecutor,
  createAttestApp,
  defineExecutor,
  defineSurface,
  screenExecutor,
} from "@sageox/attest";
import { echoExecutor } from "./executors/echo.js";
import { createTestBackend } from "./test-backend.js";

/**
 * Test seam, selected by ATTEST_FIXTURE_WARMUP:
 * - `pass`: the check holds.
 * - `fail`: the check cannot hold.
 * - `web`: dispatches through the web surface ATTEST_FIXTURE_WEB=1 registers.
 * - `typo`: calls a verb no driver registers (`postt`).
 * - `throw`: calls a verb that throws inside the session.
 *
 * Any other value is refused at load: the plan builder's default branch is
 * `pass`, so an unchecked typo would silently declare a passing warm-up.
 */
const WARMUP_KINDS = ["pass", "fail", "web", "typo", "throw"] as const;
type WarmupKind = (typeof WARMUP_KINDS)[number];

function parseWarmupKind(value: string): WarmupKind {
  if ((WARMUP_KINDS as readonly string[]).includes(value)) return value as WarmupKind;
  throw new Error(
    `ATTEST_FIXTURE_WARMUP=${JSON.stringify(value)} names no fixture warm-up; expected one of ${WARMUP_KINDS.join(", ")}`,
  );
}

function fixtureWarmup(kind: WarmupKind): WarmupPlan {
  if (kind === "web") {
    return {
      scenario: "Warm the home route",
      persona: "casey",
      steps: [
        {
          phase: "given",
          stepText: "the home route is interactive",
          operations: [
            {
              call: { surface: "web", module: "nav", verb: "open" },
              body: { path: "/" },
              assert: [
                {
                  expr: ".data.opened == true",
                  check: "the home page opens before scenarios begin",
                },
              ],
            },
          ],
        },
      ],
    };
  }
  return {
    scenario: "Warm the greeting board",
    persona: "casey",
    steps: [
      {
        phase: "given",
        stepText: "the greeting board echo path is warm",
        operations: [
          {
            call: {
              surface: "board",
              module: "greetings",
              verb: kind === "typo" ? "postt" : "post",
            },
            body: { channel: kind === "throw" ? "unreachable" : "warmup" },
            assert: [
              {
                expr:
                  kind === "fail"
                    ? '.data.echoed == "never"'
                    : '.data.echoed == "echo:posted:warmup"',
                check: "the board echoes a greeting before scenarios begin",
              },
            ],
          },
        ],
      },
    ],
  };
}

const app = createAttestApp({
  project: {
    name: "cli-fixture",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: ["@wip"],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    // Test seam: ATTEST_FIXTURE_GATE_OFF=1 disables the freshness gate so a test
    // can exec with no committed manifest.
    requireFreshBeforeExpand: process.env.ATTEST_FIXTURE_GATE_OFF !== "1",
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: {
    // Test seam: an absolute ATTEST_CLI_RUNS_ROOT must be honored verbatim, not
    // mirrored under the app directory.
    runsRoot: process.env.ATTEST_CLI_RUNS_ROOT ?? ".attest/runs",
    cacheRoot: ".attest/cache",
  },
  // `secretNames` approves a host-env secret by name; no value reaches the config.
  session: {
    secretNames: ["FIXTURE_API_KEY"],
    // Test seam: declares hosts this project's host-process backend cannot
    // enforce, so exec must refuse the run (ADR-004 decision 6).
    allowHosts: process.env.ATTEST_FIXTURE_ALLOW_HOSTS?.split(",") ?? [],
  },
  ...(process.env.ATTEST_FIXTURE_WARMUP !== undefined
    ? { warmup: fixtureWarmup(parseWarmupKind(process.env.ATTEST_FIXTURE_WARMUP)) }
    : {}),
  ...(process.env.ATTEST_FIXTURE_FIRST_PARENT_REFERENCES !== undefined
    ? {
        publication: {
          firstParentReferences: new RegExp(process.env.ATTEST_FIXTURE_FIRST_PARENT_REFERENCES),
        },
      }
    : {}),
});

// Adapter evidence goes under the runs root configured above, so captured
// output lands beside the run report.
const artifactsRoot =
  process.env.ATTEST_CLI_RUNS_ROOT ?? fileURLToPath(new URL("./.attest/runs", import.meta.url));
app.useSessionProvider(
  createTestBackend({
    artifactsRoot,
    // Test seam: fails one persona's session standup.
    ...(process.env.ATTEST_FIXTURE_FAIL_BOOT_PERSONA !== undefined
      ? { failBootPersona: process.env.ATTEST_FIXTURE_FAIL_BOOT_PERSONA }
      : {}),
    // Test seam: a provider teardown fault on an otherwise passing run.
    ...(process.env.ATTEST_FIXTURE_FAIL_TEARDOWN === "1" ? { failTeardown: true } : {}),
    // Test seam: a backend that cannot stage executor packages.
    ...(process.env.ATTEST_FIXTURE_NO_PACKAGE_SUPPORT === "1"
      ? { withoutExecutorPackages: true }
      : {}),
  }),
);

// Test seam: a non-adapter object carrying portable settings, a shape nothing
// reads; exec must refuse it.
if (process.env.ATTEST_FIXTURE_LEGACY_PROVIDER === "1") {
  app.useSessionProvider({ passEnv: ["FIXTURE_API_KEY"], allowHosts: [] });
}

// Test seam: records the file list the core hands the adapter (ADR-004 D3),
// then delegates to this project's backend so the run still completes.
if (process.env.ATTEST_FIXTURE_RECORD_FILES !== undefined) {
  const recordTo = process.env.ATTEST_FIXTURE_RECORD_FILES;
  const inner = createTestBackend({ artifactsRoot });
  app.useSessionProvider({
    capabilities: {
      ...(inner.capabilities ?? { enforcesNetworkAllowlist: false, supportsRealBrowser: false }),
      // Test seam: claims a browser so the browser request reaches the spec;
      // the inner backend still boots the dry-run stub.
      ...(process.env.ATTEST_FIXTURE_RECORD_CLAIMS_BROWSER === "1"
        ? { supportsRealBrowser: true }
        : {}),
    },
    provision(spec) {
      writeFileSync(
        recordTo,
        JSON.stringify(
          {
            locations: spec.files.map((f) => f.location),
            manifest: spec.files.find((f) => f.location.endsWith("/manifest.json"))?.content,
            browser: spec.browser ?? null,
            executorPackages: (spec.executorPackages ?? []).map((pkg) => ({
              name: pkg.name,
              version: pkg.version,
            })),
          },
          null,
          2,
        ),
      );
      return inner.provision(spec);
    },
  });
}

// Test seam: declares the optional backend cleanup hook and appends one line
// per invocation, so a test can assert that only `attest prune` calls it.
if (process.env.ATTEST_FIXTURE_CLEANUP_LOG !== undefined) {
  const logPath = process.env.ATTEST_FIXTURE_CLEANUP_LOG;
  const inner = createTestBackend({ artifactsRoot });
  app.useSessionProvider({
    capabilities: inner.capabilities,
    provision: (spec) => inner.provision(spec),
    async cleanup() {
      appendFileSync(logPath, "cleanup\n");
      return { report: "reclaimed 2 leftover instances" };
    },
  });
}

const board = app.registerSurface(defineSurface({ id: "board", title: "Greeting board" }));

app.registerDrivers({
  surface: board,
  root: new URL("./acceptance/drivers/board/", import.meta.url),
});

app.registerExecutor(echoExecutor);

// Test seam: a second surface for a run whose selection has no web step while
// a web warm-up is declared. The test stages this surface's corpus. The
// executor id must be `web`: that id is what makes a step count as web-shaped.
if (process.env.ATTEST_FIXTURE_WEB === "1") {
  const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));
  app.registerDrivers({
    surface: web,
    root: new URL("./acceptance/drivers/web/", import.meta.url),
  });
  app.registerExecutor(
    defineExecutor({
      id: "web",
      defaults: {},
      evidence: {},
      runtime: { module: "./executors/web-factory.js", exportName: "createWebExecutor" },
      actions: {},
    }),
  );
}

// Test seam: registers a built-in executor, whose factory lives in the
// session runtime (ADR-004 D10) rather than in project source.
if (process.env.ATTEST_FIXTURE_BUILTIN_EXECUTOR === "1") {
  app.registerExecutor(cliExecutor);
}

// Test seam: an executor package the test installs into this project's
// node_modules. The session instantiates every registered executor at boot,
// so a passing run proves the package was declared, shipped, staged and bound.
if (process.env.ATTEST_FIXTURE_EXECUTOR_PACKAGE === "1") {
  app.registerExecutor(
    defineExecutor({
      id: "echo-pkg",
      defaults: { greeting: "hello", id: "echo-pkg" },
      runtime: { module: "@fixture/attest-echo-executor", exportName: "createEchoExecutor" },
      actions: {},
    }),
  );
}

// Test seam: the drawing executor, which asks every session for a render-only browser.
if (process.env.ATTEST_FIXTURE_SCREEN === "1") {
  app.registerExecutor(screenExecutor);
}

export default app;
