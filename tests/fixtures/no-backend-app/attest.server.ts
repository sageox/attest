import { createAttestApp } from "@sageox/attest";

// Configures no backend and registers nothing else, so the `attest exec`
// refusal (ADR-004 decision 11) cannot be mistaken for a corpus problem.

const app = createAttestApp({
  project: {
    name: "no-backend-fixture",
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
});

export default app;
