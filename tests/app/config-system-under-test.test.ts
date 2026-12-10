import { describe, expect, it } from "vitest";
import { appConfigHash } from "../../src/compiler/index.js";
import { diagnosticSchema } from "../../src/contracts/index.js";
import { AttestError, parseAttestConfig } from "../../src/index.js";

function validConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: {
      name: "demo",
      acceptanceRoot: new URL("file:///tmp/acceptance/"),
      features: "features/**/*.feature",
      businessActions: "business-actions/*.md",
      verifications: "verifications/*.md",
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
    ...extra,
  };
}

function offenseOf(raw: Record<string, unknown>) {
  try {
    parseAttestConfig(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(AttestError);
    return diagnosticSchema.parse((err as AttestError).diagnostics[0]);
  }
  throw new Error("expected parseAttestConfig to throw");
}

describe("systemUnderTest", () => {
  it("isAbsentByDefault: no declaration starts nothing", () => {
    expect(parseAttestConfig(validConfig()).systemUnderTest).toBeUndefined();
  });

  it("fillsTheDocumentedDefaults: no args, no extra env, a two-minute ready wait", () => {
    const config = parseAttestConfig(
      validConfig({
        systemUnderTest: { command: "pnpm", ready: { url: "http://localhost:3000/health" } },
      }),
    );
    expect(config.systemUnderTest).toEqual({
      command: "pnpm",
      args: [],
      env: {},
      ready: { url: "http://localhost:3000/health", timeoutMs: 120_000 },
    });
  });

  it("keepsEveryDeclaredFieldVerbatim", () => {
    const cwd = new URL("file:///tmp/app/");
    const block = {
      command: "pnpm",
      args: ["dev", "--port", "3000"],
      cwd,
      env: { PORT: "3000" },
      ready: { url: "https://localhost:3000/", timeoutMs: 5_000 },
      reuseExisting: true,
    };
    expect(parseAttestConfig(validConfig({ systemUnderTest: block })).systemUnderTest).toEqual(
      block,
    );
  });

  it.each([
    ["a URL with no scheme", { url: "localhost:3000" }],
    ["a non-HTTP scheme", { url: "file:///tmp/ready" }],
    ["a zero timeout", { url: "http://localhost:3000", timeoutMs: 0 }],
  ])("rejectsAReadyCheckItCannotPoll: %s", (_name, ready) => {
    const diag = offenseOf(validConfig({ systemUnderTest: { command: "pnpm", ready } }));
    expect(diag.code).toBe("attest.config.invalid");
    expect(diag.message).toContain("systemUnderTest.ready");
  });

  it("rejectsAnUnknownKey: a typo is not silently ignored", () => {
    const diag = offenseOf(
      validConfig({
        systemUnderTest: { command: "pnpm", ready: { url: "http://localhost" }, readyUrl: "x" },
      }),
    );
    expect(diag.message).toContain("readyUrl");
  });

  it("rejectsAnEnvNameNoEnvironmentCanHold", () => {
    const diag = offenseOf(
      validConfig({
        systemUnderTest: {
          command: "pnpm",
          env: { "NOT A NAME": "x" },
          ready: { url: "http://localhost" },
        },
      }),
    );
    expect(diag.message).toContain('systemUnderTest.env["NOT A NAME"]');
  });

  it("rejectsAPrototypePollutionKeyInItsEnv: the record parse would drop it silently", () => {
    const env = JSON.parse('{"__proto__": {"polluted": "yes"}}');
    const diag = offenseOf(
      validConfig({
        systemUnderTest: { command: "pnpm", env, ready: { url: "http://localhost" } },
      }),
    );
    expect(diag.code).toBe("attest.config.forbidden-key");
    expect(diag.message).toContain("systemUnderTest.env.__proto__");
  });
});

describe("suites", () => {
  it("keepsANamedSelectionVerbatim", () => {
    const suites = {
      smoke: { tags: ["@smoke"] },
      "auth.v2": { scope: ["features/auth"], scenarios: ["Sign in"] },
    };
    expect(parseAttestConfig(validConfig({ suites })).suites).toEqual(suites);
  });

  it.each([["--smoke"], ["has space"], [""]])(
    "rejectsANameThatWouldNeedQuotingOrReadAsAFlag: %j",
    (name) => {
      const diag = offenseOf(validConfig({ suites: { [name]: { tags: ["@x"] } } }));
      expect(diag.code).toBe("attest.config.invalid");
    },
  );

  it("rejectsAnEmptySelectorList: [] would read as a selector that selects nothing", () => {
    const diag = offenseOf(validConfig({ suites: { smoke: { tags: [] } } }));
    expect(diag.message).toContain("suites.smoke.tags");
  });

  it("rejectsAPrototypePollutionSuiteName", () => {
    const suites = JSON.parse('{"__proto__": {"tags": ["@x"]}}');
    const diag = offenseOf(validConfig({ suites }));
    expect(diag.code).toBe("attest.config.forbidden-key");
  });
});

describe("neither changes what compile emits", () => {
  it("staysOutOfTheCompileRelevantConfigHash: declaring them never stales the artifacts", () => {
    const plain = parseAttestConfig(validConfig());
    const declared = parseAttestConfig(
      validConfig({
        systemUnderTest: { command: "pnpm", ready: { url: "http://localhost:3000" } },
        suites: { smoke: { tags: ["@smoke"] } },
      }),
    );
    expect(appConfigHash(declared, [])).toBe(appConfigHash(plain, []));
  });
});
