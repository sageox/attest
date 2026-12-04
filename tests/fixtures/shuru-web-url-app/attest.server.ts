import { createAttestApp, defineSurface, webExecutor } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "shuru-web-url-fixture",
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
  // The host fixture uses plain HTTP on its LAN address, supplied by --base-url.
  session: { allowAllHosts: true, secretNames: ["ANTHROPIC_API_KEY"] },
});

const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
// Stagehand still requires model configuration at launch. These native actions
// never call it; the test binds an invented key to make accidental calls fail.
app.registerExecutor(webExecutor, {
  model: "anthropic/claude-sonnet-5",
  // Real VM/browser scheduling may be slow; this bounds hangs without making
  // the successful fixture depend on a narrow wall-clock assertion.
  timeoutMs: 20_000,
  evidence: { dom: true },
});
app.useSessionProvider(
  shuruProvider({
    secrets: {
      ANTHROPIC_API_KEY: { env: "ATTEST_URL_PROOF_SYNTHETIC_KEY", hosts: ["api.anthropic.com"] },
    },
  }),
);

export default app;
