import { createAttestApp, defineSurface } from "@sageox/attest";
import { tuiExecutor } from "@sageox/attest-driver-tui";
import { shuruProvider } from "@sageox/attest/backends/shuru";

const app = createAttestApp({
  project: {
    name: "claude-code",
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
    allowHosts: ["api.anthropic.com"],
    secretNames: ["ANTHROPIC_API_KEY"],
  },
});

const terminal = app.registerSurface(defineSurface({ id: "terminal" }));
app.registerDrivers({
  surface: terminal,
  root: new URL("./acceptance/drivers/terminal/", import.meta.url),
});
// A first answer can take minutes; every wait in the driver sets its own deadline.
app.registerExecutor(tuiExecutor, { defaultTimeoutMs: 180_000 });
app.useSessionProvider(
  shuruProvider({
    secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } },
  }),
);

export default app;
