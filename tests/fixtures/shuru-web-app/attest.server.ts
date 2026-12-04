import { createAttestApp, defineSurface, webExecutor } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

// A real run spends provider tokens, so this project is exercised only by the
// env-gated tests/backends/shuru/real-llm.tier1.test.ts.

const app = createAttestApp({
  project: {
    name: "shuru-web-fixture",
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
  // Allowlist: the SUT, the model's provider API and the act click's
  // destination. The secret is approved by name; its value stays host-side.
  session: {
    baseUrl: "https://example.com/",
    allowHosts: ["api.anthropic.com", "example.com", "www.iana.org", "iana.org"],
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});

const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));

app.registerDrivers({
  surface: web,
  root: new URL("./acceptance/drivers/web/", import.meta.url),
});

app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5", timeoutMs: 60_000 });

// The approved name binds to a host env var, usable only toward the provider
// host.
app.useSessionProvider(
  shuruProvider({
    secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } },
  }),
);

export default app;
