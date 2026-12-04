import { createAttestApp, defineSurface, judgeExecutor } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "synthetic-semantic-judge",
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
  session: {
    baseUrl: "https://example.test",
    allowHosts: ["api.anthropic.com"],
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});
app.useSessionProvider(
  shuruProvider({
    secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } },
  }),
);
const text = app.registerSurface(defineSurface({ id: "text" }));
app.registerDrivers({
  surface: text,
  root: new URL("./acceptance/drivers/text/", import.meta.url),
});
app.registerExecutor(judgeExecutor, {
  model: "anthropic/claude-haiku-4-5",
  temperature: 0,
  maxTokens: 256,
});
export default app;
