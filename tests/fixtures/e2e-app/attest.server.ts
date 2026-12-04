import { fileURLToPath } from "node:url";
import { createAttestApp, defineSurface } from "@sageox/attest";
import { echoExecutor } from "./executors/echo.js";
import { createTestBackend } from "./test-backend.js";

const app = createAttestApp({
  project: {
    name: "e2e-fixture",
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
    runsRoot: ".attest/runs",
    cacheRoot: ".attest/cache",
  },
  // `secretNames` approves a host-env secret by name; the adapter resolves it.
  session: {
    secretNames: ["FIXTURE_API_KEY"],
    allowHosts: [],
  },
});

// The evidence root is the runs root configured above, so the probe's
// subprocess logs land beside the report.
app.useSessionProvider(
  createTestBackend({ artifactsRoot: fileURLToPath(new URL("./.attest/runs", import.meta.url)) }),
);

const board = app.registerSurface(defineSurface({ id: "board", title: "Collaboration board" }));

app.registerDrivers({
  surface: board,
  root: new URL("./acceptance/drivers/board/", import.meta.url),
});

app.registerExecutor(echoExecutor);

export default app;
