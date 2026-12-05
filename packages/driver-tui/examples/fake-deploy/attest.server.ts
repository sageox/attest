import { createAttestApp, defineSurface } from "@sageox/attest";
import { tuiExecutor } from "@sageox/attest-driver-tui";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "fake-deploy",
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
    // The tool runs inside the session, so it is staged there like any fixture.
    fixtures: [
      {
        source: new URL("./app/fake-deploy.mjs", import.meta.url),
        location: "/fixtures/fake-deploy/fake-deploy.mjs",
      },
    ],
  },
});

const terminal = app.registerSurface(defineSurface({ id: "terminal" }));
app.registerDrivers({
  surface: terminal,
  root: new URL("./acceptance/drivers/terminal/", import.meta.url),
});
app.registerExecutor(tuiExecutor);
app.useSessionProvider(shuruProvider({}));

export default app;
