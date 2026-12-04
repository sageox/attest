import { createAttestApp, webExecutor, webSurface } from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "scorekeeper",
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
    // The browser runs inside Shuru. Stage the same files a reader opens locally.
    baseUrl: "file:///fixtures/scorekeeper/index.html",
    fixtures: [
      {
        source: new URL("./app/index.html", import.meta.url),
        location: "/fixtures/scorekeeper/index.html",
      },
      {
        source: new URL("./app/scorekeeper.js", import.meta.url),
        location: "/fixtures/scorekeeper/scorekeeper.js",
      },
    ],
  },
});

const web = app.registerSurface(webSurface);
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(webExecutor);
app.useSessionProvider(shuruProvider({}));

export default app;
