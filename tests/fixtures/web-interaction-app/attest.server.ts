import { createAttestApp, webExecutor, webSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";
const appUrl = process.env.WEB_INTERACTION_URL;
if (!appUrl) throw new Error("Receiver URL is required");
const app = createAttestApp({
  project: {
    name: "web-interaction-proof",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: [],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  session: {
    baseUrl: appUrl,
    // Existing explicit LAN-HTTP posture; browser credentials confer no egress grant.
    allowAllHosts: true,
    // The model is configured for browser launch but no action calls it.
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});
const web = app.registerSurface(webSurface);
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" });
app.useSessionProvider(
  shuruProvider({
    secrets: {
      ANTHROPIC_API_KEY: { env: "WEB_INTERACTION_UNUSED_MODEL_KEY", hosts: ["api.anthropic.com"] },
    },
  }),
);
export default app;
