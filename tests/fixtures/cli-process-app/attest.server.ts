import { cliExecutor, createAttestApp, webExecutor, webSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "cli-process-fixture",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: ["@failure"],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  session: {
    baseUrl: "http://127.0.0.1",
    allowHosts: ["api.anthropic.com"],
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});
const web = app.registerSurface(webSurface);
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(cliExecutor);
app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5", timeoutMs: 60_000 });
app.useSessionProvider(
  shuruProvider({
    secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } },
  }),
);
export default app;
