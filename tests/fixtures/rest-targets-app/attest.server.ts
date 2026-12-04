import { cliExecutor, createAttestApp, restApiExecutor, restApiSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const mailUrl = process.env.REST_PROOF_MAIL_URL;
const appUrl = process.env.REST_PROOF_APP_URL;
if (!mailUrl || !appUrl) throw new Error("Both receiver URLs are required");
const app = createAttestApp({
  project: {
    name: "rest-targets-proof",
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
    // This local HTTP proof explicitly opts into the existing LAN recipe.
    // Target registration itself must never widen egress; the report pins this grant.
    allowAllHosts: true,
    // Synthetic bindings let the real daemon prove value redaction without external secrets.
    env: {
      MAIL_TOKEN: "synthetic-mail-proof",
      APP_TOKEN: "synthetic-app-proof",
      SESSION_COOKIE: "synthetic-session-proof",
    },
    fixtures: [
      {
        source: new URL("./data/input.bin", import.meta.url),
        location: "/fixtures/media/input.bin",
      },
    ],
  },
});
const surface = app.registerSurface(restApiSurface);
app.registerDrivers({ surface, root: new URL("./acceptance/drivers/rest-api/", import.meta.url) });
app.registerExecutor(restApiExecutor, {
  baseUrl: mailUrl,
  defaultHeaders: { "X-Primary": "primary" },
  targets: {
    mail: { baseUrl: mailUrl, defaultHeaders: { "X-Mail": "mail" } },
    app: { baseUrl: appUrl, defaultHeaders: { "X-App": "app" } },
  },
});
app.registerExecutor(cliExecutor);
app.useSessionProvider(shuruProvider({}));
export default app;
