import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { attestConfigSchema } from "../../src/app/config.js";
import type { SessionConfig } from "../../src/app/config.js";
import type { JsonObject } from "../../src/contracts/json.js";
import {
  PROVIDERS_WITHOUT_ONE_API_HOST,
  PROVIDER_API_HOSTS,
  PROVIDER_API_KEY_ENV_VARS,
  modelProviderOf,
  providerApiHostOf,
  providerApiKeyEnvVarsOf,
  sessionReachesHost,
  webPlainHttpRefusal,
  webRealModeRefusal,
} from "../../src/executors/web-preflight.js";

// Refusals are asserted on the load-bearing substrings of the remedy (the
// config line, the host, the flag) rather than the whole message, so rewording
// stays free and dropping a remedy does not.

function session(overrides: Partial<SessionConfig> = {}): SessionConfig {
  return attestConfigSchema.shape.session.parse({ ...overrides });
}

function webConfig(config: JsonObject): JsonObject {
  return config;
}

const ANTHROPIC = "anthropic/claude-sonnet-5";
const ANTHROPIC_KEY = "ANTHROPIC_API_KEY";

/** Stagehand's own `providerEnvVarMap`, parsed out of the installed package.
 *  Values are normalized to arrays (only `google` holds an array). */
function stagehandProviderEnvVarMap(): Record<string, string[]> {
  const utils = fileURLToPath(
    new URL("../../node_modules/@browserbasehq/stagehand/dist/esm/lib/utils.js", import.meta.url),
  );
  const source = readFileSync(utils, "utf8");
  const block = source.match(/export const providerEnvVarMap = \{([\s\S]*?)\n\};/);
  // Fail loudly if the dist layout moves, rather than pass vacuously.
  expect(block, `providerEnvVarMap not found in ${utils}`).not.toBeNull();
  const entries = [
    ...(block as RegExpMatchArray)[1].matchAll(/^\s{4}([A-Za-z0-9_]+):\s*(.+?),?$/gm),
  ].map(([, prefix, literal]) => {
    const parsed = JSON.parse(literal as string) as string | string[];
    return [prefix as string, Array.isArray(parsed) ? parsed : [parsed]] as const;
  });
  expect(entries.length).toBeGreaterThan(5);
  return Object.fromEntries(entries);
}

describe("provider prefix → API host / key-name tables (Stagehand 3.3.0 vocabulary)", () => {
  it("coversEveryProviderStagehandCanResolveAKeyFor: no prefix falls through unmapped and unnamed", () => {
    // A dependency bump that adds a provider fails here until the prefix gets an
    // API host or is named host-less. The static table exists so `attest` does
    // not import Stagehand's ~52 MB closure on every invocation.
    const unclassified = Object.keys(stagehandProviderEnvVarMap()).filter(
      (p) => PROVIDER_API_HOSTS[p] === undefined && !PROVIDERS_WITHOUT_ONE_API_HOST.has(p),
    );
    expect(unclassified).toEqual([]);
    // Set equality, not one-way coverage: a stale or misspelled extra key in the
    // host table would otherwise survive forever.
    expect(Object.keys(PROVIDER_API_HOSTS).sort()).toEqual(
      Object.keys(stagehandProviderEnvVarMap())
        .filter((p) => !PROVIDERS_WITHOUT_ONE_API_HOST.has(p))
        .sort(),
    );
  });

  it("mirrorsStagehandsKeyEnvVarNamesExactly: the column the secretNames refusal is computed from", () => {
    // Equality, not coverage: this table decides whether a declared name matches
    // the one Stagehand reads, so a missed rename or new alternative would refuse
    // a correctly configured run.
    expect(PROVIDER_API_KEY_ENV_VARS).toEqual(stagehandProviderEnvVarMap());
  });

  it("readsGoogleAsAnyOfItsThreeNames: Stagehand takes the first that carries a value", () => {
    expect(providerApiKeyEnvVarsOf("google/gemini-2.5-pro")).toEqual([
      "GEMINI_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GOOGLE_API_KEY",
    ]);
    expect(providerApiKeyEnvVarsOf(ANTHROPIC)).toEqual([ANTHROPIC_KEY]);
  });

  it("namesNoKeyForAKeylessOrDeploymentSpecificProviderOrAnUnknownPrefix", () => {
    // bedrock/ollama read no key at all; azure/vertex use credentials this module
    // cannot see, so a missing declaration there is not evidence of a missing key.
    for (const model of [
      "bedrock/anthropic.claude",
      "ollama/llama3",
      "azure/gpt-5",
      "vertex/gemini-2.5-pro",
      "brandnew/model-x",
      "claude-sonnet-5",
    ]) {
      expect(providerApiKeyEnvVarsOf(model), model).toBeUndefined();
    }
  });

  it("mapsThePrefixBeforeTheFirstSlashOnly: a model name may carry further slashes", () => {
    expect(modelProviderOf("anthropic/claude-sonnet-5")).toBe("anthropic");
    expect(modelProviderOf("togetherai/meta-llama/Llama-3-70b")).toBe("togetherai");
    expect(providerApiHostOf("openai/gpt-5")).toBe("api.openai.com");
    expect(providerApiHostOf("google/gemini-2.5-pro")).toBe("generativelanguage.googleapis.com");
  });

  it("hasNoHostForAnUnprefixedOrDeploymentSpecificModel: skip the check, never invent a host", () => {
    // An Azure resource, a Vertex/Bedrock region and a local Ollama have no fixed
    // endpoint to check an allowlist against.
    expect(providerApiHostOf("claude-sonnet-5")).toBeUndefined();
    expect(providerApiHostOf("azure/gpt-5")).toBeUndefined();
    expect(providerApiHostOf("vertex/gemini-2.5-pro")).toBeUndefined();
    expect(providerApiHostOf("bedrock/anthropic.claude")).toBeUndefined();
    expect(providerApiHostOf("ollama/llama3")).toBeUndefined();
  });
});

describe("the session's network posture as one predicate (T6 seam)", () => {
  it("grantsAnExactHostAndALeadingLabelWildcard", () => {
    expect(
      sessionReachesHost(session({ allowHosts: ["api.anthropic.com"] }), "api.anthropic.com"),
    ).toBe(true);
    expect(
      sessionReachesHost(session({ allowHosts: ["*.anthropic.com"] }), "api.anthropic.com"),
    ).toBe(true);
    expect(
      sessionReachesHost(session({ allowHosts: ["api.openai.com"] }), "api.anthropic.com"),
    ).toBe(false);
    expect(sessionReachesHost(session(), "api.anthropic.com")).toBe(false);
  });

  it("readsAPortBoundEntryAsGrantingOnlyThePortAnHttpsApiCallUses", () => {
    // A provider API call is HTTPS, so an entry pinned to another port grants
    // nothing this run would use.
    expect(
      sessionReachesHost(session({ allowHosts: ["api.anthropic.com:443"] }), "api.anthropic.com"),
    ).toBe(true);
    expect(
      sessionReachesHost(session({ allowHosts: ["api.anthropic.com:8443"] }), "api.anthropic.com"),
    ).toBe(false);
  });

  it("allowAllHostsGrantsEveryHostBeforeTheListIsConsulted (ADR-005 D1+D3 compose)", () => {
    expect(sessionReachesHost(session({ allowAllHosts: true }), "api.anthropic.com")).toBe(true);
    expect(sessionReachesHost(session({ allowAllHosts: true }), "anything.example")).toBe(true);
  });
});

describe("real-mode preflight refusals", () => {
  it("passesAFullyDeclaredRealWebRun", () => {
    expect(
      webRealModeRefusal({
        webConfig: webConfig({ model: ANTHROPIC }),
        session: session({
          allowHosts: ["api.anthropic.com", "sut.example.com"],
          secretNames: [ANTHROPIC_KEY],
        }),
      }),
    ).toBeUndefined();
  });

  it("allowsARealWebRunWhoseExecutorOmitsModel: deterministic actions need no LLM, host, or key", () => {
    expect(
      webRealModeRefusal({
        webConfig: webConfig({}),
        session: session(),
      }),
    ).toBeUndefined();
    expect(
      webRealModeRefusal({
        webConfig: undefined,
        session: session(),
      }),
    ).toBeUndefined();
  });

  it("refusesAnEmptyOrNonStringModelValue: a declared but invalid model still fails fast", () => {
    // A project may register its own `web`-id executor whose config this schema
    // never validated, so an explicit invalid model value refuses rather than crashing.
    const posture = session({ allowHosts: ["api.anthropic.com"] });
    for (const cfg of [{ model: "" }, { model: 42 }, { model: null }]) {
      const refusal = webRealModeRefusal({
        webConfig: cfg as JsonObject,
        session: posture,
      });
      expect(refusal, JSON.stringify(cfg)).toContain("invalid `model`");
      expect(refusal, JSON.stringify(cfg)).toContain(
        'app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" })',
      );
      expect(refusal, JSON.stringify(cfg)).toContain("--dry-run");
    }
  });

  it("refusesWhenTheProvidersApiHostIsNotAllowlisted: names the exact allowHosts entry", () => {
    const refusal = webRealModeRefusal({
      webConfig: webConfig({ model: ANTHROPIC }),
      session: session({ allowHosts: ["sut.example.com"] }),
    });
    expect(refusal).toBeDefined();
    expect(refusal).toContain('session: { allowHosts: ["api.anthropic.com"] }');
    expect(refusal).toContain("sut.example.com");
    expect(refusal).toContain("--dry-run");
  });

  it("saysDeclaredNoneWhenTheAllowlistIsEmpty: the deny-all default reads as a cause, not a blank", () => {
    const refusal = webRealModeRefusal({
      webConfig: webConfig({ model: ANTHROPIC }),
      session: session(),
    });
    expect(refusal).toContain("declared: none");
  });

  it("acceptsAWildcardEntryThatCoversTheProviderHost", () => {
    expect(
      webRealModeRefusal({
        webConfig: webConfig({ model: ANTHROPIC }),
        session: session({ allowHosts: ["*.anthropic.com"], secretNames: [ANTHROPIC_KEY] }),
      }),
    ).toBeUndefined();
  });

  it("refusesWhenTheProvidersKeyNameIsNotApproved: names the exact secretNames entry", () => {
    const refusal = webRealModeRefusal({
      webConfig: webConfig({ model: ANTHROPIC }),
      session: session({ allowHosts: ["api.anthropic.com"], secretNames: ["OTHER_TOKEN"] }),
    });
    expect(refusal).toBeDefined();
    expect(refusal).toContain('session: { secretNames: ["ANTHROPIC_API_KEY"] }');
    expect(refusal).toContain("declared: OTHER_TOKEN");
    expect(refusal).toContain("backend adapter");
    expect(refusal).toContain("--dry-run");
  });

  it("saysDeclaredNoneWhenNoSecretNameIsApprovedAtAll", () => {
    expect(
      webRealModeRefusal({
        webConfig: webConfig({ model: ANTHROPIC }),
        session: session({ allowHosts: ["api.anthropic.com"] }),
      }),
    ).toContain("declared: none");
  });

  it("acceptsAnyOneOfAMultiNameProvidersKeys: google reads three, one suffices", () => {
    // Stagehand takes the first of GEMINI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY /
    // GOOGLE_API_KEY that carries a value, so requiring a particular one would
    // refuse a run that works.
    const posture = { allowHosts: ["generativelanguage.googleapis.com"] };
    for (const name of ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"]) {
      expect(
        webRealModeRefusal({
          webConfig: webConfig({ model: "google/gemini-2.5-pro" }),
          session: session({ ...posture, secretNames: [name] }),
        }),
        name,
      ).toBeUndefined();
    }
    const refusal = webRealModeRefusal({
      webConfig: webConfig({ model: "google/gemini-2.5-pro" }),
      session: session(posture),
    });
    expect(refusal).toContain("GEMINI_API_KEY");
    expect(refusal).toContain("GOOGLE_GENERATIVE_AI_API_KEY");
  });

  it("refusesTheHostBeforeTheKey: one edit at a time, in the order the run would fail", () => {
    // The network gap comes first: it fails earlier in the guest, and the key
    // name alone would not make the provider reachable.
    const refusal = webRealModeRefusal({
      webConfig: webConfig({ model: ANTHROPIC }),
      session: session(),
    });
    expect(refusal).toContain("allowHosts");
    expect(refusal).not.toContain("session: { secretNames:");
  });

  it("skipsTheNetworkAndKeyChecksForAProviderWithNoOneApiHostOrOneNewerThanTheTable", () => {
    // Staleness must fail open: a provider Stagehand supports that this table has
    // not caught up with, or one whose credential is not an env var, must not be
    // refused. Stagehand's init and the DNS failure still catch a real gap.
    for (const model of [
      "azure/gpt-5",
      "vertex/gemini-2.5-pro",
      "bedrock/anthropic.claude",
      "ollama/llama3",
      "brandnew/model-x",
    ]) {
      expect(
        webRealModeRefusal({ webConfig: webConfig({ model }), session: session() }),
        model,
      ).toBeUndefined();
    }
  });

  it("allowAllHostsSatisfiesTheProviderHostCheck: no allowHosts entry needed under the grant", () => {
    expect(
      webRealModeRefusal({
        webConfig: webConfig({ model: ANTHROPIC }),
        session: session({ allowAllHosts: true, secretNames: [ANTHROPIC_KEY] }),
      }),
    ).toBeUndefined();
  });
});

describe("plain HTTP under an armed allowlist", () => {
  function plans(
    steps: Array<{ surface: string; body?: JsonObject }>,
  ): Array<{ plan: { steps: Array<{ call: { surface: string }; body?: JsonObject }> } }> {
    return [
      {
        plan: {
          steps: steps.map((s) => ({
            call: { surface: s.surface },
            ...(s.body !== undefined ? { body: s.body } : {}),
          })),
        },
      },
    ];
  }

  const ARMED = { allowHosts: ["sut.example.com", "api.anthropic.com"] };

  it("refusesAPlainHttpBaseUrlNamingHttpsOrAllowAllHosts", () => {
    const refusal = webPlainHttpRefusal({
      session: session(ARMED),
      baseUrl: "http://sut.example.com:8080",
      plans: [],
    });
    expect(refusal).toBeDefined();
    expect(refusal).toContain("TLS SNI");
    expect(refusal).toContain("http://sut.example.com:8080");
    expect(refusal).toContain("HTTPS");
    expect(refusal).toContain("allowAllHosts: true");
    expect(refusal).toContain("--dry-run");
  });

  it("refusesAnAbsoluteHttpTargetInsideWebStepData", () => {
    // The host compiled the plan, so it may read step data; ADR-004 D4 bars only
    // the adapter from doing so.
    const refusal = webPlainHttpRefusal({
      session: session(ARMED),
      baseUrl: "https://sut.example.com",
      plans: plans([{ surface: "web", body: { path: "http://sut.example.com/login" } }]),
    });
    expect(refusal).toBeDefined();
    expect(refusal).toContain("http://sut.example.com/login");
  });

  it("refusesWhatTheUrlParserWouldNavigateAsPlainHttpNotJustThePrefixSpelling", () => {
    // WHATWG parsing strips leading/trailing C0 controls and spaces and removes
    // internal tab/LF/CR before reading the scheme, so each of these navigates as
    // plain HTTP while a startsWith("http://") check would miss it.
    for (const target of [
      " \thttp://sut.example.com/", // leading whitespace
      "http\t://sut.example.com/", // internal tab inside the scheme
      "ht\ntp://sut.example.com/", // internal newline inside the scheme
      "http:sut.example.com", // special-scheme slashless spelling
    ]) {
      expect(
        webPlainHttpRefusal({ session: session(ARMED), baseUrl: target, plans: [] }),
        JSON.stringify(target),
      ).toBeDefined();
      expect(
        webPlainHttpRefusal({
          session: session(ARMED),
          baseUrl: "https://sut.example.com",
          plans: plans([{ surface: "web", body: { path: target } }]),
        }),
        JSON.stringify(target),
      ).toBeDefined();
    }
  });

  it("scansOnlyWebSurfaceStepData: an http literal in a subprocess step is not a navigation", () => {
    expect(
      webPlainHttpRefusal({
        session: session(ARMED),
        baseUrl: "https://sut.example.com",
        plans: plans([{ surface: "cli", body: { command: "curl http://sut.example.com/" } }]),
      }),
    ).toBeUndefined();
  });

  it("refusesAPlainHttpTargetTheSessionCannotReachUnderDenyAll", () => {
    // The model-free scaffold's default: no allowlist, and a plain-HTTP dev
    // server on the host's LAN name. Without this the VM boots and dies at DNS.
    const refusal = webPlainHttpRefusal({
      session: session(),
      baseUrl: "http://192-168-0-17.sslip.io:3000",
      plans: plans([{ surface: "web", body: { path: "http://other.example.com/" } }]),
    });
    expect(refusal).toBeDefined();
    expect(refusal).toContain("no network access");
    expect(refusal).toContain("http://192-168-0-17.sslip.io:3000");
    expect(refusal).toContain("allowAllHosts: true");
    expect(refusal).not.toContain("TLS SNI");
  });

  it("leavesHttpDataInStepBodiesAloneUnderDenyAll: an offline page may type a URL", () => {
    expect(
      webPlainHttpRefusal({
        session: session(),
        baseUrl: "file:///fixtures/index.html",
        plans: plans([{ surface: "web", body: { value: "http://example.com" } }]),
      }),
    ).toBeUndefined();
  });

  it("leavesLocalAndHttpsTargetsUnderDenyAllToTheBackend", () => {
    for (const baseUrl of [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "http://app.localhost/",
      "https://192-168-0-17.sslip.io",
    ]) {
      expect(
        webPlainHttpRefusal({ session: session(), baseUrl, plans: [] }),
        baseUrl,
      ).toBeUndefined();
    }
  });

  it("passesHttpsTargetsUnderAnArmedListAndAnythingUnderAllowAllOrDenyAll", () => {
    expect(
      webPlainHttpRefusal({
        session: session(ARMED),
        baseUrl: "https://sut.example.com",
        plans: plans([{ surface: "web", body: { path: "/login" } }]),
      }),
    ).toBeUndefined();
    expect(
      webPlainHttpRefusal({
        session: session({ allowAllHosts: true }),
        baseUrl: "http://192.168.1.20:3000",
        plans: [],
      }),
    ).toBeUndefined();
    expect(
      webPlainHttpRefusal({ session: session(), baseUrl: "http://localhost:3000", plans: [] }),
    ).toBeUndefined();
  });
});
