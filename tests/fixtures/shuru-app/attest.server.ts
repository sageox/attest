import { cliExecutor, createAttestApp, defineSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";
import { echoExecutor } from "./executors/echo.js";

// The only backend-specific line is `shuruProvider(...)`, and it is told
// nothing about this project (ADR-004 D3).

const app = createAttestApp({
  project: {
    name: "shuru-fixture",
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
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  // Empty `allowHosts` is deny-all, which this backend enforces.
  session: { allowHosts: [] },
});

const board = app.registerSurface(defineSurface({ id: "board", title: "Greeting board" }));

app.registerDrivers({
  surface: board,
  root: new URL("./acceptance/drivers/board/", import.meta.url),
});

app.registerExecutor(echoExecutor);

// A built-in executor (ADR-004 D10): there is no project source to bundle, and
// its factory comes from the runtime the adapter mounts into the session.
app.registerExecutor(cliExecutor);

app.useSessionProvider(shuruProvider({}));

export default app;
