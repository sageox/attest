import { fileURLToPath } from "node:url";
import { type WarmupPlan, createAttestApp, defineSurface } from "@sageox/attest";
import { webExecutor } from "./executors/web.js";
import { createTestBackend } from "./test-backend.js";

// Test seam: a warm-up whose step body carries an absolute plain-HTTP target,
// for the SNI-hang refusal. The driver ignores `url`; only the preflight reads it.
const plainHttpWarmup: WarmupPlan = {
  scenario: "Warm the sign-in route",
  persona: "casey",
  steps: [
    {
      phase: "given",
      stepText: "the sign-in route is interactive",
      operations: [
        {
          call: { surface: "web", module: "nav", verb: "open" },
          body: { path: "/sign-in", url: "http://sut.example.com:3000/sign-in" },
          assert: [{ expr: ".data.opened == true", check: "the sign-in route opens" }],
        },
      ],
    },
  ],
};

// Refused at load: an inline compare would turn a typo'd value into "no
// warm-up", and a test would pass having armed nothing.
const fixtureWarmup = process.env.ATTEST_FIXTURE_WARMUP;
if (fixtureWarmup !== undefined && fixtureWarmup !== "plain-http") {
  throw new Error(
    `ATTEST_FIXTURE_WARMUP=${JSON.stringify(fixtureWarmup)} names no warm-up this fixture declares; the only kind is "plain-http"`,
  );
}

const app = createAttestApp({
  project: {
    name: "cli-web-fixture",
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
  // Test seam: each preflight refusal is reached only once the earlier
  // declarations are coherent, so a test declares exactly the posture its gate
  // needs.
  ...(process.env.ATTEST_FIXTURE_ALLOW_HOSTS ||
  process.env.ATTEST_FIXTURE_SECRET_NAMES ||
  process.env.ATTEST_FIXTURE_ALLOW_ALL_HOSTS === "1"
    ? {
        session: {
          ...(process.env.ATTEST_FIXTURE_ALLOW_HOSTS
            ? { allowHosts: process.env.ATTEST_FIXTURE_ALLOW_HOSTS.split(",") }
            : {}),
          ...(process.env.ATTEST_FIXTURE_SECRET_NAMES
            ? { secretNames: process.env.ATTEST_FIXTURE_SECRET_NAMES.split(",") }
            : {}),
          ...(process.env.ATTEST_FIXTURE_ALLOW_ALL_HOSTS === "1"
            ? { allowAllHosts: true as const }
            : {}),
        },
      }
    : {}),
  ...(fixtureWarmup !== undefined ? { warmup: plainHttpWarmup } : {}),
});

const backend = createTestBackend({
  artifactsRoot: fileURLToPath(new URL("./.attest/runs", import.meta.url)),
});

// Test seam for the model preflight, which runs after the browser-capability
// refusal and needs a backend that clears it. It lives here rather than in
// test-backend.ts so the adapter copies stay byte-identical.
app.useSessionProvider(
  process.env.ATTEST_FIXTURE_REAL_BROWSER === "1"
    ? {
        ...backend,
        capabilities: {
          // Claimed only with an allowlist: declaring hosts to a backend that
          // enforces none is itself a refusal (ADR-004 D6).
          enforcesNetworkAllowlist: process.env.ATTEST_FIXTURE_ALLOW_HOSTS !== undefined,
          supportsRealBrowser: true,
        },
      }
    : backend,
);

const web = app.registerSurface(defineSurface({ id: "web", title: "Web" }));

app.registerDrivers({
  surface: web,
  root: new URL("./acceptance/drivers/web/", import.meta.url),
});

app.registerExecutor(webExecutor);

export default app;
