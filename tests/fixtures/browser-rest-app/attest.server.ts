import { createAttestApp, restApiExecutor, webExecutor, webSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";
const appUrl = process.env.BROWSER_REST_APP_URL;
const mailUrl = process.env.BROWSER_REST_MAIL_URL;
const mailToken = process.env.BROWSER_REST_MAIL_TOKEN;
if (!appUrl || !mailUrl || !mailToken) throw new Error("Receiver configuration is required");
const app = createAttestApp({
  project: {
    name: "browser-rest-proof",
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
    allowAllHosts: true,
    // The model is configured for browser launch but no action calls it.
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});
const web = app.registerSurface(webSurface);
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" });
app.registerExecutor(restApiExecutor, {
  baseUrl: appUrl,
  targets: {
    app: { baseUrl: appUrl },
    mail: {
      baseUrl: mailUrl,
      defaultHeaders: { Authorization: `Bearer ${mailToken}`, "X-Mail": "mail" },
    },
  },
});
app.useSessionProvider(
  shuruProvider({
    secrets: {
      ANTHROPIC_API_KEY: { env: "BROWSER_REST_UNUSED_MODEL_KEY", hosts: ["api.anthropic.com"] },
    },
  }),
);
export default app;
