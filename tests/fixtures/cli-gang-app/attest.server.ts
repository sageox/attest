import { fileURLToPath } from "node:url";
import { createAttestApp, defineSurface } from "@sageox/attest";
import { echoExecutor } from "./executors/echo.js";
import { createTestBackend } from "./test-backend.js";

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
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: {
    // Test seam: an absolute value must be used verbatim, not resolved under
    // the app dir.
    runsRoot: process.env.ATTEST_CLI_RUNS_ROOT ?? ".attest/runs",
    cacheRoot: ".attest/cache",
  },
  // `secretNames` approves a host-env secret by name; the adapter resolves it.
  session: {
    secretNames: ["FIXTURE_API_KEY"],
    allowHosts: [],
  },
});

app.useSessionProvider(
  createTestBackend({
    artifactsRoot:
      process.env.ATTEST_CLI_RUNS_ROOT ?? fileURLToPath(new URL("./.attest/runs", import.meta.url)),
    // Test seam: fail one persona's session standup, so a run can mix a
    // bootstrap fault with a business-assertion failure.
    ...(process.env.ATTEST_FIXTURE_FAIL_BOOT_PERSONA !== undefined
      ? { failBootPersona: process.env.ATTEST_FIXTURE_FAIL_BOOT_PERSONA }
      : {}),
  }),
);

const board = app.registerSurface(defineSurface({ id: "board", title: "Greeting board" }));

app.registerDrivers({
  surface: board,
  root: new URL("./acceptance/drivers/board/", import.meta.url),
});

app.registerExecutor(echoExecutor);

export default app;
