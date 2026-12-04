import { createAttestApp, defineSurface } from "../../../src/index.js";
import { claudeCodeTuiExecutor, cliExecutor, restApiExecutor, webExecutor } from "./executors.js";

// Type-shape and tracer material only (tests/app/plan-example.test.ts,
// tests/tracer.test.ts): no provider is declared and no session ever runs.
// Hosts and secret names are synthetic.

const app = createAttestApp({
  project: {
    name: "example-app",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/*.md",
    verifications: "verifications/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: ["@pending", "@speculative", "@wip"],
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
  // These names are credentials: they travel as approved names the adapter
  // resolves, never as values (ADR-004 decisions 5 and 7).
  session: {
    allowHosts: ["app.example.test", "*.app.example.test"],
    secretNames: ["ANTHROPIC_API_KEY", "APP_TOKEN"],
  },
});

const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));
const cli = app.registerSurface(defineSurface({ id: "cli", title: "CLI" }));
const restApi = app.registerSurface(defineSurface({ id: "rest-api", title: "REST API" }));
const tui = app.registerSurface(defineSurface({ id: "tui", title: "Claude Code TUI" }));
const harness = app.registerSurface(
  defineSurface({
    id: "harness",
    title: "Session setup",
    visibility: "internal",
    allowedCallers: ["runner"],
  }),
);

app.registerDrivers({
  surface: web,
  root: new URL("./acceptance/drivers/web/", import.meta.url),
});
app.registerDrivers({
  surface: cli,
  root: new URL("./acceptance/drivers/cli/", import.meta.url),
});
app.registerDrivers({
  surface: restApi,
  root: new URL("./acceptance/drivers/api/", import.meta.url),
  exclude: ["api-curl.ts"],
});
app.registerDrivers({
  surface: tui,
  root: new URL("./acceptance/drivers/tui/", import.meta.url),
});
app.registerDrivers({
  surface: harness,
  root: new URL("./acceptance/drivers/harness/", import.meta.url),
  visibility: "internal",
});

app.registerExecutor(webExecutor, {
  cache: { root: ".attest/cache/web" },
});
app.registerExecutor(cliExecutor);
app.registerExecutor(restApiExecutor, {
  baseUrl: { fromEnv: "BDD_BASE_URL" },
});
app.registerExecutor(claudeCodeTuiExecutor, { command: "claude" });

export default app;
